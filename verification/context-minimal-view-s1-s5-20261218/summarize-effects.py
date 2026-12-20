"""Derive bounded cost/context statistics from existing events; never call a model."""
from pathlib import Path
import json
import sqlite3
import hashlib
from collections import defaultdict

ROOT = Path(__file__).resolve().parent
SAMPLES = [sample['sample'] for sample in json.loads((ROOT / 'actual-composition.json').read_text())['samples']]
USAGE = ['inputTokens', 'outputTokens', 'inputTokensNoCache', 'cacheReadInputTokens']


def metric(values):
    return ({'observations': len(values), 'first': values[0], 'last': values[-1], 'min': min(values),
             'max': max(values), 'sum': sum(values), 'mean': sum(values) / len(values)} if values else {'observations': 0})


def stage(data):
    purpose = data.get('purpose')
    if purpose == 'conversation_turn_resolver':
        return 'Resolver'
    if purpose == 'recovery_planning':
        return 'Recovery'
    if purpose == 'failure_report':
        return 'Failure report'
    return {'execution': 'Execution', 'assessment': 'Assessment'}.get(data.get('phase'), 'Planning/other')


def aggregate(events):
    starts = [data for kind, data in events if kind == 'model.request.started']
    done = [data for kind, data in events if kind == 'model.request.completed']
    attempts = [attempt.get('contextPresentation', {}) for data in done
                for attempt in data.get('promptDiagnostics', {}).get('attempts', [])]
    wires = [attempt['wireComposition'] for attempt in attempts if attempt.get('wireComposition')]
    result = {'started': len(starts), 'completed': len(done),
              'failed': sum(kind == 'model.request.failed' for kind, _ in events),
              'usage': {key: metric([data['usage'][key] for data in done if isinstance(data.get('usage', {}).get(key), int)
                                    and (key != 'cacheReadInputTokens' or data.get('cacheUsageReporting') == 'reported')]) for key in USAGE},
              'modelDurationMs': metric([data['durationMs'] for data in done if isinstance(data.get('durationMs'), int)]),
              'sdkAttemptsWithWireComposition': len(wires),
              'sdkWireVerified': sum(attempt.get('wireVerified') is True for attempt in attempts),
              'localFieldMeasurements': sum(attempt.get('inputMeasurements', {}).get('coverage') == 'local_phase_assemblies_only' for attempt in attempts),
              'toolCount': metric([wire['toolCount'] for wire in wires if 'toolCount' in wire]),
              'wireCharacters': {key: metric([wire[key]['characters'] for wire in wires if key in wire])
                                 for key in ['messages', 'tools', 'instructions', 'input']}}
    result['wireBodyCharacters'] = metric([sum(wire.get(key, {}).get('characters', 0) for key in ['messages', 'tools', 'instructions', 'input']) for wire in wires])
    components = [data['contextComposition']['componentCharacters'] for data in starts if 'componentCharacters' in data.get('contextComposition', {})]
    result['canonicalComponentCharacters'] = {key: metric([item[key] for item in components if key in item])
        for key in sorted({key for item in components for key in item})}
    result['canonicalComponentSumCharacters'] = {key: sum(item.get(key, 0) for item in components)
        for key in result['canonicalComponentCharacters']}
    return result


output = {'boundary': 'Existing completed provider usage and SDK-encoded request metadata. Component characters are not provider tokens. No new model calls, installation or source changes.',
          'samples': {}, 'comparisons': {}, 'inputHashes': {}}
for sample in SAMPLES:
    path = ROOT / 'private' / sample / 'runtime.sqlite'
    with sqlite3.connect(f'file:{path}?mode=ro&immutable=1', uri=True) as database:
        rows = database.execute("SELECT type,payload_json FROM run_events WHERE type IN ('model.request.started','model.request.completed','model.request.failed') ORDER BY created_at,run_id,seq").fetchall()
    events = [(kind, json.loads(payload)) for kind, payload in rows]
    groups = defaultdict(list)
    for kind, data in events:
        groups[stage(data)].append((kind, data))
    output['samples'][sample] = {'all': aggregate(events), 'stages': {key: aggregate(value) for key, value in groups.items()}}


def comparison(label, before, after, unit):
    return {'metric': label, 'before': before, 'after': after, 'unit': unit,
            'delta': after - before, 'reductionPercent': (before - after) / before * 100 if before else None}


b = output['samples']['pdf-full-catalog']
a = output['samples']['pdf-scoped-final']
be, ae = b['stages']['Execution'], a['stages']['Execution']
output['comparisons']['pdfCatalogAblation'] = {
    'boundary': 'Same PDF sources, model configuration and map operations; full-catalog ablation vs scoped view. One extra command repair in full catalog and small Resolver schema differences. One sample each, no statistical significance or isolated S1-S5 attribution.',
    'metrics': [comparison('Model requests', b['all']['completed'], a['all']['completed'], 'requests'),
        *[comparison(key, b['all']['usage'][key]['sum'], a['all']['usage'][key]['sum'], 'provider tokens') for key in USAGE[:3]],
        comparison('Mean input per request', b['all']['usage']['inputTokens']['mean'], a['all']['usage']['inputTokens']['mean'], 'provider tokens'),
        comparison('Execution tool count, first', be['toolCount']['first'], ae['toolCount']['first'], 'tools'),
        comparison('Execution schema characters, first SDK body', be['wireCharacters']['tools']['first'], ae['wireCharacters']['tools']['first'], 'characters'),
        comparison('Execution input tokens, first', be['usage']['inputTokens']['first'], ae['usage']['inputTokens']['first'], 'provider tokens'),
        comparison('Execution input tokens, cumulative', be['usage']['inputTokens']['sum'], ae['usage']['inputTokens']['sum'], 'provider tokens'),
        comparison('Execution input tokens, peak', be['usage']['inputTokens']['max'], ae['usage']['inputTokens']['max'], 'provider tokens'),
        comparison('Execution Runtime characters, first', be['canonicalComponentCharacters']['runtimeContext']['first'], ae['canonicalComponentCharacters']['runtimeContext']['first'], 'characters'),
        comparison('Execution Runtime characters, peak', be['canonicalComponentCharacters']['runtimeContext']['max'], ae['canonicalComponentCharacters']['runtimeContext']['max'], 'characters'),
        comparison('Execution first SDK messages+tools characters', be['wireBodyCharacters']['first'], ae['wireBodyCharacters']['first'], 'characters'),
        comparison('Cumulative model request duration', b['all']['modelDurationMs']['sum'], a['all']['modelDurationMs']['sum'], 'ms')],
    'phaseInputTokens': {key: comparison(key, b['stages'][key]['usage']['inputTokens']['sum'], a['stages'][key]['usage']['inputTokens']['sum'], 'provider tokens') for key in b['stages']}}
historical = json.loads((ROOT.parent / 'context-minimal-view-s0-20261217/pdf-e77decdf.json').read_text())['composition']['groups']
output['comparisons']['historicalPdfReference'] = {'boundary': 'Historical model deepseek-v4.1-flash differs from current DeepSeek-V4-flash-GC; no same-config causal comparison. Old Resolver retries and stage behavior differ.',
    'inputTokensBefore': sum(group['providerUsage']['inputTokens'].get('sum', 0) for group in historical),
    'inputTokensAfter': a['all']['usage']['inputTokens']['sum'],
    'historicalGroups': [{'phase': group['phase'], 'purpose': group['purpose'], 'completed': group['completedEvents'],
                           'runtimeCharacters': group['components']['runtimeContext'], 'schemaCharacters': group['components']['toolSchemas']} for group in historical]}
output['coverage'] = {key: sum(value['all'][key] for value in output['samples'].values())
    for key in ['started', 'completed', 'failed', 'sdkAttemptsWithWireComposition', 'sdkWireVerified', 'localFieldMeasurements']}
for filename in ['actual-composition.json', 'delivery-verification.json', 'candidate-package.json', 'calendar-validation-manifest.json']:
    output['inputHashes'][filename] = hashlib.sha256((ROOT / filename).read_bytes()).hexdigest()
(ROOT / 'effect-statistics.json').write_text(json.dumps(output, ensure_ascii=False, indent=2) + '\n')
print(json.dumps({'coverage': output['coverage'], 'pdf': output['comparisons']['pdfCatalogAblation']['metrics'],
                 'phaseInputs': output['comparisons']['pdfCatalogAblation']['phaseInputTokens']}, ensure_ascii=False))
