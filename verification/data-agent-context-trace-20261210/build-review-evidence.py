"""Project saved Run evidence; never contacts the application or executes tools."""
import csv
import hashlib
import json
from pathlib import Path
import tarfile

ROOT = Path(__file__).resolve().parent
APP = Path('/Users/zhujun/coding/data-agent')
PRIMARY = 'a6eb4e82-45e9-493c-9b24-44dfc1dafb70'
COMPARATOR = 'c14ccb69-7ff2-4add-8760-32bdce4c6a66'


def read_events(data):
    return [dict(row, data=json.loads(row['payload_json']))
            for row in sorted(data['tables']['run_events'], key=lambda row: row['seq'])]


summaries = []
for run_id in [PRIMARY, COMPARATOR]:
    folder = ROOT / run_id
    data = json.loads((folder / 'persisted.json').read_text())
    events = read_events(data)
    requests = [row for row in events if row['type'] == 'model.request.started']
    timeline = []
    for i, row in enumerate(requests):
        end = requests[i + 1]['seq'] if i + 1 < len(requests) else float('inf')
        window = [e for e in events if row['seq'] < e['seq'] < end]
        value = row['data']
        completed = next((e for e in window if e['type'] == 'model.request.completed'), None)
        composition = value['contextComposition']
        characters = composition['componentCharacters']
        usage = completed['data'].get('usage', {}) if completed else {}
        policy = next((e for e in reversed(events) if e['seq'] < row['seq']
                       and e['type'] == 'step_execution.policy_applied'), None)
        calls = [e for e in window if e['type'] == 'assistant.tool_call.committed']
        timeline.append({
            'request_seq': row['seq'], 'phase': value.get('phase'),
            'purpose': value.get('purpose'), 'step': value.get('step'),
            'model': value['request']['model'], 'layout': value['request']['promptLayout'],
            'tool_count': value['request']['toolCount'],
            'runtime_characters': characters['runtimeContext'],
            'tool_schema_characters': characters['toolSchemas'],
            'historical_tool_characters': characters['otherToolResults'],
            'input_tokens': usage.get('inputTokens'),
            'cache_read_input_tokens': usage.get('cacheReadInputTokens'),
            'output_tokens': usage.get('outputTokens'),
            'active_skill_count': composition['skillInstructionDiagnostics']['count'],
            'active_skill_characters': composition['skillInstructionDiagnostics']['characters'],
            'next_action': policy['data'].get('currentDecision', {}).get('nextAction')
            if policy and value.get('phase') == 'execution' else None,
            'tool_calls': '|'.join(e['data']['name'] for e in calls),
            'tool_call_sequences': '|'.join(str(e['seq']) for e in calls),
        })
    with (folder / 'request-metrics.csv').open('w') as output:
        writer = csv.DictWriter(output, fieldnames=list(timeline[0]))
        writer.writeheader()
        writer.writerows(timeline)
    (folder / 'request-metrics.json').write_text(json.dumps(timeline, ensure_ascii=False, indent=2))
    run = data['tables']['runs'][0]
    summaries.append({
        'run_id': run_id, 'question': run['input'], 'status': run['status'],
        'created_at_ms': run['created_at'], 'finished_at_ms': run['finished_at'],
        'duration_seconds': (run['finished_at'] - run['created_at']) / 1000,
        'model_key': run['model_key'], 'models': sorted(set(t['model'] for t in timeline)),
        'event_count': len(events), 'request_count': len(requests),
        'tool_completion_count': sum(e['type'] == 'tool.completed' for e in events),
        'reported_input_tokens_total': sum(t['input_tokens'] or 0 for t in timeline),
        'input_usage_request_coverage': sum(t['input_tokens'] is not None for t in timeline),
        'synthesis_event_sequences': [e['seq'] for e in events if e['type'] == 'runtime.observation_synthesis_requested'],
        'recovery_count': len(data['tables'].get('recovery_decisions', [])),
        'assessments': [{k: a[k] for k in ['step_id', 'assessment_method', 'approved']}
                        for a in data['tables'].get('skill_compliance_assessments', [])],
    })

primary = json.loads((ROOT / PRIMARY / 'persisted.json').read_text())
events = read_events(primary)
tools = [e for e in events if e['type'] == 'tool.completed']
inspection = [e for e in tools if e['data']['toolName'].endswith('inspect_results')]
observations = [{
    'seq': e['seq'], 'tool_call_id': e['data']['toolCallId'],
    'result_id': e['data']['resultRef']['resultId'],
    'result_sha256': e['data']['toolReceipt']['result']['sha256'],
    'signature': e['data']['runtimeObservation']['signature'],
    'scope': e['data']['toolReceipt']['output']['content']['scope'],
    'preview': json.loads(e['data']['result'])['raw']['structuredContent']['preview'],
} for e in inspection]
assert len(observations) == 3
assert len({e['signature'] for e in observations}) == 1
assert len({e['result_sha256'] for e in observations}) == 1
assert all(e['preview']['returned'] == e['preview']['total'] == 5
           and e['preview']['next_offset'] is None for e in observations)

versions = {'application': str(APP), 'kernel_files': {}}
dependency = json.loads((APP / 'package.json').read_text())['dependencies']['@zhujun/agentloop']
versions['dependency'] = dependency
with tarfile.open(APP / dependency.removeprefix('file:')) as archive:
    for name in ['agent-loop.js', 'context-assembler.js', 'models.js']:
        path = 'dist/runtime/' + name
        installed = (APP / 'node_modules/@zhujun/agentloop' / path).read_bytes()
        packaged = archive.extractfile('package/' + path).read()
        versions['kernel_files'][path] = {
            'sha256': hashlib.sha256(installed).hexdigest(),
            'archive_matches_installed': installed == packaged,
        }
        assert installed == packaged

(ROOT / 'review-summary.json').write_text(json.dumps({
    'runs': summaries, 'inspection_identity_check': observations, 'versions': versions,
    'proof_boundary': 'Persisted events and committed results, plus installed-source inspection; '
    'original full HTTP request bodies were not available. No supplier call or SQL replay performed.',
}, ensure_ascii=False, indent=2))

excerpt_specs = [
    ('node_modules/@zhujun/agentloop/dist/runtime/agent-loop.js', [(248, 258), (1075, 1092), (2339, 2362)]),
    ('node_modules/@zhujun/agentloop/dist/runtime/context-assembler.js', [(251, 258), (1516, 1520), (1853, 1877)]),
    ('node_modules/@zhujun/agentloop/dist/runtime/run-service.js', [(4575, 4598), (8710, 8723)]),
    ('node_modules/@zhujun/agentloop/dist/runtime/prompt-protocol.js', [(1, 52)]),
    ('src/planning-guidance.ts', [(22, 40)]),
    ('src/fixed-planner.ts', [(100, 124)]),
    ('src/mcp/semantic-retrieval/service.ts', [(145, 153), (174, 196)]),
]
excerpts = ['# Inspected source excerpts', '',
            'Saved for this review. Kernel archive equality is recorded in review-summary.json.',
            'Application source is the inspected checkout; no historical source snapshot is implied.', '']
for name, ranges in excerpt_specs:
    lines = (APP / name).read_text().splitlines()
    for start, end in ranges:
        excerpts += [f'## {name}:{start}-{end}', '', '```text']
        excerpts += [f'{i}: {lines[i - 1]}' for i in range(start, end + 1)]
        excerpts += ['```', '']
(ROOT / 'source-excerpts.md').write_text('\n'.join(excerpts))
print(json.dumps({'runs': summaries, 'inspection_identity_equal': True,
                  'kernel_archive_matches': True}, ensure_ascii=False))
