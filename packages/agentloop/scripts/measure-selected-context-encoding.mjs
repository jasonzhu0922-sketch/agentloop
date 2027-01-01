// Offline verification only: parse saved request blocks to replay the same
// selected values. Product assembly never discovers sources by parsing Prompt.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { encodeSelectedContext } from '../src/runtime/context-compression/index.ts';
import { encodeOpenAICompatiblePrompt } from '../src/runtime/prompt-protocol.ts';
import { promptContentDigest } from '../src/runtime/prompt-sections.ts';
import { USER_AUTHORITY_INSTRUCTION, projectUserAuthorityForPrompt } from '../src/runtime/user-authority.ts';
import { projectAssessmentContext } from '../src/planning/assessment-context-projection.ts';
import { USER_AUTHORITY_COPIES } from '../src/runtime/context-compression/index.ts';
const option = name => process.argv[process.argv.indexOf(name) + 1];
if (!process.argv.includes('--input') || !process.argv.includes('--output')) throw Error('--input JSONL and --output JSON required');
const records = (await readFile(resolve(option('--input')), 'utf8')).trim().split('\n').map(JSON.parse);
const hash = value => createHash('sha256').update(value).digest('hex');
const stages = [
  { name: 'resolver', tag: 'conversation_turn_context', primary: ['humanLoopAnswers'] },
  { name: 'planner', tag: 'planning_context', primary: ['userAuthority'] },
  { name: 'execution', tag: 'execution_context', primary: ['userAuthority', 'currentPlanStep'] },
  { name: 'assessment', tag: 'assessment_context', primary: [] },
];
function restore(view) {
  const visit = (value, trail = new Set()) => {
    if (value?.schema === 'agentloop.assessmentEvidenceReference/v1' && value.ref?.startsWith('#/')) {
      if (trail.has(value.ref)) throw Error('cyclic encoding');
      const target = value.ref.slice(2).split('/').reduce((node, key) => node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], view);
      if (target === undefined) throw Error('unresolved encoding');
      return visit(target, new Set([...trail, value.ref]));
    }
    if (Array.isArray(value)) return value.map(child => visit(child, trail));
    if (value && typeof value === 'object') {
      const result = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'contextEncoding').map(([key, child]) => [key, visit(child, trail)]));
      if (result.resultEncoding?.format === 'json') {
        for (const [name, encoding] of Object.entries(result.resultEncoding.streams ?? {})) result.result[name] = encoding.prefix + JSON.stringify(result.result[name]) + encoding.suffix;
        result.result = JSON.stringify(result.result); delete result.resultEncoding;
      }
      return result;
    }
    return value;
  };
  return visit(view);
}
const samples = [];
for (const [index, record] of records.entries()) {
  const invocation = record.invocation, context = invocation?.runtimeContext;
  if (!context) continue;
  for (const stage of stages) {
    const open = `<${stage.tag} source="server">\n`, start = context.content.indexOf(open);
    if (start < 0) continue;
    const begin = start + open.length, end = context.content.indexOf(`\n</${stage.tag}>`, begin);
    assert.ok(end >= begin);
    const raw = context.content.slice(begin, end), input = JSON.parse(raw);
    // Earlier evidence with another encoding root is not a valid raw baseline.
    if (input.contextEncoding) { samples.push({ index, stage: stage.name, coverage: 'already_encoded;not_compared' }); continue; }
    const originalValue = restore(input);
    delete originalValue.evidenceEncoding;
    const fixedRuleDuplicated = originalValue.userAuthority?.instruction === USER_AUTHORITY_INSTRUCTION
      && invocation.systemPrompt.includes(USER_AUTHORITY_INSTRUCTION);
    const selected = fixedRuleDuplicated ? { ...originalValue,
      userAuthority: projectUserAuthorityForPrompt(originalValue.userAuthority, USER_AUTHORITY_INSTRUCTION) } : originalValue;
    const projected = stage.name === 'assessment' ? projectAssessmentContext(selected) : encodeSelectedContext(selected, stage.primary, USER_AUTHORITY_COPIES);
    const encoded = stage.name === 'assessment' ? { ...projected, applied: true } : projected;
    assert.deepEqual(restore(encoded.view), selected, 'same selected values must survive encoding exactly');
    const text = JSON.stringify(encoded.view), content = context.content.slice(0, begin) + text + context.content.slice(end);
    const sections = context.promptSections?.sections.map(section => ({ ...section, content: section.content.replace(raw, text) }));
    const next = { ...invocation, runtimeContext: { ...context, content,
      ...(sections ? { promptSections: { ...context.promptSections, legacyContentSha256: promptContentDigest(content), sections } } : {}) } };
    const wire = value => JSON.stringify({ messages: encodeOpenAICompatiblePrompt(value, 'system', value.promptLayout ?? 'legacy').messages, tools: value.tools });
    const before = wire(invocation), after = wire(next);
    samples.push({ index, stage: stage.name, coverage: 'same_selected_input;offline_chat_encoding', applied: encoded.applied || fixedRuleDuplicated,
      fixedRuleDuplicated, authorityFactsPreserved: true,
      beforeBytes: Buffer.byteLength(before), afterBytes: Buffer.byteLength(after), savedBytes: Buffer.byteLength(before) - Buffer.byteLength(after),
      beforeSha256: hash(before), afterSha256: hash(after), exactRestoration: true });
  }
}
const compared = samples.filter(sample => sample.exactRestoration);
const report = { schema: 'agentloop.selectedContextEncodingReplay/v1', samples,
  totals: { compared: compared.length, beforeBytes: compared.reduce((n, row) => n + row.beforeBytes, 0),
    afterBytes: compared.reduce((n, row) => n + row.afterBytes, 0), savedBytes: compared.reduce((n, row) => n + row.savedBytes, 0) },
  limitations: ['Identical selected inputs replayed through current Chat encoding; not a new provider call or token estimate.',
    'No pruning, semantic summarization, cross-request cache or fewer model turns measured.', 'Reports contain counts and hashes, not source bodies or credentials.'] };
await mkdir(dirname(resolve(option('--output'))), { recursive: true });
await writeFile(resolve(option('--output')), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.totals));
