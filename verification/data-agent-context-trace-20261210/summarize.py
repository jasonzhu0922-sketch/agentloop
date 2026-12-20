import json,collections,pathlib
root=pathlib.Path(__file__).parent
for folder in root.iterdir():
 if not folder.is_dir() or not (folder/'persisted.json').exists():continue
 d=json.load(open(folder/'persisted.json'));es=[dict(e,data=json.loads(e['payload_json'])) for e in d['tables']['run_events']];reqs=[];tools=[]
 for e in es:
  v=e['data']
  if e['type']=='model.request.started':
   c=v.get('contextComposition',{});reqs.append({'seq':e['seq'],'phase':v.get('phase'),'purpose':v.get('purpose'),'step':v.get('step'),'request':v.get('request'),'characters':c.get('componentCharacters'),'estimatedTokens':c.get('totalEstimatedTokens'),'decisionDiagnostics':c.get('decisionContextDiagnostics')})
  if e['type']=='tool.completed':
   s=v.get('result');r=s
   if isinstance(s,str):
    try:r=json.loads(s)
    except:pass
   tools.append({'seq':e['seq'],'toolCallId':v.get('toolCallId'),'tool':v.get('toolName'),'isError':v.get('isError'),'resultKeys':list(r) if isinstance(r,dict) else None,'resultCharacters':len(s) if isinstance(s,str) else 0})
 for i,q in enumerate(reqs):
  end=reqs[i+1]['seq'] if i+1<len(reqs) else 999999
  q['completed']=[{'seq':e['seq'],'durationMs':e['data'].get('durationMs'),'usage':e['data'].get('usage')} for e in es if q['seq']<e['seq']<end and e['type']=='model.request.completed']
  q['calls']=[{'seq':e['seq'],'data':e['data']} for e in es if q['seq']<e['seq']<end and e['type']=='assistant.tool_call.committed']
  q['context']=[e['data'] for e in es if e['type']=='context.assembled' and q['seq']-4<=e['seq']<q['seq']]
 for name,value in [('request-timeline.json',reqs),('tools-index.json',tools)]: (folder/name).write_text(json.dumps(value,ensure_ascii=False,indent=2))
 print(folder.name,'request count',len(reqs),'tools',len(tools))
 for q in reqs: print(json.dumps({'seq':q['seq'],'step':q['step'],'phase':q['phase'],'purpose':q['purpose'],'tools':q['request']['toolCount'],'chars':q['characters'],'usage':q['completed'][0]['usage'] if q['completed'] else None,'calls':[(x['seq'],x['data'].get('name',x['data'].get('toolName'))) for x in q['calls']]},ensure_ascii=False))
