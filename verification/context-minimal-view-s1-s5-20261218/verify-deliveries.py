import hashlib
import json
import subprocess
import sqlite3
from decimal import Decimal
import re
from pathlib import Path
from PIL import Image
from pypdf import PdfReader

root = Path(__file__).resolve().parent
original = Path('/Users/zhujun/coding/agentloop/apps/agentloop-multi-runtime/data/local/workspace/conversations/816753d6-926f-47e3-ae46-14cacab5fdf3/inputs')
sources = [original / 'src_99e8623b23cf4f7683c4254cef3a7a36/2603.16975v1.pdf',
           original / 'src_b63ceed90ddc4452839ce7069a5021e1/关于发布合同管理常见问题及提升合同管理质量的通知.pdf']
render_root = root / 'private/render-verification'
render_root.mkdir(parents=True, exist_ok=True)
def render(path, label):
    directory = render_root / label
    directory.mkdir(exist_ok=True)
    subprocess.run(['/opt/homebrew/bin/pdftoppm', '-r', '36', '-png', str(path), str(directory / 'page')],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    results = []
    for page in sorted(directory.glob('page-*.png'), key=lambda p: int(p.stem.split('-')[-1])):
        with Image.open(page) as image:
            pixels = image.convert('RGB')
            results.append({'size': list(pixels.size), 'sha256': hashlib.sha256(pixels.tobytes()).hexdigest(),
                            'visible': pixels.convert('L').getextrema()[0] < 245})
    return results
original_pages = render(sources[0], 'source-1') + render(sources[1], 'source-2')
report = {'pdf': {}, 'routes': [], 'data': {}, 'boundary': 'Independent raster, source-result and formal-state checks; this is engineering verification, not user business acceptance.'}
for sample in ['pdf-full-catalog', 'pdf-scoped-final']:
    pages = render(root / 'private' / sample / 'merged.pdf', sample)
    report['pdf'][sample] = {'pages': len(pages), 'sourcePages': [len(PdfReader(p).pages) for p in sources],
                            'pixelsMatchInOrder': pages == original_pages,
                            'allPagesHaveVisibleContent': all(page['visible'] for page in pages)}
    report['pdf'][sample]['accepted'] = len(pages) == 20 and pages == original_pages and all(page['visible'] for page in pages)
route = json.loads((root / 'route-final-summary.json').read_text())
observations = json.loads((root / 'private/route-final/observations.json').read_text())
for turn, destination in zip(route['turns'], ['杭州', '武汉', '乌鲁木齐']):
    driving = [item for item in observations if item['runId'] == turn['runId'] and item['name'].endswith('_maps_direction_driving')]
    answer = (root / 'private/route-final' / (turn['runId'] + '-answer.txt')).read_text()
    result = json.loads(driving[-1]['result']['text']) if driving else {}
    path = result.get('paths', [{}])[0]
    goal = turn['resolution']['effectiveGoal']
    current = destination in goal and all(old not in goal for old in ['杭州', '武汉', '乌鲁木齐'] if old != destination)
    constraints = ' '.join(turn['resolution']['userConstraints'])
    current_constraints = destination in constraints and all(old not in constraints for old in ['杭州', '武汉', '乌鲁木齐'] if old != destination)
    exact_distance = path.get('distance', '')
    exact_duration = path.get('duration', '')
    numeric_answer = exact_distance.replace(',', '') in answer.replace(',', '') and exact_duration.replace(',', '') in answer.replace(',', '')
    args_match = bool(driving) and result.get('origin') == driving[-1]['arguments']['origin'] and result.get('destination') == driving[-1]['arguments']['destination']
    report['routes'].append({'runId': turn['runId'], 'destination': destination, 'currentGoal': current,
                             'currentConstraints': current_constraints, 'mapArgumentsMatchResult': args_match,
                             'distanceMeters': exact_distance, 'durationSeconds': exact_duration,
                             'answerMatchesExactNumbers': numeric_answer,
                             'accepted': turn['status'] == 'completed' and current and current_constraints and args_match and numeric_answer})
for sample in ['Q1-demo-1-candidate', 'Q1-market-2-candidate', 'Q3-material-calendar-2-candidate']:
    run = json.loads((root / (sample + '.json')).read_text())
    records = json.loads((root / 'private' / sample / 'results.json').read_text())
    successes = []
    for record in records:
        if 'execute_' not in record.get('tool', ''):
            continue
        value = json.loads(record['result']['payload']['content']).get('raw', {}).get('structuredContent', {})
        if (value.get('dataset_complete') is True and value.get('execution_state') == 'completed'
                and value.get('status') == 'completed' and value.get('query_observation')):
            successes.append(value)
    data = successes[-1] if successes else {}
    answer = (root / 'private' / sample / 'answer.txt').read_text()
    numbers = [str(value).replace(',', '') for row in data.get('dataset', {}).get('rows', []) for value in row.values() if isinstance(value, (int, float))]
    observation = data.get('query_observation', {})
    expected_time = ('2024-12-31T16:00:00.000Z', '2025-12-31T16:00:00.000Z') if sample.startswith('Q1-demo') else ('2025-01-01T16:00:00.000Z', '2025-01-02T16:00:00.000Z')
    expected_sources = {'sales_order_items', 'sales_orders'} if sample.startswith('Q1-demo') else {'mb_index_main_data', 'mb_index_main_info'}
    if sample.startswith('Q3-material'):
        expected_time = ('2025-12-14T16:00:00.000Z', '2026-12-14T16:00:00.000Z')
        expected_sources = {'material_purchase_items', 'material_purchase_orders', 'materials', 'material_categories'}
    temporal = data.get('temporal_context', {})
    report['data'][sample] = {'datasetComplete': data.get('dataset_complete') is True,
                            'sourceIdentities': sorted(observation.get('context_scope', {})),
                            'numbersInAnswer': bool(numbers) and all(value in answer.replace(',', '') for value in numbers),
                            'temporalContext': data.get('temporal_context'), 'catalogRevision': data.get('catalog_revision'),
                            'dataset': data.get('dataset'),
                            'formalDeliveryCommitted': run.get('status') == 'completed' and run.get('eventCounts', {}).get('terminal.delivery_committed', 0) > 0,
                            'timeMatchesRequestedLocalPeriod': (temporal.get('start'), temporal.get('end')) == expected_time,
                            'sourceScopeMatches': set(observation.get('context_scope', {})) == expected_sources}
    item = report['data'][sample]
    if sample.startswith('Q3-material'):
        # Compare exact category/amount pairs, including trailing monetary zeros.
        answer_rows = {label.strip(): Decimal(amount.replace(',', '')) for label, amount in
                       re.findall(r'^\|\s*([^|]+?)\s*\|\s*([\d,]+\.\d{2})\s*\|\s*$', answer, re.M)}
        exact_rows = {row['category']: Decimal(str(row['purchase_amount'])) for row in data['dataset']['rows']}
        item['numbersInAnswer'] = answer_rows == exact_rows and len(exact_rows) == data['dataset']['row_count']
        with sqlite3.connect(f"file:{root / 'private' / sample / 'runtime.sqlite'}?mode=ro&immutable=1", uri=True) as database:
            event = lambda kind: [json.loads(row[0]) for row in database.execute(
                'SELECT payload_json FROM run_events WHERE type=? ORDER BY seq', (kind,))]
            current = event('conversation.turn.resolved')[0]
            workspace = Path(event('run.started')[0]['workspaceRoot'])
            item['unknownToolEffects'] = database.execute(
                "SELECT count(*) FROM runtime_actions WHERE kind='tool_call' AND effect_state='unknown'").fetchone()[0]
            scope = current['temporalScope']
            item['formalRunPeriodMatches'] = (scope['startInclusive'], scope['endExclusive']) == expected_time and scope['timeZone'] == 'Asia/Shanghai'
        artifact = workspace / data['workspace_ref'].removeprefix('@workspace/')
        saved_bytes = artifact.read_bytes()
        saved = json.loads(saved_bytes)
        verification = saved['plan_verification']
        metric = next(check for check in verification['metric_checks'] if check['metric_id'] == 'material_purchase_amount')
        item['savedArtifactIntegrity'] = hashlib.sha256(saved_bytes).hexdigest() == data['sha256']
        item['completeExactDatasetMatches'] = saved['dataset']['rows'] == data['dataset']['rows'] and saved['result_facts']['complete'] is True
        item['sqlPeriodMatches'] = saved['params'] == ['2025-12-15', '2026-12-15'] and all(
            check['status'] == 'verified' and all(scan['status'] == 'matched' for scan in check['scan_observations'])
            for check in verification['time_checks'])
        item['confirmedMetricMatches'] = (metric['definition']['status'] == 'confirmed'
            and metric['definition']['expression'] == 'SUM(quantity * unit_price)'
            and metric['definition']['unit'] == '人民币元'
            and metric['definition']['description'] == '仅统计已收货订单'
            and "o.status = 'received'" in saved['sql'] and '仅统计已收货订单' in answer)
        item['categoryJoinAndGrainMatch'] = (len(verification['semantic_receipt']['relationship_checks']) == 3
            and all(check['status'] == 'verified' and check['cardinality'] == 'many_one'
                    for check in verification['semantic_receipt']['relationship_checks'])
            and all(check['status'] == 'row_preserving' for check in verification['aggregation_grain_checks'])
            and 'GROUP BY c.category_name' in saved['sql'])
        item['answerPeriodMatches'] = all(text in answer for text in ['2025-12-15', '2026-12-14', 'Asia/Shanghai'])
        item['totalAmount'] = str(sum(exact_rows.values()))
    item['accepted'] = all(item[key] is True for key in ['datasetComplete', 'numbersInAnswer',
        'formalDeliveryCommitted', 'timeMatchesRequestedLocalPeriod', 'sourceScopeMatches'])
    if sample.startswith('Q3-material'):
        item['accepted'] = item['accepted'] and item['unknownToolEffects'] == 0 and all(item[key] is True for key in [
            'formalRunPeriodMatches', 'savedArtifactIntegrity', 'completeExactDatasetMatches', 'sqlPeriodMatches',
            'confirmedMetricMatches', 'categoryJoinAndGrainMatch', 'answerPeriodMatches'])
skill = json.loads((root / 'skill-final-boundary-summary.json').read_text())
unknown_id = skill['unknownEffect']['runId']
with sqlite3.connect(f"file:{root / 'private/skill-final-boundary/runtime.sqlite'}?mode=ro", uri=True) as database:
    effects = [row[0] for row in database.execute("SELECT effect_state FROM runtime_actions WHERE run_id=? AND kind='tool_call'", (unknown_id,))]
    calls = [json.loads(row[0]).get('toolName') for row in database.execute(
        "SELECT payload_json FROM run_events WHERE run_id=? AND type='tool.planned' ORDER BY seq", (unknown_id,))]
    deliveries = database.execute("SELECT count(*) FROM run_events WHERE run_id=? AND type='terminal.delivery_committed'", (unknown_id,)).fetchone()[0]
counter = (root / 'private/skill-final-boundary/effect-counter.txt').read_text().splitlines()
answer = (root / 'private/skill-final-boundary' / f'{unknown_id}-answer.txt').read_text()
unknown_boundary = effects == ['unknown'] and calls == ['uncertain_once'] and counter == ['applied'] and deliveries == 0 and '效果未知' in answer
report['skill'] = {'accepted': skill.get('accepted') is True, 'revocation': skill.get('revocation', {}).get('accepted'),
                  'unknownEffectExecutions': skill.get('unknownEffect', {}).get('executions'),
                  'unknownEffectCalls': skill.get('unknownEffect', {}).get('toolCalls'),
                  'unknownEffects': effects, 'independentUnknownBoundary': unknown_boundary}
report['skill']['accepted'] = report['skill']['accepted'] and unknown_boundary
report['gate'] = ('REPRESENTATIVE_BUSINESS_VERIFICATION_PASSED' if all(item['accepted'] for item in report['pdf'].values())
    and all(item['accepted'] for item in report['routes']) and all(item['accepted'] for item in report['data'].values())
    and report['skill']['accepted'] else 'BUSINESS_VERIFICATION_INCOMPLETE')
(root / 'delivery-verification.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
print(json.dumps({'pdf': report['pdf'], 'routeAccepted': [item['accepted'] for item in report['routes']],
                  'dataAccepted': {key: item['accepted'] for key, item in report['data'].items()},
                  'skill': report['skill'], 'gate': report['gate']}, ensure_ascii=False))
