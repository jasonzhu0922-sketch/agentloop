"""Read captured typed sections and actual wire priority messages for human audit.
No parsed prompt feeds a projection, authority decision or lifecycle change.
"""
from pathlib import Path
import json
import hashlib

ROOT = Path(__file__).resolve().parent
CAPTURE = ROOT / 'private/Q3-category-control-2-candidate/injections'
OUT = ROOT / 'private/system-audit'
OUT.mkdir(exist_ok=True)
chars = lambda text: len(text.encode('utf-16-le')) // 2
sha = lambda text: hashlib.sha256(text.encode()).hexdigest()
logical = [json.loads(path.read_text()) for path in CAPTURE.glob('*-logical.json')]
logical.sort(key=lambda value: value['index'])
execution = [value for value in logical if value['phase'] == 'execution']
selected = {'resolver': next(value for value in logical if value['phase'] == 'planning'),
            'first-execution': execution[0],
            'peak-execution': max(execution, key=lambda value: chars(value.get('runtimeContent', '')))}
skill = next((value for value in execution if any('skill' in section.get('key', '') for section in value.get('runtimeSections', {}).get('sections', []))), None)
if skill:
    selected['after-skill'] = skill
report = {'boundary': 'Captured isolated candidate, later withdrawn after business regression. System producer files match validated baseline/current source; runtime.base includes experimental wording and runtime.state uses frozen kernel, not later shared-workspace optional-decision changes. This is not an installed-service inspection.', 'samples': {}}
for name, value in selected.items():
    index = value['index']
    wires = sorted(CAPTURE.glob(f'{index}-wire-*.json'))
    assert wires, index
    wire = json.loads(wires[0].read_text())
    messages = wire['messages'] + wire['input']
    # Decode only the known transport envelope for diagnostic comparison.
    # This does not infer business sources or feed any Runtime projection.
    encoded_runtime = []
    for message in messages:
        for line in message.get('content', '').splitlines():
            if not line.startswith('{"schema":"agentloop.runtimeContext/v1"'):
                continue
            payload = json.loads(line)
            if payload.get('schema') == 'agentloop.runtimeContext/v1' and isinstance(payload.get('content'), str):
                encoded_runtime.append((line, payload['content']))
    text = ['# 实际 system/developer 发送内容', '', report['boundary'], '',
            f"逻辑请求 {index}；阶段 {value['phase']}；以下正文来自实际 fetch JSON，不含请求头、凭据、URL 或普通历史。", '']
    message_stats = []
    for message in messages:
        content = message.get('content', '')
        assert isinstance(content, str), 'Non-text priority content needs separate faithful export'
        message_stats.append({'role': message['role'], 'position': message['position'], 'characters': chars(content), 'sha256': sha(content)})
        text += [f"## {message['role']}，位置 {message['position']}，{chars(content):,} 字符", '', '~~~~~~~~~~~~~~~~~~~~text', content, '~~~~~~~~~~~~~~~~~~~~', '']
    (OUT / f'{name}-wire.md').write_text('\n'.join(text))
    sections = [('system', section) for section in value.get('systemPromptSections', {}).get('sections', [])]
    sections += [('runtime', section) for section in value.get('runtimeSections', {}).get('sections', [])]
    section_stats = []
    source_text = ['# 注入分段原文', '', report['boundary'], '', '分段名称来自类型化 promptSections；每段保留原始字节内容。', '']
    for family, section in sections:
        content = section['content']
        row = {'family': family, 'key': section['key'], 'stability': section.get('stability'), 'characters': chars(content),
               'sha256': sha(content), 'exactSubstringInWire': any(content in message.get('content', '') for message in messages),
               'exactSubstringInDecodedRuntimeEnvelope': any(content in decoded for _, decoded in encoded_runtime)}
        section_stats.append(row)
        source_text += [f"## {section['key']} — {chars(content):,} 字符，{section.get('stability')}", '',
                        '~~~~~~~~~~~~~~~~~~~~text', content, '~~~~~~~~~~~~~~~~~~~~', '']
    (OUT / f'{name}-sections.md').write_text('\n'.join(source_text))
    report['samples'][name] = {'logicalRequestIndex': index, 'phase': value['phase'],
        'logicalSystemCharacters': chars(value.get('systemPrompt', '')), 'logicalRuntimeCharacters': chars(value.get('runtimeContent', '')),
        'wirePriorityCharacters': sum(row['characters'] for row in message_stats), 'messages': message_stats, 'sections': section_stats,
        'runtimeEnvelopeEncoding': [{'serializedCharacters': chars(line), 'contentCharacters': chars(decoded),
            'envelopeAndEscapingCharacters': chars(line) - chars(decoded)} for line, decoded in encoded_runtime],
        'wireExport': str((OUT / f'{name}-wire.md').relative_to(ROOT)), 'sectionExport': str((OUT / f'{name}-sections.md').relative_to(ROOT))}
first = execution[0]
contract = next(section['content'] for section in first['systemPromptSections']['sections'] if section['key'] == 'system.contract')
items = [line for line in contract.splitlines() if line and not line.startswith('<')]
item_text = ['# Execution System 契约逐项原文', '', '来源：first-execution 的类型化 system.contract，实际发送已核对。', '']
report['contractItems'] = []
for index, item in enumerate(items, 1):
    key = f'C{index:02}'
    report['contractItems'].append({'id': key, 'characters': chars(item), 'sha256': sha(item)})
    item_text += [f'## {key} — {chars(item):,} 字符', '', item, '']
(OUT / 'execution-contract-items.md').write_text('\n'.join(item_text))
base = next(section['content'] for section in first['systemPromptSections']['sections'] if section['key'] == 'system.base')
base_items = [line for line in base.splitlines() if line]
base_text = ['# Data Agent System 基础指令逐项原文', '']
report['baseItems'] = []
for index, item in enumerate(base_items, 1):
    key = f'B{index:02}'
    report['baseItems'].append({'id': key, 'characters': chars(item), 'sha256': sha(item)})
    base_text += [f'## {key} — {chars(item):,} 字符', '', item, '']
(OUT / 'application-base-items.md').write_text('\n'.join(base_text))
(ROOT / 'system-injection-audit.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
print(json.dumps({'samples': {key: {k: v[k] for k in ['logicalRequestIndex', 'logicalSystemCharacters', 'logicalRuntimeCharacters', 'wirePriorityCharacters']} for key, v in report['samples'].items()},
                  'contractItems': len(items), 'baseItems': len(base_items), 'firstSections': report['samples']['first-execution']['sections']}, ensure_ascii=False))
