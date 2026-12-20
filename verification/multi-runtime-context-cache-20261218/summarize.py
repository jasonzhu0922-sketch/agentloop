"""Recompute the 2026-12-18 Multi Runtime audit offline. Run from the repository root."""
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta
from pathlib import Path
from xml.etree import ElementTree
import hashlib
import json
import zipfile

ROOT = Path('apps/agentloop-multi-runtime/data/runtime-archives')
TZ = timezone(timedelta(hours=8))
START = '2026-12-18 00:00:00'
CUT = '2026-12-18 16:05:00'
RESTART = '2026-12-18 15:52:55'
PRIOR = {'91c1b7d6', '4ba7633d', 'b5870e68', 'd0b4bbac', 'b802c4dc', '6ab3fd3d', 'd5c7c411'}


def read(p):
    return json.loads(p.read_bytes())


def local(t):
    return datetime.fromtimestamp(t / 1000, TZ).strftime('%Y-%m-%d %H:%M:%S')


def archives():
    # Each run may have multiple snapshots after a conversation is reopened.
    by_id = {}
    for p in ROOT.glob('*/*/snapshots/*.json'):
        if datetime.fromtimestamp(p.stat().st_mtime, TZ).date().isoformat() < '2026-12-14':
            continue
        snapshot = read(p)
        summary = snapshot['summary']
        run = summary['run']
        rid = run['id']
        if not run['finished_at'] or local(run['finished_at']) >= CUT:
            continue
        if local(run['created_at']) < START and rid[:8] not in PRIOR:
            continue
        if rid in by_id:
            assert by_id[rid][1] == summary['lastEventSeq']
        by_id[rid] = (p, summary['lastEventSeq'])
    result = {}
    for rid, (p, last) in by_id.items():
        snap = read(p)
        run = snap['summary']['run']
        seq = sorted((e for f in (p.parent.parent/'events').glob('*.json') for e in read(f)),
                     key=lambda e: e['seq'])
        assert [e['seq'] for e in seq] == list(range(1, last + 1))
        assert all(e['run_id'] == rid for e in seq)
        events = defaultdict(list)
        for e in seq:
            events[e['type']].append(json.loads(e['payload_json']))
        assert rid[:8] not in result
        result[rid[:8]] = run, events, snap['tables'].get('registered_artifacts', [])
    return dict(sorted(result.items(), key=lambda item: item[1][0]['created_at']))


def stats(calls):
    inputs = hits = misses = zeros = output = 0
    for x in calls:
        u = x['usage']
        assert x['cacheUsageReporting'] == 'reported'
        assert u['inputTokens'] == u['cacheReadInputTokens'] + u['inputTokensNoCache']
        inputs += u['inputTokens']
        hits += u['cacheReadInputTokens']
        misses += u['inputTokensNoCache']
        output += u['outputTokens']
        zeros += u['cacheReadInputTokens'] == 0
    return dict(calls=len(calls), input=inputs, cached=hits, uncached=misses, output=output,
                hitPct=round(100*hits/inputs, 3) if inputs else None, zeroReads=zeros)


def diag(x):
    a, = x['promptDiagnostics']['attempts']
    return a


def execution(calls):
    return [x for x in calls if x['phase'] == 'execution']


def shape(xs):
    assert all(x['request']['promptLayout'] == 'history-prefix-v1' and
               x['request']['protocol'] == 'chat-completions' for x in xs)
    sizes = {k: [diag(x)['components'][k]['bytes'] for x in xs]
             for k in ('tools', 'history', 'instructions', 'runtimeState')}
    return dict(firstTools=xs[0]['request']['toolCount'], firstInput=xs[0]['usage']['inputTokens'],
                peakInput=max(x['usage']['inputTokens'] for x in xs),
                firstBytes={k: v[0] for k, v in sizes.items()},
                peakBytes={k: max(v) for k, v in sizes.items()},
                sumBytes={k: sum(v) for k, v in sizes.items()})


def verify_docs(rows):
    for row in rows:
        d = json.loads(row['descriptor_json'])
        path = (ROOT/d['storageRef']).resolve()
        assert ROOT.resolve() in path.parents and d['name'].lower().endswith('.docx')
        assert d['registration']['status'] == 'registered'
        assert hashlib.sha256(path.read_bytes()).hexdigest() == d['sha256']
        with zipfile.ZipFile(path) as f:
            assert f.testzip() is None
            ElementTree.fromstring(f.read('word/document.xml'))
    return len(rows)


data = archives()
today = [k for k, (r, _, _) in data.items() if local(r['created_at']) >= START]
latest = [k for k in today if local(data[k][0]['created_at']) >= RESTART]
assert latest == ['36aae256', '337948fd', '3052dc4a', '446b0040']
assert data[latest[2]][0]['conversation_id'] == data[latest[3]][0]['conversation_id']
assert data[latest[0]][0]['input'] == data[latest[1]][0]['input']
assert len({(data[k][0]['input'], data[k][1]['run.started'][0]['sources'][0]['sha256'])
            for k in ['91c1b7d6', '973a80ff', '87ff8d21']}) == 1
assert len({data[k][0]['input'] for k in ['b5870e68', 'b802c4dc', 'd0b4bbac', '2661c637', '3052dc4a']}) == 1


def calls(keys):
    return [x for k in keys for x in data[k][1]['model.request.completed']]


def group(keys):
    starts = sum(len(data[k][1]['model.request.started']) for k in keys)
    failures = [x for k in keys for x in data[k][1]['model.request.failed']]
    assert all(not x.get('usage') for x in failures)
    xs = calls(keys)
    assert len(xs) + len(failures) == starts
    return dict(runs=len(keys), statuses=Counter(data[k][0]['status'] for k in keys),
                started=starts, failedWithoutUsage=len(failures), **stats(xs))


def detail(k):
    r, ev, rows = data[k]
    xs = calls([k])
    ex = execution(xs)
    planned = ev['tool.planned']
    queries = [json.dumps(t['arguments'], sort_keys=True) for t in planned
               if t['toolName'].endswith('report_data_call')]
    return dict(start=local(r['created_at']), status=r['status'], model=xs[0]['request']['model'],
                durationSec=round((r['finished_at']-r['created_at'])/1000, 2),
                rejections=len(ev['conversation.turn.resolution_rejected']),
                artifactCount=len(rows), **stats(xs), execution=dict(**stats(ex), **shape(ex)),
                reportCalls=len(queries), uniqueReportArgs=len(set(queries)),
                accountSearches=sum(t['toolName'].endswith('search_company_accounts') for t in planned),
                prepareCalls=sum('prepare-inputs' in t['arguments'].get('args', [])
                                 for t in planned if t['toolName'] == 'computer_run_command'))


def by_catalog(xs):
    groups = defaultdict(list)
    for x in execution(xs):
        groups[diag(x).get('toolCatalog', {}).get('comparison', 'unknown')].append(x)
    return {k: stats(v) for k,v in groups.items()}


def before_after():
    idx = read(Path('verification/prefix-cache-real-effect-20261218/run-index.json'))
    for scenario in ('pdf', 'route'):
        runs = [x for x in idx if x['scenario'] == scenario]
        both = set.intersection(*[{x['group'] for x in runs if x['variant'] == v and x['passed']}
                                  for v in ('baseline', 'c2')])
        pair = {}
        for v in ('baseline', 'c2'):
            rows = [x for x in runs if x['variant'] == v and x['group'] in both]
            assert all(x['usageCovered'] == x['modelRequests'] and x['covered']==x['input'] for x in rows)
            total = sum(x['input'] for x in rows)
            hits = sum(x['cache'] for x in rows)
            pair[v] = dict(groups=sorted(both), calls=sum(x['modelRequests'] for x in rows),
                           input=total, uncached=total-hits, hitPct=round(hits*100/total, 3))
        yield scenario, pair


out = dict(cutoffExclusive=CUT, today=group(today), latest=group(latest),
           latestDocsVerified={k: verify_docs(data[k][2]) for k in latest},
           latestCatalog=by_catalog(calls(latest)), todayCatalog=by_catalog(calls(today)),
           latestShape=shape(execution(calls(latest))),
           latestResolverRetries=stats([x for x in calls(latest) if x.get('resolverAttempt', 0)>1]),
           matchedExperiments=dict(before_after()), runs={k: detail(k) for k in data})
for name, keys in [('latestFlash',latest[1:]), ('latestGC',latest[:1]),
                   ('correctedGoal',latest[2:]), ('priorPrepayGC',['b5870e68','d0b4bbac','b802c4dc']),
                   ('completed',[k for k in today if data[k][0]['status']=='completed']),
                   ('notCompleted',[k for k in today if data[k][0]['status']!='completed'])]:
    out[name] = dict(**group(keys), catalog=by_catalog(calls(keys)))
afternoon_gc = [k for k in today if local(data[k][0]['created_at']) >= '2026-12-18 13:51:00'
                and calls([k])[0]['request']['model'] == 'DeepSeek-V4-flash-GC']
out['afternoonGC'] = dict(**group(afternoon_gc), catalog=by_catalog(calls(afternoon_gc)))
# The four model responses selecting prepare-inputs again after event 351.
events = data['337948fd'][1]
assert [len(t['arguments']['resultIds']) for t in events['tool.planned']
        if t['toolName'] == 'materialize_result_json'] == [2, 2, 2, 4]
out['repeatedPreparation'] = stats(events['model.request.completed'][14:18])
print(json.dumps(out, indent=2))
