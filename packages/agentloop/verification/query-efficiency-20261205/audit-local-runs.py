import hashlib
import json
from pathlib import Path
import sqlite3
import statistics

destination = Path('/Users/zhujun/coding/agentloop/packages/agentloop/verification/query-efficiency-20261205')
destination.mkdir(exist_ok=True)
reference = None
for batch, directory in [('comparison', 'VkrQ52'), ('read-guidance-followup', 'vWUEc1')]:
    root = Path('/private/tmp/query-efficiency-live-' + directory)
    summary = json.loads((root / 'summary.json').read_text())
    results = []
    for row in summary['results']:
        database = root / (str(row['n']) + '-' + row['mode']) / 'runtime.sqlite'
        connection = sqlite3.connect(database)
        events = [(seq, kind, json.loads(data)) for seq, kind, data in connection.execute(
            'select seq,type,payload_json from run_events order by seq')]
        planned = {data['toolCallId']: data for _, kind, data in events if kind == 'tool.planned'}
        skill = next(data for _, kind, data in events if kind == 'skill.directory.resolved'
                     and data.get('skillId') == 'discovered:data-analysis')
        result = {key: value for key, value in row.items() if key not in ['answer', 'tools']}
        result['tools'] = row['tools']
        result['skillPackageHash'] = skill['packageHash']
        result['skillFilesSha256'] = {name: hashlib.sha256((Path(skill['packageRoot']) / name).read_bytes()).hexdigest()
                                      for name in ['SKILL.md', 'agentloop.executors.json', 'scripts/result_compute.py']}
        reads = []
        for seq, kind, data in events:
            action = planned.get(data.get('toolCallId'), {})
            if kind in ['tool.completed', 'tool.failed'] and action.get('toolName') == 'read_result':
                arguments = action['arguments']
                reads.append({'seq': seq, 'pointer': arguments.get('pointer'),
                              'characterOffset': arguments.get('characterOffset'),
                              'characterLimit': arguments.get('characterLimit'),
                              'succeeded': kind == 'tool.completed' and not data.get('isError'),
                              'error': data.get('error')})
            args = action.get('arguments', {}).get('args', [])
            if kind != 'tool.completed' or len(args) < 2 or args[1] != 'execute' or data.get('isError'):
                continue
            receipt = json.loads(json.loads(data['result'])['stdout'])
            source = json.loads(Path(receipt['path']).read_text())
            rows = receipt['dataset']['rows']
            answer = row['answer'].replace(',', '')
            if row['scenario'] == 'overdue':
                canonical = [(x['customer_id'], x['customer_name'], str(x['overdue_outstanding_amount'])) for x in rows]
                if reference is None:
                    reference = canonical
                checks = {'customerNameAmountOrderMatchesBaseline': canonical == reference,
                          'answerRowBindingsMatch': all(any(x['customer_id'] in line and x['customer_name'] in line
                              and format(x['overdue_outstanding_amount'], '.2f') in line for line in answer.splitlines()) for x in rows),
                          'dateBoundaryMatches': source['params'] == ['2026-12-05']}
                if 'overdue_receivable_count' in rows[0]:
                    checks['displayedCountsMatch'] = all(any(x['customer_id'] in line and
                        line.rstrip().endswith('| ' + str(x['overdue_receivable_count']) + ' |')
                        for line in answer.splitlines()) for x in rows)
            else:
                checks = {'revenueMatches': rows[0]['revenue'] == 21787485.28,
                          'countMatches': rows[0]['line_count'] == 2888,
                          'answerAmountAndCountMatch': '21787485.28' in answer and '2888' in answer,
                          'dateAndAccountMatches': source['params'] == ['6001', '2026-01-01', '2026-12-06']}
            result.update(checks=checks, datasetComplete=receipt.get('dataset_complete'),
                          sqlSha256=hashlib.sha256(source['sql'].encode()).hexdigest(),
                          rowSha256=hashlib.sha256(json.dumps(rows, sort_keys=True, ensure_ascii=False).encode()).hexdigest())
        result['reads'] = reads
        results.append(result)
    metrics = []
    for scenario in sorted({x['scenario'] for x in results}):
        for mode in sorted({x['mode'] for x in results if x['scenario'] == scenario}):
            samples = [x for x in results if x['scenario'] == scenario and x['mode'] == mode]
            metric = {'scenario': scenario, 'mode': mode, 'n': len(samples)}
            for name in ['durationMs', 'firstSqlMs', 'executionRequests', 'inputTokens']:
                values = [x[name] for x in samples]
                metric[name] = {'mean': statistics.mean(values), 'median': statistics.median(values),
                                'min': min(values), 'max': max(values)}
            metric.update(cacheReadTokens=sum(x['cacheReadTokens'] for x in samples),
                          modelRequests=sum(x['modelRequests'] for x in samples),
                          cacheReportedRequests=sum(int(x['cacheDetailCoverage'].split('/')[0]) for x in samples))
            metrics.append(metric)
    output = {'batch': batch, 'modelKey': summary['modelKey'], 'results': results, 'metrics': metrics,
              'limits': ['assessmentMode=auto_approve; completion is not independent quality approval',
                         'Small samples, two fixture questions, no speed or cache benefit attribution',
                         'Kernel copies frozen; observed Skill package hashes retained per Run; source Skill changed concurrently',
                         'Checks cover returned rows, answer bindings and selected date/account parameters; not every prose assertion']}
    (destination / (batch + '.json')).write_text(json.dumps(output, ensure_ascii=False, indent=2) + '\n')
    print(batch, 'runs', len(results), 'check failures', [(x['n'], k) for x in results for k,v in x.get('checks',{}).items() if not v])

files = ['/Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/json-stream-projection.ts',
         '/Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/command-result-projection.ts',
         '/Users/zhujun/coding/agentloop/packages/agentloop/dist/runtime/json-stream-projection.js',
         '/Users/zhujun/coding/data-agent/skills/data-analysis/SKILL.md',
         '/Users/zhujun/coding/data-agent/skills/data-analysis/agentloop.executors.json',
         '/Users/zhujun/coding/data-agent/skills/data-analysis/scripts/result_compute.py']
(destination / 'source-hashes.json').write_text(json.dumps({p: hashlib.sha256(Path(p).read_bytes()).hexdigest() for p in files}, indent=2) + '\n')
(destination / 'original-run-replay.json').write_bytes(Path('/private/tmp/query-efficiency-projection-replay.json').read_bytes())
