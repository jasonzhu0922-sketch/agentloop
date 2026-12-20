import collections
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
summary = json.load(open(ROOT / 'summary.json'))
assert set(summary['groups']) == {'data-agent', 'multi-general', 'multi-report-03', 'multi-report-04'}
assert summary['runs'] == 267 and summary['requests'] == 3273
assert sum(g['compositionCoverage'] for g in summary['groups'].values()) == 2694
assert sum(g['nativeBodyDropTransitions'] for g in summary['groups'].values()) == 193
assert sum(g['nativeDropButTotalDoesNotFall'] for g in summary['groups'].values()) == 137
ids = []
for app in summary['groups']:
    folder = ROOT if app == 'data-agent' else ROOT / app
    cohort = json.load(open(folder / 'cohort.json'))
    ids += cohort['runIds']
    for run_id in cohort['runIds']:
        d = json.load(open(folder / 'runs' / f'{run_id}.json'))
        assert d['run']['status'] == 'completed'
        assert all(q.get('characters') is not None for q in d['requests'] if q['phase'] == 'execution')
assert len(ids) == len(set(ids)) == 267


def load(app, prefix):
    folder = ROOT if app == 'data-agent' else ROOT / app
    doc = json.load(open(next((folder / 'raw').glob(prefix + '*.json'))))
    events = [dict(e, data=json.loads(e['payload_json'])) for e in doc['tables']['run_events']]
    return doc, events


def payload(event):
    v = json.loads(event['data']['result'])
    return v.get('raw', {}).get('structuredContent', v)


facts = []
doc, es = load('data-agent', '5059190b')
reads = [e for e in es if e['type'] == 'tool.completed' and e['data'].get('toolName', '').endswith('inspect_results')]
ps = [payload(e) for e in reads]
assert len(reads) == 19
assert len({hashlib.sha256(json.dumps(p, sort_keys=True, ensure_ascii=False).encode()).hexdigest() for p in ps}) == 1
assert all(p['preview']['offset'] == 0 and p['preview']['returned'] == 10
           and p['preview']['total'] == 1423 and p['preview']['next_offset'] == 10 for p in ps)
facts.append({'app': 'data-agent', 'runId': doc['runId'], 'kind': 'unchanged_partial_window_repeated',
              'inspectionCount': 19, 'distinctPayloads': 1, 'returned': 10, 'total': 1423, 'nextOffset': 10,
              'firstEvent': reads[0]['seq'], 'lastEvent': reads[-1]['seq'],
              'boundary': 'same window repeated; complete source does not mean complete presented window'})

doc, es = load('multi-general', '14135b85')
by_seq = {e['seq']: e for e in es}
failed, repaired = payload(by_seq[480]), payload(by_seq[702])
assert failed['exitCode'] == 1 and len(failed['fileChanges']) == 1
assert repaired['exitCode'] == 0
patches = [payload(by_seq[i]) for i in [556, 671]]
assert all(p['before']['sha256'] != p['after']['sha256'] for p in patches)
acceptance, registration = payload(by_seq[760]), payload(by_seq[788])
assert acceptance['verdict'] == 'caveated'
assert acceptance['artifact']['sha256'] == registration['artifacts'][0]['sha256']
facts.append({'app': 'multi-general', 'runId': doc['runId'], 'kind': 'versioned_authoring_and_failed_effect',
              'failedCommandEvent': 480, 'failedCommandObservedFileChanges': 1, 'successfulRebuildEvent': 702,
              'patches': [{'path': p['path'], 'before': p['before']['sha256'], 'after': p['after']['sha256']} for p in patches],
              'acceptanceEvent': 760, 'verdict': acceptance['verdict'], 'registrationEvent': 788,
              'acceptedAndRegisteredHashEqual': True,
              'boundary': 'failed command had a file effect; new version does not resolve caveated acceptance'})

doc, es = load('multi-report-03', 'b2924c67')
command = next(e for e in es if e['type'] == 'tool.completed' and e['data'].get('toolName') == 'computer_run_command')
p = payload(command)
binding = p['deliveryBinding']
assert len(p['fileChanges']) == 8 and len(binding['formalOutputPaths']) == 1 and len(binding['supportPaths']) == 7
facts.append({'app': 'multi-report-03', 'runId': doc['runId'], 'kind': 'formal_output_vs_support_files',
              'event': command['seq'], 'observedFiles': 8, 'formalFiles': 1, 'supportFiles': 7,
              'boundary': 'support files remain evidence; they are not seven additional delivery obligations'})

doc, es = load('multi-report-03', '8aec2ade')
calls = [(e['seq'], c) for e in es if e['type'] == 'assistant.committed'
         for c in e['data'].get('toolCalls', []) if c['name'] == 'read_result']
assert len(calls) == 4
assert [c['arguments']['characterOffset'] for _, c in calls] == [171, 12171, 24171, 36171]
assert len({c['arguments']['resultId'] for _, c in calls}) == 1
assert all(c['arguments']['pointer'] == '/stdout' for _, c in calls)
facts.append({'app': 'multi-report-03', 'runId': doc['runId'], 'kind': 'necessary_disjoint_read_windows',
              'reads': [{'event': seq, 'offset': c['arguments']['characterOffset'],
                         'limit': c['arguments']['characterLimit']} for seq, c in calls],
              'boundary': 'distinct contiguous ranges are not repeated observations'})

doc, es = load('multi-general', '70631376')
recovery = [e for e in es if e['type'] == 'model.request.started' and e['data'].get('purpose') == 'recovery_planning']
assert len(recovery) == 2
assert recovery[0]['data']['contextComposition']['componentCharacters']['runtimeContext'] == 362091
facts.append({'app': 'multi-general', 'runId': doc['runId'], 'kind': 'recovery_context_growth',
              'requests': [{'seq': e['seq'], 'runtimeCharacters': e['data']['contextComposition']['componentCharacters']['runtimeContext']} for e in recovery],
              'boundary': 'recovery must receive exact failure context and permitted changes; not merely replay the entire execution narrative'})

manifest = {'scope': 'Data Agent and Multi Runtime general/report only; standalone Report Agent excluded',
            'runs': 267, 'requests': 3273, 'executionCompositionCoverage': '2694/2694',
            'uniqueRunIds': True, 'caseFacts': facts,
            'limits': ['completed is not semantic acceptance', 'metadata unknown is not zero',
                       'observational mixed models/versions are not causal A/B',
                       'no release policy, provider call, restart, or tool effect performed']}
(ROOT / 'validated-cases.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
(ROOT / 'validated-cases.json').chmod(0o600)
print(json.dumps({'validatedRuns': len(ids), 'validatedCaseFamilies': len(facts), 'standaloneReportExcluded': True}))
