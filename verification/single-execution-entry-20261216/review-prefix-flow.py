from pathlib import Path
import json
root=Path(__file__).resolve().parent
specs=[('replan','replan-prefix-flow-validated'),('recovery','recovery-prefix-flow-validated'),('data-demo','Q1-demo-prefix-flow-validated-candidate')]
summary=[]
for case,stem in specs:
 run=json.loads((root/(stem+'.json')).read_text());directory=root/'private'/stem
 results=json.loads((directory/'results.json').read_text());answer=(directory/'answer.txt').read_text()
 usage=[r['usage'] for r in run['requests'] if isinstance(r.get('usage',{}).get('cacheReadInputTokens'),(int,float))]
 tokens=sum(r.get('inputTokens',0) for r in usage);cached=sum(r['cacheReadInputTokens'] for r in usage)
 graphs=[i for i,r in enumerate(run['requests']) if 'submit_outcome_plan' in r.get('returnedTools',[])]
 source_indices=[i for i,r in enumerate(run['requests']) if any(n.startswith('mcp_') or n.endswith('execute_sql') for n in r.get('returnedTools',[]))]
 checks={'formalCompletion':run['status']=='completed','noBoundary':not run.get('boundary'),
  'noInitialIndependentPlanner':not graphs or bool(source_indices) and min(graphs)>min(source_indices),
  'expectedOnDemandGraphCount':len(graphs)==(1 if case=='replan' else 0)}
 if case!='data-demo':
  geos=[geo for row in results if row['tool']=='mcp_amap_mcp_maps_geo' for geo in json.loads(json.loads(row['result']['payload']['content'])['text'])['results']]
  locations=list(dict.fromkeys(g['location'] for g in geos))
  sums=[json.loads(row['result']['payload']['content']) for row in results if row['tool']=='calculate_sum']
  expected=sum(float(v.split(',')[1]) for v in locations) if case=='replan' else sum(map(float,locations[0].split(',')))
  checks.update(sourceCallCount=len(geos)==(2 if case=='replan' else 1),distinctLocations=len(locations)==(2 if case=='replan' else 1),oneCalculation=len(sums)==1,
    calculationMatchesSource=len(sums)==1 and abs(sums[0]['sum']-expected)<1e-9,answerIncludesCoordinates=all(all(part in answer for part in loc.split(',')) for loc in locations),
    answerIncludesSum=str(round(expected,6)) in answer,noAdmissionRejection=not run['rejections'])
  if case=='recovery':checks['interruptionActuallyInjected']=run['faultInjected']
 else:
  queries=[json.loads(row['result']['payload']['content'])['raw']['structuredContent'] for row in results if (row.get('tool') or '').endswith('execute_sql')]
  expected=json.loads((root/'private/independent-oracle.json').read_text())['checks']['Q1-demo']['result']['rows'][0]
  checks.update(oneQuery=len(queries)==1,numeric=queries[0]['dataset']['rows'][0]['sales_amount']==expected['sales_amount'],
    answer=str(expected['sales_amount']) in answer.replace(',',''),semanticReceipt=queries[0]['query_semantic_receipt']['status']=='consistent',
    period=queries[0]['query_observation']['execution_scope']['params']==['completed','2025-01-01','2026-01-01'])
 summary.append({'case':case,'runId':run['runId'],'modelInvocations':len(run['requests']),'cacheReportedResponses':len(usage),'knownCachedInputTokens':cached,
  'inputTokensWithReportedCache':tokens,'cacheRatio':cached/tokens if tokens else None,'checks':checks,'allFocusedChecksPassed':all(checks.values())})
report={'sourceManifest':'prefix-flow-source-manifest.json','scope':'Current source overlay; history-prefix-v1; deepseek-v4.1-flash; model result assessment. Single samples, no paired performance baseline.',
  'summary':summary,'allFocusedCasesPassed':all(r['allFocusedChecksPassed'] for r in summary),'dataValidationBoundary':{'scenario':'demo','salesTermStatus':'provisional','productionBusinessAcceptance':'unverified'},
  'retainedFailure':'replan-prefix-flow-validated completed correctly but repeated Beijing acquisition after five current-Step-unbound Shanghai Result reads failed. Do not treat final numerical correctness as convergence acceptance.'}
(root/'prefix-flow-review.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
print(json.dumps(report,ensure_ascii=False))
