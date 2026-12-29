import os
os.environ.update(ANONYMIZED_TELEMETRY='false', BROWSER_USE_CLOUD_SYNC='false', BROWSER_USE_SETUP_LOGGING='false', PYTHON_DOTENV_DISABLED='1')
import asyncio, base64, hashlib, http.server, json, logging, pathlib, subprocess, tempfile, threading, time
from types import SimpleNamespace
from importlib.metadata import version
logging.disable(logging.CRITICAL)
from cdp_use import CDPClient
from browser_use.actor.page import Page
ROOT=pathlib.Path(__file__).resolve().parent
class Handler(http.server.BaseHTTPRequestHandler):
 def do_GET(self):
  body=b'<!doctype html><title>AgentLoop browser test</title><h1>local-only-test</h1><input aria-label="name"><button onclick="document.querySelector(&quot;output&quot;).textContent=&quot;clicked&quot;">Apply</button><output>pending</output>'
  self.send_response(200); self.send_header('Content-Type','text/html'); self.end_headers(); self.wfile.write(body)
 def log_message(self,*args): pass
async def main():
 server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler); threading.Thread(target=server.serve_forever,daemon=True).start()
 with tempfile.TemporaryDirectory(prefix='chrome-probe-',dir=ROOT,ignore_cleanup_errors=True) as profile:
  with open(ROOT/'chrome.log','wb') as log:
   chrome=subprocess.Popen(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','--headless=new','--remote-debugging-port=0',f'--user-data-dir={profile}','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync','about:blank'],stdout=log,stderr=log)
   client=None
   try:
    portfile=pathlib.Path(profile)/'DevToolsActivePort'
    for _ in range(100):
     if portfile.exists(): break
     await asyncio.sleep(.1)
    port,ws_path=portfile.read_text().splitlines()[:2]
    client=CDPClient(f'ws://127.0.0.1:{port}{ws_path}'); await client.start()
    before=(await client.send.Target.getTargets())['targetInfos']; contexts_before=await client.send.Target.getBrowserContexts()
    target=(await client.send.Target.createTarget({'url':'about:blank'}))['targetId']
    page=Page(SimpleNamespace(cdp_client=client),target)
    origin=f'http://127.0.0.1:{server.server_port}'
    await page.goto(origin)
    for _ in range(100):
     if await page.evaluate('() => document.readyState')=='complete': break
     await asyncio.sleep(.05)
    buttons=await page.get_elements_by_css_selector('button'); await buttons[0].click()
    text=await page.evaluate('() => document.querySelector("output").textContent')
    assert text=='clicked',text
    image=base64.b64decode(await page.screenshot()); (ROOT/'probe.png').write_bytes(image)
    info=await client.send.Browser.getVersion(); contexts_after=await client.send.Target.getBrowserContexts(); assert contexts_before==contexts_after
    await client.stop(); client=None
    assert chrome.poll() is None
    report={'browserUse':version('browser-use'),'cdpUse':version('cdp-use'),'chrome':info['product'],'platform':'macOS arm64','mode':'dedicated temporary profile','api':['CDPClient.start','Page.goto','Page.evaluate (fixed trusted read)','Page.get_elements_by_css_selector','Element.click','Page.screenshot','CDPClient.stop'],'agentCreated':False,'llmConfigured':False,'cookiesOrStorageRead':False,'sameBrowserContext':True,'existingTargetsPreserved':len(before),'observed':text,'screenshot':{'bytes':len(image),'sha256':hashlib.sha256(image).hexdigest()},'browserAliveAfterDetach':True,'dailyChromeAttached':False}
    (ROOT/'probe.json').write_text(json.dumps(report,indent=2)+'\n'); print(json.dumps(report))
   finally:
    if client: await client.stop()
    chrome.terminate()
    try: chrome.wait(timeout=10)
    except subprocess.TimeoutExpired: chrome.kill(); chrome.wait()
 server.shutdown(); server.server_close()
asyncio.run(main())
