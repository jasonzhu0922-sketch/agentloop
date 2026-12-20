import collections
import csv
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parent
APPS = ['data-agent', 'multi-general', 'multi-report-03', 'multi-report-04']


def quantiles(values):
    values = sorted(v for v in values if v is not None)
    if not values:
        return {'n': 0}
    return {'n': len(values), 'min': values[0], 'p50': values[math.ceil(len(values)*.5)-1],
            'p90': values[math.ceil(len(values)*.9)-1], 'max': values[-1]}


all_runs, request_rows, run_rows = [], [], []
groups = {}
for app in APPS:
    folder = ROOT if app == 'data-agent' else ROOT / app
    cohort = json.load(open(folder / 'cohort.json'))
    inventory = json.load(open(folder / 'runs-index.json'))
    runs = [json.load(open(folder / 'runs' / f'{run_id}.json')) for run_id in cohort['runIds']]
    for d in runs:
        d['app'] = app
        d['relativePath'] = str((folder / 'runs' / f"{d['run']['id']}.json").relative_to(ROOT))
    all_runs += runs
    requests = [(d, q) for d in runs for q in d['requests']]
    execution = [(d, q) for d, q in requests if q['phase'] == 'execution']
    composed = [(d, q) for d, q in execution if q.get('characters')]
    characters = collections.Counter()
    for d, q in composed:
        characters.update(q['characters'])
    displaced, drops, transitions = [], [], []
    for d in runs:
        qs = [q for q in d['requests'] if q['phase'] == 'execution' and q.get('characters')]
        for a, b in zip(qs, qs[1:]):
            if not a.get('stepId') or a['stepId'] != b.get('stepId'):
                continue
            ac, bc = a['characters'], b['characters']
            pair = {'runId': d['run']['id'], 'from': a['seq'], 'to': b['seq'],
                    'nativeDelta': bc['otherToolResults'] - ac['otherToolResults'],
                    'runtimeDelta': bc['runtimeContext'] - ac['runtimeContext'],
                    'totalDelta': sum(bc.values()) - sum(ac.values())}
            transitions.append(pair)
            if pair['nativeDelta'] < 0:
                drops.append(pair)
                if pair['totalDelta'] >= 0:
                    displaced.append(pair)
    selected = [t for d in runs for t in d['tools'] if t.get('selectedDefinitions')]
    selected_definitions = sum(len(t['selectedDefinitions']) for t in selected)
    copied = sum(len(t.get('selectedDefinitionCopies', [])) for t in selected)
    event_counts = collections.Counter()
    for d in runs:
        event_counts.update(d['eventTypes'])
    groups[app] = {
        'inventoryRuns': len(inventory['runs']), 'inventoryStatuses': dict(collections.Counter(r['status'] for r in inventory['runs'])),
        'selectedCompletedRuns': len(runs), 'events': sum(d['eventCount'] for d in runs),
        'requests': len(requests), 'executionRequests': len(execution), 'compositionCoverage': len(composed),
        'usageCoverage': sum(q.get('usage', {}).get('inputTokens') is not None for _, q in requests),
        'reportedInputTokensTotal': sum(q.get('usage', {}).get('inputTokens', 0) for _, q in requests),
        'featureRuns': {k: sum(bool(d['features'].get(k)) for d in runs) for k in runs[0]['features']} if runs else {},
        'actualModels': dict(collections.Counter(q.get('request', {}).get('model', 'unknown') for _, q in requests)),
        'layouts': dict(collections.Counter(q.get('request', {}).get('promptLayout', 'unknown') for _, q in requests)),
        'inputTokensPerRequest': quantiles(q.get('usage', {}).get('inputTokens') for _, q in requests),
        'executionInputTokens': quantiles(q.get('usage', {}).get('inputTokens') for _, q in execution),
        'executionCharactersSum': dict(characters),
        'executionPeakInputPerRun': quantiles(max([q.get('usage', {}).get('inputTokens', 0) for q in d['requests'] if q['phase'] == 'execution'] or [0]) for d in runs),
        'lastExecutionHistoryCharacters': quantiles(next((q['characters']['otherToolResults'] for q in reversed(d['requests']) if q['phase']=='execution' and q.get('characters')),None) for d in runs),
        'selectedDefinitions': selected_definitions, 'selectedDefinitionExactCopiesFromPriorDiscovery': copied,
        'runsWithSelectedDefinitionCopies': sum(any(t.get('selectedDefinitionCopies') for t in d['tools']) for d in runs),
        'sameStepTransitions': len(transitions), 'nativeBodyDropTransitions': len(drops),
        'nativeDropButTotalDoesNotFall': len(displaced), 'displacedExamples': displaced[:12],
        'presentationRequests': sum(any(a.get('contextPresentation') for a in q.get('presentation') or []) for _, q in requests),
        'approvalPolicyEvents': dict(collections.Counter(a.get('approvalPolicy', 'unknown') for d in runs for a in d['assessments'] if a['type']=='candidate.approved')),
        'eventCounts': dict(event_counts),
        'toolCounts': dict(collections.Counter(t['name'] or 'unknown' for d in runs for t in d['tools'])),
    }
    for d, q in requests:
        c=q.get('characters') or {}
        request_rows.append({'app':app,'run_id':d['run']['id'],'seq':q['seq'],'phase':q['phase'],'purpose':q.get('purpose'),
          'step_id':q.get('stepId'),'model':q.get('request',{}).get('model'),'layout':q.get('request',{}).get('promptLayout'),
          'tool_count':q.get('request',{}).get('toolCount'),'input_tokens':q.get('usage',{}).get('inputTokens'),
          'system_characters':c.get('systemPrompt'),'tool_schema_characters':c.get('toolSchemas'),'runtime_characters':c.get('runtimeContext'),
          'history_tool_characters':c.get('otherToolResults'),'total_characters':sum(c.values()) if c else None})
    for d in runs:
        r=d['run']; qs=d['requests']; ex=[q for q in qs if q['phase']=='execution'];last=ex[-1] if ex else {}
        peak=max([q.get('usage',{}).get('inputTokens',0) for q in qs] or [0])
        row={'app':app,'run_id':r['id'],'question':r['input'][:350],'created_at':r['createdAt'],'request_count':len(qs),
             'peak_input':peak,'tools':len(d['tools']),'events':d['eventCount'],
             'last_history_characters':(last.get('characters')or{}).get('otherToolResults'),
             'last_runtime_characters':(last.get('characters')or{}).get('runtimeContext'),**d['features']}
        run_rows.append(row)

for name, rows in [('requests.csv',request_rows),('runs.csv',run_rows)]:
    with (ROOT/name).open('w') as f:
        w=csv.DictWriter(f,fieldnames=list(rows[0]));w.writeheader();w.writerows(rows)

case_specs = [
    ('data-agent','definition_transfer',lambda d:any(t.get('selectedDefinitionCopies') for t in d['tools'])),
    ('data-agent','multi_query',lambda d:d['features']['multipleSql']),
    ('data-agent','recovery',lambda d:d['features']['recovery']),
    ('data-agent','partial_read',lambda d:d['features']['partial'] and d['features']['readResult']),
    ('multi-general','file_workflow',lambda d:d['features']['fileRead'] and d['features']['crossStep']),
    ('multi-general','recovery',lambda d:d['features']['recovery']),
    ('multi-general','largest_context',lambda d:True),
    ('multi-report-03','report_delivery',lambda d:d['features']['crossStep']),
    ('multi-report-03','failure',lambda d:d['features']['failure']),
    ('multi-report-04','report_delivery',lambda d:True),
]
cases=[]
used=set()
for app,kind,predicate in case_specs:
    candidates=[d for d in all_runs if d['app']==app and predicate(d) and d['run']['id'] not in used]
    if not candidates:continue
    d=max(candidates,key=lambda d:max([q.get('usage',{}).get('inputTokens',0) for q in d['requests']] or [0]))
    used.add(d['run']['id']);cases.append({'app':app,'kind':kind,'runId':d['run']['id'],'question':d['run']['input'],
       'path':d['relativePath'],'features':d['features'],'requestCount':len(d['requests']),
       'peakInput':max([q.get('usage',{}).get('inputTokens',0) for q in d['requests']]or[0])})

output={'cohort':'completed-only observational corpus; not a quality baseline or A/B',
        'runs':len(all_runs),'requests':len(request_rows),'groups':groups,'cases':cases}
(ROOT/'summary.json').write_text(json.dumps(output,ensure_ascii=False,indent=2));(ROOT/'summary.json').chmod(0o600)
print(json.dumps({'runs':output['runs'],'requests':output['requests'],'groups':{k:{f:v[f] for f in ['selectedCompletedRuns','requests','executionRequests','compositionCoverage','usageCoverage','featureRuns','selectedDefinitions','selectedDefinitionExactCopiesFromPriorDiscovery','nativeBodyDropTransitions','nativeDropButTotalDoesNotFall','presentationRequests']} for k,v in groups.items()},'cases':cases},ensure_ascii=False))
