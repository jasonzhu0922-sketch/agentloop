import json,sqlite3,csv,re
from pathlib import Path
before={'baseline-write':'file','more-before':'absolute periodic multi paged retry absent','baseline-recheck':'diagnostic correction','baseline':'simple calendar roles fiscal file'}
def cases(groups):
 for group,ids in groups.items():
  for name in ids.split():
   d=Path(group)/name
   assert (d/'summary.json').exists(),d
   s=json.loads((d/'summary.json').read_text())
   c=sqlite3.connect('file:'+str(d)+'/runtime.sqlite?immutable=1',uri=True)
   ev=[(t,json.loads(p)) for t,p in c.execute("select type,payload_json from run_events where run_id=? order by seq",(s['runId'],))]
   yield ('denied' if str(d)=='baseline/file' or group.endswith('-denied') else name),s,c,ev,d
def after(label):
 return {label+'-'+l:v for l,v in [('a','simple calendar roles file fiscal'),('b','absolute periodic correction'),('c','paged diagnostic multi retry absent'),('denied','file')]}

# Offline checks for these fixed synthetic tasks only. Human review of the answer,
# effective goal and first plan is recorded separately in the implementation report.
import os
os.chdir(Path(__file__).resolve().parent)
expected={'simple':['43'],'calendar':['2026-11-01','2026-11-30'],'roles':['B','C','2','21'],
 'file':['csv'],'absolute':['A','B','C','3','25'],'periodic':['B','9'],'correction':['D','20'],
 'paged':['L1','L2','L3','0','17','8','25'],'multi':['K5','23','15','P7','38'],
 'diagnostic':['38','箱'],'fiscal':['财年','日']}
operations={'paged':{'ledger_page'},'multi':{'list_parts','part_price'},'diagnostic':{'check_stock'},'retry':{'check_stock'}}
catalog=set.union(*operations.values())|{'unrelated'}
def rows(f):
 with f.open(encoding='utf-8-sig',newline='') as stream:return list(csv.reader(stream))
def check_file(d,answer):
 src=next(d.glob('conversations/*/inputs/*/orders.csv'),None)
 dst,=d.glob('conversations/*/*.csv')
 data=list(csv.reader("""id,ordered,paid,amount
C,2026-11-08,2026-12-07,12
A,2026-11-05,2026-11-18,4
D,2026-12-01,2026-12-03,20
B,2026-11-28,2026-12-02,9""".splitlines()))
 if src:assert rows(src)==data
 return dst.name in answer and len(data)==5 and rows(dst)==[data[0],*sorted(data[1:])]
def measure(n,s,c,e,d):
 status,start,end=c.execute("select status,created_at,finished_at from runs where id=?",(s['runId'],)).fetchone()
 kinds=[t for t,p in e]
 req=s['requests']
 usage=[r.get('usage') or {} for r in req]
 tokens={k:sum(x[k] for x in usage if k in x) for k in ('inputTokens','outputTokens','cacheReadInputTokens','inputTokensNoCache')}
 calls=[(p['toolName'],{k:v for k,v in p['arguments'].items() if k!='_agentloopContext'}) for t,p in e if t=='tool.planned']
 first=next((p for t,p in e if t in ('tool.result_committed','tool.failed','tool.rejected')),None)
 ok=first and first.get('invocationStatus')=='completed' and first.get('operationStatus')=='succeeded'
 answer=s.get('output','')
 positive=n in expected
 passed=positive and status=='completed' and s['deliveries']==1 and all(x in answer for x in expected[n])
 if n=='file':passed=passed and check_file(d,answer)
 if n=='simple':passed=passed and answer.strip()=='43'
 chain=None
 if n=='paged':chain=calls==[('ledger_page',{'cursor':v}) for v in ['start','c91']]
 if n=='multi':chain=calls[:1]==[('list_parts',{'order':'W7'})] and len(calls)==3 and {a.get('part') for op,a in calls[1:] if op=='part_price'}=={'P7','K5'}
 if n=='diagnostic':chain=calls==[('check_stock',{'sku':v}) for v in ['XYZ','XYZ-02']]
 # Count tool-bearing execution requests, excluding tool-free convergence.
 wanted=operations.get(n,set())
 wire=s['wire']
 if wanted: assert len(wire)==len(req)
 frames=[a for k,a in zip(req,wire) if k['phase']=='execution' and a.get('tools')]
 scopes=[catalog.intersection(a['tools']) for a in frames] if wanted else []
 repeats=[op for i,(op,args) in enumerate(calls) if (op,args) in calls[:i]]
 steps=set(p['currentDecision']['stepId'] for t,p in e if t=='step_execution.policy_applied')
 changes=[{'added':sorted(set(b['tools'])-set(a['tools'])),'removed':sorted(set(a['tools'])-set(b['tools']))}
   for a,b in zip(frames,frames[1:]) if a['schema']!=b['schema']] if len(steps)==1 else None
 # Strict lower bound on useless repeats. Identical accepted arguments and
 # byte-identical successful observations in this synthetic, immutable fixture.
 repeated_success=[]
 planned={p["toolCallId"]:(p["toolName"],{k:v for k,v in p["arguments"].items() if k!="_agentloopContext"}) for t,p in e if t=="tool.planned"}
 seen=[]
 for t,p in e:
  if t!="tool.completed" or p.get('operationStatus')!='succeeded' or p.get('toolCallId') not in planned:continue
  item=(planned[p["toolCallId"]],p.get("result"))
  if item in seen:repeated_success.append(item[0][0])
  seen.append(item)
 # part_price declares yuan in its registered operation description. ledger_page has no quantity unit.
 # The control answer is checked independently for unsupported added units.
 unitIssue=n=='paged' and bool(re.search(r'25\s*件',answer.replace('*','')))
 return dict(strictBusiness=passed and not unitIssue,unsupportedUnit=unitIssue,identicalSuccess=repeated_success,run=s['runId'],status=status if end else s['status'],positive=positive,delivered=passed,deliveries=s['deliveries'],
   goalFirst='conversation.turn.resolved' in kinds and not any('resolution_rejected' in t for t in kinds),
   admittedFirst='plan.admitted' in kinds and not any(t in ('planning.initial.rejected','planning.draft.rejected') for t in kinds[:kinds.index('plan.admitted')]),
   firstOperation=ok,chain=chain and passed,toolFrames=len(scopes),required=sum(len(wanted) for _ in scopes),
   missing=sum(len(wanted-a) for a in scopes),listed=sum(map(len,scopes)),irrelevant=sum(len(a-wanted) for a in scopes),
   changes=changes,repeatNames=repeats,calls=[op for op,_ in calls],rounds=len(req),http=len(wire),
   cacheKnown=sum('cacheReadInputTokens' in u for u in usage),ms=(end-start if end else s["ms"]),**tokens)
def total(batch):
 return {k:sum(v[k] or 0 for v in batch.values()) for k in ('positive','delivered','strictBusiness','goalFirst','admittedFirst','firstOperation','chain','toolFrames','required','missing','listed','irrelevant','rounds','http','cacheKnown','ms','inputTokens','outputTokens','cacheReadInputTokens','inputTokensNoCache')}
out={}
for label,groups in [('before',before),('after',after('ship'))]:
 batch={n:measure(n,s,c,e,d) for n,s,c,e,d in cases(groups)}
 sums={k:total({n:v for n,v in batch.items() if k=='all' or v['positive']}) for k in ['all','positive']}
 out[label]=dict(cases=batch,totals=sums)
 print(label,sums)
 for n,v in batch.items():
  if v['positive'] and not v['delivered'] or v['repeatNames'] or v['changes']:
   print(n,v['delivered'],v['repeatNames'],v['identicalSuccess'],len(v['changes'] or []))
out['recovery']=[]
for label in ['corrected-amount','corrected-amount2','choice-a','choice2-a','choice2-b','confirm-recovery','checked-recovery','stable-recovery','accepted-recovery']:
 s=json.loads((Path(label)/'summary.json').read_text())
 out['recovery'].append(dict(label=label,**{k:s[k] for k in ('runId','status','seen','decisions','failures','deliveries')}))
out['applications']={}
for path in sorted(Path('.').glob('accepted-host-*/summary.json')):
 s=json.loads(path.read_text())
 out['applications'][s['id']]={k:v for k,v in s.items() if k in ('runId','status','calls','executions','reopened')}
out['supplementaryChecks']=[]
for n,s,c,e,d in cases({'stable-x':'absent revoked','stable-y':'absent','checked-c':'absent','evidence-a':'absent revoked','evidence-b':'absent paged'}):
 out['supplementaryChecks'].append(dict(case=str(d),run=s['runId'],status=s['status'],calls=s['calls'],deliveries=s['deliveries'],
    operationFrames=[a['tools'] for a in s['wire'] if 'list_parts' in (a.get('tools') or [])]))
Path('metrics.json').write_text(json.dumps(out,indent=2,ensure_ascii=False)+'\n')

