from pathlib import Path
import json,hashlib
root=Path("apps/agentloop-multi-runtime/data/runtime-archives")
cid="0f9bf3cf-53c0-46f6-8b90-b1db18b3df8d"
read=lambda p:json.loads(p.read_bytes())
runs={}
for p in root.glob('*/*/snapshots/*.json'):
 if cid.encode() not in p.read_bytes():continue
 snap=read(p)
 r=snap['summary']['run']
 if r['conversation_id']!=cid:continue
 if r['id'] not in runs or runs[r['id']][1]['summary']['lastEventSeq']<snap['summary']['lastEventSeq']:runs[r['id']]=(p,snap)
def events(p):
 return sorted([(e['seq'],e['type'],json.loads(e['payload_json'])) for f in (p.parent.parent/'events').glob('*.json') for e in read(f)])
ordered=sorted(runs.values(),key=lambda v:v[1]['summary']['run']['created_at'])
names=set('resolve_conversation_turn clarify_goal submit_conversation_turn_correction read_conversation_history search_history select_methods request_planning_input request_work_graph report_unavailable_method submit_step_candidate request_work_transition submit_assessment repair_assessment bind_delivery_target read_result submit_outcome_plan submit_plan_field_correction submit_recovery_decision submit_recovery_replan replace_recovery_method'.split())
for p,s in ordered:
 for seq,t,d in events(p):
  if t=='plan.step.started':names.update(d['toolNames'])
  if t=='tool.planned':names.add(d['toolName'])
lookup={hashlib.sha256(n.encode()).hexdigest():n for n in names}
records=[]
for i,(p,s) in enumerate(ordered,1):
 r=s['summary']['run']
 es=events(p)
 assert [e[0] for e in es]==list(range(1,s['summary']['lastEventSeq']+1))
 def fields(d,ks):return {k:d[k] for k in ks.split() if k in d}
 rec=dict(turn=i,run=r['id'],status=r['status'],seconds=(r['finished_at']-r['created_at'])/1000,input=r['input'],answer=r['output'],model=r['model_key'],requests=[],bindings=[],actions=[],assessments=[],repairs=[],delivered=False)
 records.append(rec)
 prev=None
 for seq,t,d in es:
  if t=='runtime.capability_snapshot.created' and d['snapshot']['scope']=='run_authorized':
   rec['providerGroups']={a['label']:{cap['id']:[o['label'] for o in a['operations'] if any(c['id']==cap['id'] for c in o.get('capabilities',[]))] for cap in a['capabilities']} for a in d['snapshot']['sources']}
  if t=='conversation.turn.resolved':rec['resolution']=fields(d,'mode relation inputMode requiredUploadedSourceIds evidenceDemand targetRunId')
  if t=='conversation.turn.resolution_rejected':rec['repairs'].append(dict(seq=seq,reason=d.get('feedback'),paths=[a.get('path') for a in d.get('fieldDiagnostics',[])]))
  if t=='planning.started':rec['planning']=fields(d,'availableSkillCount availableCapabilityCount baseOperationCount availableToolCount')
  if t=='plan.step.started':
   prev=None
   rec['bindings'].append(dict(seq=seq,**fields(d,'stepId skillIds requiredCapabilities'),grant=d['toolNames'],**fields(d['executionBinding'],'resolvedToolNames inputResultRefs requiredToolSourceIds requiredUploadedSourceIds')))
  if t=='tool.planned':rec['actions'].append(dict(seq=seq,**fields(d,'toolName toolCallId')))
  if t in ('tool.completed','tool.rejected','tool.failed'):
   for a in rec['actions']:
    if a['toolCallId']==d.get('toolCallId'):a.update(event=t,**fields(d,'operationStatus isError'))
  if t=='terminal.delivery_committed':rec['delivered']=True
  if t=='skill.compliance.assessed':rec['assessments'].append(fields(d,'assessmentMethod approvalPolicy approved'))
  if t!='model.request.completed':continue
  for attempt in d['promptDiagnostics']['attempts']:
   cat=attempt['toolCatalog']
   entries=cat['entries']
   assert cat['entryOrder']=='provider_wire' and len(entries)==cat['count'] and not cat['entriesTruncated']
   tools=[lookup.get(e['nameSha256'],'?'+e['nameSha256'][:10]) for e in entries]
   defs={n:e['definitionSha256'] for n,e in zip(tools,entries)}
   item=dict(seq=seq,bytes=attempt["components"].get("tools",{}).get("bytes"),stage=d.get('purpose',d['phase']),protocol=d['request']['protocol'],layout=d['request'].get('promptLayout'),tools=tools,definitions=defs,usage=d.get('usage'),comparison=cat['comparison'],duplicates=len(tools)-len(set(tools)))
   if d['phase']=='execution':
    if prev is not None:
     added=[n for n in tools if n not in prev]
     item.update(added=added,removed=[n for n in prev if n not in defs],changed=[n for n in tools if n in prev and prev[n]!=defs[n]],stable=tools==[n for n in prev if n in defs]+added)
    prev=defs
   rec['requests'].append(item)
assert len(records)==10
assert all(not q["duplicates"] and not any(n.startswith("?") for n in q["tools"]) and q.get("stable",True) and not q.get("changed") for r in records for q in r["requests"])
assert all(len(r["actions"])==len([1 for _,t,d in events(p) if t=="tool.dispatched"]) for r,(p,s) in zip(records,ordered))
ws=Path('apps/agentloop-multi-runtime/data/local/workspace/conversations')/cid
for i,(p,s) in enumerate(ordered):
 r=records[i]
 r['artifacts']=[]
 for a in s['tables'].get('registered_artifacts',[]):
  f=json.loads(a['descriptor_json'])
  if f['runId']!=r['run']:continue
  assert f['path'] in ('LQ719.xlsx','domains.md')
  assert hashlib.sha256((ws/f['path']).read_bytes()).hexdigest()==f['sha256']
  r['artifacts'].append(fields(f,'path bytes sha256'))
 for _,t,d in events(p):
  if t=='tool.completed' and d['toolName']=='webfetch':
   web=json.loads(d['result']); md=(ws/'domains.md').read_text()
   assert web["title"] in md and web['url'] in md and 'They are not available for registration or transfer.' in md and 'They are not available for registration or transfer.' in web["content"]
  if t=='tool.planned' and d['toolName'] in ['mcp_amap_mcp_maps_distance','mcp_amap_mcp_maps_weather','webfetch','extract_source_tables','computer_compute_table','load_skill']:
   next(a for a in r['actions'] if a['toolCallId']==d['toolCallId'])['input']=d['arguments']
  if t=='tool.completed' and d['toolName'].startswith('mcp_amap'):
   next(a for a in r['actions'] if a['toolCallId']==d['toolCallId'])['receipt']=json.loads(json.loads(d['result'])['text'])
doc=dict(conversation=cid,source='Multi Runtime 5174 / runtime archive / model.request.completed / promptDiagnostics.attempts.toolCatalog / provider_wire',runs=records)
out=Path('verification/multi-5174-LQ719')
(out/'evidence.json').write_text(json.dumps(doc,ensure_ascii=False,indent=2)+'\n')
for r in records:print(r['turn'],r['artifacts'],len(r['actions']))
print(len(records),sum(len(r['actions']) for r in records),sum(bool(q.get('added')) for r in records for q in r['requests']))
