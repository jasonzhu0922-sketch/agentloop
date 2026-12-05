import json,random,statistics
from pathlib import Path
root=Path('packages/agentloop/verification/history-prefix-20261205')
results={}
for name in ['qwen-paired-20','deepseek-paired-20']:
 path=root/name
 meta=json.loads((path/'summary.json').read_text())
 rows=[json.loads(s) for s in (path/'requests.jsonl').read_text().splitlines()]
 selected=[r for r in rows if r['group'] in meta['completeGroups'] and r['round']>0]
 pairs=[]
 for group in meta['completeGroups']:
  layouts={layout:[r for r in selected if r['group']==group and r['layout']==layout] for layout in ['stable-prefix-v1','history-prefix-v1']}
  pairs.append({k:[statistics.mean(r[k] for r in layouts[l]) for l in layouts] for k in ['firstVisibleMs','durationMs']})
 rng=random.Random(20261205)
 metrics={}
 for key in ['firstVisibleMs','durationMs']:
  def improvement(sample):
   old=statistics.mean(p[key][0] for p in sample);new=statistics.mean(p[key][1] for p in sample)
   return (old-new)/old
  samples=sorted(improvement([rng.choice(pairs) for _ in pairs]) for _ in range(10000))
  metrics[key]={'meanStableMs':statistics.mean(p[key][0] for p in pairs),'meanHistoryMs':statistics.mean(p[key][1] for p in pairs),'relativeImprovement':improvement(pairs),'pairedGroupBootstrap95':[samples[249],samples[9749]]}
 rounds={str(n):{l:sorted(set(r['usage']['cacheReadInputTokens'] for r in selected if r['round']==n and r['layout']==l)) for l in ['stable-prefix-v1','history-prefix-v1']} for n in [1,2,3]}
 report={'groups':len(pairs),'bootstrapReplicates':10000,'bootstrapSeed':20261205,'definition':'relative reduction in paired group mean; group is resampling unit; subsequent rounds only','latency':metrics,'cacheReadByRound':rounds,'summary':meta['summary'],'allRequests':len(rows),'errors':sum(bool(r.get('failed')) for r in rows),'qualityFailures':sum(not r.get('qualityPassed',True) for r in rows)}
 (path/'paired-analysis.json').write_text(json.dumps(report,indent=2)+'\n')
 results[name]=report
print(json.dumps(results,indent=2))
