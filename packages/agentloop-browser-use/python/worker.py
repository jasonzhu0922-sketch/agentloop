"""Fixed browser-use actors, not its Agent/session/CLI. Private stdio; no model code."""
import os
os.environ.update(ANONYMIZED_TELEMETRY='false', BROWSER_USE_CLOUD_SYNC='false', BROWSER_USE_SETUP_LOGGING='false', PYTHON_DOTENV_DISABLED='1', BH_TELEMETRY='0')
import asyncio, base64, contextlib, importlib.metadata, json, logging, sys, uuid
from types import SimpleNamespace
from urllib.parse import urlsplit
logging.disable(logging.CRITICAL)
MAX_FRAME = 16 * 1024 * 1024
SELECTOR = 'button,input:not([type=password]):not([type=hidden]):not([type=file]),textarea,select,a[href],[role=button]'
# Fixed trusted script. It never reads input values, auth storage, or cookies.
OBSERVE = '''() => ({title:document.title,url:location.href,ready:document.readyState,
text:(document.body?.innerText||'').slice(0,12001),textLength:(document.body?.innerText||'').length,
elementCount:document.querySelectorAll('button,input:not([type=password]):not([type=hidden]):not([type=file]),textarea,select,a[href],[role=button]').length})'''
class Worker:
 def __init__(self):
  self.client=None; self.pages={}; self.observations={}; self.origins=[]; self.tabs=None; self.event_tasks=set(); self.created_tabs=set()
 def permitted(self,url):
  if url=='about:blank': return self.tabs is None
  p=urlsplit(url)
  return p.scheme in ('http','https') and f'{p.scheme}://{p.netloc}' in self.origins
 async def tab(self,target):
  infos=(await self.client.send.Target.getTargets())['targetInfos']
  info=next((t for t in infos if t['targetId']==target and t['type']=='page'),None)
  if not info: raise ValueError('browser_tab_not_found')
  if self.tabs is not None and target not in self.tabs: raise ValueError('browser_tab_not_authorized')
  if not self.permitted(info['url']) and not (target in self.created_tabs and info['url']==''): raise ValueError('browser_origin_not_authorized')
  if target not in self.pages:
   from browser_use.actor.page import Page
   self.pages[target]=Page(SimpleNamespace(cdp_client=self.client),target)
   sid=await self.pages[target].session_id
   # Restrict top-level and frame navigation BEFORE requests leave Chrome. This
   # is adapter enforcement, not hard isolation of the whole CDP connection.
   await self.client.send.Fetch.enable({'patterns':[{'urlPattern':'*','resourceType':'Document','requestStage':'Request'}]},session_id=sid)
  return self.pages[target]
 def paused(self,event,session_id):
  # cdp-use awaits callbacks on its reader: dispatch outside that reader so
  # the continue/fail command response can itself be received.
  task=asyncio.create_task(self._paused(event,session_id)); self.event_tasks.add(task)
  def finished(task):
   self.event_tasks.discard(task)
   if not task.cancelled(): task.exception()
  task.add_done_callback(finished)
 async def _paused(self,event,session_id):
  allowed=self.permitted(event.get('request',{}).get('url',''))
  method=self.client.send.Fetch.continueRequest if allowed else self.client.send.Fetch.failRequest
  params={'requestId':event['requestId']}
  if not allowed: params['errorReason']='BlockedByClient'
  await method(params,session_id=session_id)
 async def document(self,page):
  tree=await self.client.send.Page.getFrameTree(session_id=await page.session_id)
  return tree['frameTree']['frame']['loaderId']
 async def handle(self,op,p):
  if op=='connect':
   if importlib.metadata.version('browser-use')!='0.13.14' or importlib.metadata.version('cdp-use')!='1.4.5': raise ValueError('browser_dependency_version_mismatch')
   from cdp_use import CDPClient
   self.origins=p['origins']; self.tabs=p.get('tabs')
   self.client=CDPClient(p['endpoint'],max_ws_frame_size=MAX_FRAME)
   await self.client.start(); self.client.register.Fetch.requestPaused(self.paused)
   info=await self.client.send.Browser.getVersion()
   return {'product':info['product'],'protocolVersion':info['protocolVersion']}
  if not self.client: raise ValueError('browser_not_connected')
  if op=='list_tabs':
   infos=(await self.client.send.Target.getTargets())['targetInfos']
   return {'tabs':[{'tabRef':t['targetId'],'title':t['title'][:200],'url':t['url'][:2048]} for t in infos if t['type']=='page' and self.permitted(t['url']) and (self.tabs is None or t['targetId'] in self.tabs)][:100]}
  if op=='open_tab':
   if self.tabs is not None: raise ValueError('browser_tab_scope_fixed')
   if not self.permitted(p['url']): raise ValueError('browser_origin_not_authorized')
   # Create blank, install navigation guard, then navigate.
   target=(await self.client.send.Target.createTarget({'url':'about:blank'}))['targetId']; self.created_tabs.add(target)
   page=await self.tab(target); await page.goto(p['url'])
   return {'tabRef':target}
  target=p['tabRef']; page=await self.tab(target); sid=await page.session_id
  if op=='observe':
   data=json.loads(await page.evaluate(OBSERVE))
   root=(await self.client.send.DOM.getDocument({'depth':0},session_id=sid))['root']['nodeId']
   ids=(await self.client.send.DOM.querySelectorAll({'nodeId':root,'selector':SELECTOR},session_id=sid))['nodeIds'][:80]
   refs={}; elements=[]
   for i,node in enumerate(ids):
    desc=(await self.client.send.DOM.describeNode({'nodeId':node},session_id=sid))['node']
    ref='el_'+uuid.uuid4().hex[:16]; refs[ref]=desc['backendNodeId']
    obj=(await self.client.send.DOM.resolveNode({'backendNodeId':desc['backendNodeId']},session_id=sid))['object']['objectId']
    try:
     detail=await self.client.send.Runtime.callFunctionOn({'objectId':obj,'functionDeclaration':"function(){return {tag:this.tagName.toLowerCase(),label:(this.getAttribute('aria-label')||this.innerText||this.getAttribute('placeholder')||this.getAttribute('name')||'').slice(0,160)}}",'returnByValue':True},session_id=sid)
     label=detail['result'].get('value',{'tag':desc['nodeName'].lower()})
     elements.append({**label,'elementRef':ref})
    finally: await self.client.send.Runtime.releaseObject({'objectId':obj},session_id=sid)
   observation='obs_'+uuid.uuid4().hex
   self.observations[target]={'ref':observation,'document':await self.document(page),'elements':refs}
   return {**data,'text':data['text'][:12000],'elements':elements,'elementsTruncated':data['elementCount']>80,'textTruncated':data['textLength']>12000,'observationRef':observation,'documentRef':self.observations[target]['document'],'scope':'main document visible text and up to 80 controls; iframe/shadow DOM not covered','untrustedPageContent':True}
  if op in ('click','fill','screenshot_element'):
   obs=self.observations.get(target)
   if not obs or obs['ref']!=p['observationRef'] or obs['document']!=await self.document(page) or p['elementRef'] not in obs['elements']: raise ValueError('browser_observation_stale')
   element=await page.get_element(obs['elements'][p['elementRef']])
   desc=(await self.client.send.DOM.describeNode({'backendNodeId':obs['elements'][p['elementRef']]},session_id=sid))['node']
   attrs=dict(zip(desc.get('attributes',[])[::2],desc.get('attributes',[])[1::2]))
   if attrs.get('type','').lower()=='password': raise ValueError('browser_sensitive_control_denied')
   if op=='screenshot_element':
    captured_document=await self.document(page); image=await element.screenshot()
   else:
    await element.click()
    if op=='fill':
     if desc['nodeName'] not in ('INPUT','TEXTAREA'): raise ValueError('browser_element_not_editable')
     # Select contents through a fixed trusted function, then type via CDP Input.
     obj=(await self.client.send.DOM.resolveNode({'backendNodeId':obs['elements'][p['elementRef']]},session_id=sid))['object']['objectId']
     await self.client.send.Runtime.callFunctionOn({'objectId':obj,'functionDeclaration':'function(){this.focus();this.select();}','returnByValue':True},session_id=sid)
     await self.client.send.Input.insertText({'text':p['text']},session_id=sid)
    self.observations.pop(target,None)
    return {'dispatched':True,'url':await page.get_url(),'requiresFreshObservation':True}
  elif op=='screenshot':
   captured_document=await self.document(page); image=await page.screenshot()
  elif op=='navigate':
   if not self.permitted(p['url']): raise ValueError('browser_origin_not_authorized')
   await page.goto(p['url']); self.observations.pop(target,None); return {'dispatched':True,'url':await page.get_url()}
  elif op=='reload':
   await page.reload(); self.observations.pop(target,None); return {'dispatched':True}
  elif op=='back':
   await page.go_back(); self.observations.pop(target,None); return {'dispatched':True}
  elif op=='select_tab':
   await self.client.send.Target.activateTarget({'targetId':target}); return {'tabRef':target}
  elif op=='close_tab':
   await self.client.send.Target.closeTarget({'targetId':target}); self.pages.pop(target,None); self.observations.pop(target,None); return {'closed':True}
  elif op=='scroll':
   await page.evaluate('(x,y) => {window.scrollBy(x,y);return {x:scrollX,y:scrollY}}',p.get('x',0),p['y']); self.observations.pop(target,None); return {'dispatched':True}
  elif op=='press_key':
   key=p['key']; vk={'Enter':13,'Tab':9,'Escape':27,'Backspace':8,'ArrowDown':40,'ArrowUp':38,'ArrowLeft':37,'ArrowRight':39,'PageDown':34,'PageUp':33,'Home':36,'End':35}[key]
   for typ in ('keyDown','keyUp'): await self.client.send.Input.dispatchKeyEvent({'type':typ,'key':key,'windowsVirtualKeyCode':vk},session_id=sid)
   self.observations.pop(target,None); return {'dispatched':True}
  elif op=='wait':
   deadline=asyncio.get_running_loop().time()+p['timeoutMs']/1000
   while True:
    state=await page.evaluate('() => document.readyState')
    if state=='complete': return {'readyState':state,'condition':'document_complete','businessRenderingVerified':False}
    if asyncio.get_running_loop().time()>=deadline: raise ValueError('browser_wait_timeout')
    await asyncio.sleep(.1)
  else: raise ValueError('browser_operation_not_supported')
  if captured_document!=await self.document(page): raise ValueError('browser_observation_stale')
  raw=base64.b64decode(image,validate=True)
  if len(raw)>10*1024*1024: raise ValueError('browser_image_too_large')
  return {'imageBase64':image,'mime':'image/png','bytes':len(raw),'url':await page.get_url(),'documentRef':captured_document,'observationRef':self.observations.get(target,{}).get('ref'),'captureScope':'element' if op=='screenshot_element' else 'viewport'}
 async def close(self):
  for task in self.event_tasks: task.cancel()
  if self.event_tasks: await asyncio.gather(*self.event_tasks,return_exceptions=True)
  if self.client: await self.client.stop()
async def main():
 worker=Worker()
 try:
  while True:
   line=await asyncio.to_thread(sys.stdin.buffer.readline,MAX_FRAME+1)
   if not line: break
   if len(line)>MAX_FRAME: break
   request=None
   try:
    request=json.loads(line); assert request['version']==1
    result=await asyncio.wait_for(worker.handle(request['operation'],request['parameters']),30)
    response={'version':1,'id':request['id'],'ok':True,'result':result}
   except Exception as error:
    code=str(error) if isinstance(error,ValueError) and str(error).startswith('browser_') else 'browser_worker_operation_failed'
    response={'version':1,'id':request.get('id') if isinstance(request,dict) else None,'ok':False,'error':{'code':code,'operation':request.get('operation') if isinstance(request,dict) else None,'exceptionType':type(error).__name__,'actionOutcome':'unknown'}}
   encoded=json.dumps(response,separators=(',',':')).encode()
   if len(encoded)>MAX_FRAME: break
   sys.stdout.buffer.write(encoded+b'\n'); sys.stdout.buffer.flush()
 finally: await worker.close()
if __name__=='__main__': asyncio.run(main())
