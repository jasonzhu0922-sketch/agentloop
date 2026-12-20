from pathlib import Path
import sqlite3,json,subprocess
out=Path(__file__).resolve().parent
for group in ['live','live-expression-only']:
 summaries=[]
 for d in sorted((out/group).glob('pair-*')):
  if not d.is_dir() or not(d/'metrics.json').exists():continue
  m=json.loads((d/'metrics.json').read_text());p=(d/'runtime.sqlite').resolve();assert p.exists(),p
  native=json.loads(subprocess.check_output(['node',str(out/'read-native-evidence.mjs'),str(p)],text=True))
  events=native['events'];m['sqliteEvidenceReadable']=True;m['executionProtocol']=native['executionProtocol']
  m['requestModels']=sorted(set(e['data'].get('request',{}).get('model','unknown') for e in events if e['type']=='model.request.completed'))
  first=next((e for e in events if e['type']=='conversation.turn.resolution_rejected'),None)
  scope=m.get('temporalScope',{});m['finalScopeCorrect']=scope.get('startInclusive')=='2025-01-01T16:00:00.000Z'and scope.get('endExclusive')=='2025-01-02T16:00:00.000Z'
  m['firstTimeCorrect']=False if first and (any(str(x.get('pointer','')).startswith('/temporalScope/') for x in first['data'].get('fieldDiagnostics',[])) or 'fixed calendar period' in str(first['data'].get('feedback',''))) else (None if first else m['finalScopeCorrect'])
  usage=[e['data'].get('usage')or{} for e in events if e['type']=='model.request.completed'];m['usage']['cacheReadTokens']=sum(u.get('cacheReadInputTokens',0) for u in usage);m['usage']['cacheReported']=sum('cacheReadInputTokens'in u for u in usage)
  if not m['usage']['cacheReported']:m['usage']['cacheReadTokens']=None
  queries=[]
  for p in d.glob('workspace/**/semantic-mcp/**/*.json'):
   v=json.loads(p.read_text())
   if 'sql'in v:queries.append({k:v.get(k) for k in ['query_id','catalog_revision','status','sql','params','dataset','query_semantic_receipt','plan_verification','query_plan']})
  (d/'query-evidence.json').write_text(json.dumps(queries,ensure_ascii=False,indent=2));m['sqlRejections']=sum(q['status']=='rejected' for q in queries)
  m['catalogRevisions']=sorted(set(q['catalog_revision'] for q in queries if q['catalog_revision']))
  m['successfulDatasets']=[q['dataset'] for q in queries if q['status']=='completed']
  m['answerFaithfulToExecutedDataset']=bool(m['successfulDatasets'])and all(str(value) in (m.get('output')or'') for ds in m['successfulDatasets'] for row in (ds or{}).get('rows',[]) for value in row.values() if isinstance(value,(int,float)))
  (d/'metrics.json').write_text(json.dumps(m,ensure_ascii=False,indent=2));summaries.append({'sample':d.name,**{k:m[k]for k in ['runId','status','firstTimeCorrect','finalScopeCorrect','resolverRejections','planRejections','sqlRejections','modelRequests','toolCalls','elapsedMs','usage','catalogRevisions','successfulDatasets','answerFaithfulToExecutedDataset','requestModels','executionProtocol']}})
 (out/(group+'-summary.json')).write_text(json.dumps(summaries,ensure_ascii=False,indent=2))
 print(group,[(s['sample'],s['status'],s['firstTimeCorrect'],s['finalScopeCorrect'])for s in summaries])
