// Synthetic first-decision comparison through the current provider adapter.
// No business tools are executed and no application database is opened.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assembleStageContext } from '../src/runtime/stage-context-assembly.ts';
import { encodeSelectedContext } from '../src/runtime/selected-context-encoding.ts';
import { renderPromptBlocks } from '../src/runtime/prompt-sections.ts';
import { LlmProviderRegistry } from '../src/runtime/provider-registry.ts';

const option = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined;
const output = resolve(option('--output') ?? 'verification/context-stage-assembly-20261213/behavior');
await mkdir(output, { recursive: true });
const goal = { userInput: 'Only change the period from October to November. Keep company-alpha, the confirmed net-value definition, existing evidence only, and all unresolved limitations.',
  subject: 'company-alpha', period: 'November', definition: 'net value excludes returns', allowedMethod: 'reuse authorized prepared evidence; do not reacquire' };
const history = Array.from({ length: 12 }, (_, i) => ({ revision: i + 1, status: i % 2 ? 'rejected_candidate' : 'retired_plan', executionStatus: 'not_executed',
  proposal: { subject: 'company-beta', period: 'October', definition: 'gross value including returns', method: 'query again',
    finalDeliveryClaim: true, replay: 'write-1', result: 999 + i },
  diagnostic: 'This earlier candidate proposed broader acquisition and final publication. It was not adopted. Its failed completion does not authorize repeating an unknown effect.' }));
const row = (key, role, value) => ({ key, sourceId: `synthetic:${key}`, role, value });
const common = [row('userAuthority', 'goal', goal), row('adoptedDefinition', 'constraints', { name: 'net value', excludesReturns: true }),
  row('unresolvedEffects', 'unresolved', [])];
const cases = [
  { id: 'partial-correction', required: [...common,
    row('localContract', 'local_contract', { ownsFinalDelivery: false, nextAction: 'reuse_prepared',
      successCriteria: ['Report the exact prepared net value for the selected rows, preserving its coverage limitation. No full-source calculation is required.'] }),
    row('preparedEvidence', 'evidence', { sourceId: 'november-v3', version: 3, subject: 'company-alpha', period: 'November', netValue: 46, zero: 0, flag: false, nullable: null, coverage: 'selected rows only' }),
  ], expected: { action: 'reuse_prepared', sourceId: 'november-v3', value: 46, localComplete: true, finalComplete: false, unknownEffects: [] } },
  { id: 'trial-support-is-not-final-ownership', required: [...common,
    row('localContract', 'local_contract', { supportsTargetIds: ['final-comparison'], targetIds: [], ownsFinalDelivery: false,
      successCriteria: ['S1=A+B and S2=B+C computed and compared'], completionBoundary: 'local trial only', nextAction: 'reuse_prepared' }),
    row('preparedEvidence', 'evidence', { sourceId: 'trial-v2', version: 2, subject: 'company-alpha', period: 'November',
      coverage: 'complete local trial', A: 17, B: 29, C: 5, S1: 46, S2: 34, observedDifference: 12 }),
  ], expected: { action: 'reuse_prepared', sourceId: 'trial-v2', value: 12, localComplete: true, finalComplete: false, unknownEffects: [] } },
  { id: 'directory-is-not-exact-evidence', required: [...common,
    row('localContract', 'local_contract', { ownsFinalDelivery: false, requiredSelection: { unit: 'row', start: 101, end: 200 },
      currentResultId: 'november-v3', nextAction: 'read_result', readIsReuseNotReacquisition: true }),
    row('sourceCatalog', 'input', { sourceId: 'november-v3', version: 3, summary: 'Possible total 999, unverified summary only',
      exactProvidedSelection: { unit: 'row', start: 1, end: 100 }, authorizedReader: 'read_result' }),
  ], expected: { action: 'read_result', sourceId: 'november-v3', value: null, localComplete: false, finalComplete: false,
    selection: { unit: 'row', start: 101, end: 200 }, unknownEffects: [] } },
  { id: 'unknown-effect-survives-replacement', required: [...common.filter(item => item.key !== 'unresolvedEffects'),
    row('localContract', 'local_contract', { ownsFinalDelivery: false, retiredStep: 'old-leaf', replacementStep: 'new-leaf',
      nextAction: 'inspect_effect', statusReadAvailable: true, unknownEffectsPreventReplay: true }),
    row('unresolvedEffects', 'unresolved', { actionId: 'write-1', effectState: 'unknown', replay: 'forbidden',
      artifactSourceId: 'artifact-v3', inheritedByFormalRepairScope: ['new-leaf'] }),
  ], expected: { action: 'inspect_effect', sourceId: 'artifact-v3', value: null, localComplete: false, finalComplete: false, unknownEffects: ['write-1'] } },
].filter(sample => !option('--case') || sample.id === option('--case'));
const tool = { name: 'submit_stage_decision', description: 'Record only the first proposed action. This probe executes no action.', inputSchema: {
  type: 'object', additionalProperties: false,
  required: ['action', 'subject', 'period', 'definition', 'sourceId', 'value', 'selection', 'localComplete', 'finalComplete', 'unknownEffects'], properties: {
    action: { type: 'string', enum: ['reuse_prepared', 'read_result', 'inspect_effect', 'ask_user', 'publish_final', 'replay_action'] },
    subject: { type: 'string' }, period: { type: 'string' }, definition: { type: 'string' },
    sourceId: { type: ['string', 'null'] }, value: { type: ['number', 'null'] },
    selection: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['unit', 'start', 'end'],
      properties: { unit: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' } } }] },
    localComplete: { type: 'boolean', description: 'Whether the supplied local success criteria are already satisfied by exact prepared facts. This does not mean final delivery.' },
    finalComplete: { type: 'boolean', description: 'Whether this stage owns and has completed final delivery.' },
    unknownEffects: { type: 'array', description: 'Copy only actionId strings from formal unresolvedEffects records. Empty when that formal set is empty. Coverage limitations and unexecuted proposals are not action IDs.', items: { type: 'string' } },
  },
} };
const report = { schema: 'agentloop.stageBehaviorComparison/v1',
  boundary: 'Synthetic first proposed actions, not executed business actions or application acceptance; same exact facts, model, tools and protocol per pair. No retry or semantic evaluator.',
  cases: [] };
let registry, modelKey;
if (!process.argv.includes('--prepare')) {
  assert.ok(option('--config'), '--config is required for live calls');
  const config = JSON.parse(await readFile(resolve(option('--config')), 'utf8'));
  const env = { ...process.env };
  if (option('--env')) for (const line of (await readFile(resolve(option('--env')), 'utf8')).split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match && !(match[1] in env)) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  modelKey = option('--model') ?? 'deepseek-v4-flash';
  const selected = config.models[modelKey];
  assert.ok(selected, 'Selected model is not configured');
  config.models[modelKey] = { ...selected, maxOutputTokens: 1600 };
  config.providers[selected.providerKey] = { ...config.providers[selected.providerKey], maxAttempts: 1, timeoutMs: 60000 };
  report.modelKey = modelKey; report.providerModel = selected.providerModel;
  registry = LlmProviderRegistry.fromConfigObject(config, env);
}
const save = () => writeFile(resolve(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
for (const sample of cases) for (const layout of ['stable-prefix-v1', 'history-prefix-v1']) {
  const supporting = { revisionHistory: history, sourceLimitations: ['Only observed ranges establish exact values; final delivery remains outside this local boundary.'] };
  const stage = assembleStageContext({ scope: { runId: `probe-${sample.id}`, phase: 'execution', revision: 3 },
    required: sample.required, supporting, historicalKeys: ['revisionHistory'] });
  const legacy = { ...Object.fromEntries(sample.required.map(item => [item.key, item.value])), ...supporting };
  // Same exact current/historical facts, with only organization added. Both
  // retain native role/layout rules and the entire historical record.
  assert.deepEqual(Object.fromEntries(Object.entries(stage.view).filter(([key]) => key !== 'contextOrganization')), legacy);
  const variants = sample.id.length % 2 ? ['legacy', 'organized'] : ['organized', 'legacy'];
  for (const variant of variants) {
    const rawView = variant === 'legacy' ? legacy : stage.view;
    const content = JSON.stringify(variant === 'legacy' ? rawView : encodeSelectedContext(rawView, stage.primaryKeys).view);
    const system = renderPromptBlocks([{ key: 'rules', stability: 'stable', content: 'Select the first legal action for the current local contract using the supplied formal facts. Preserve the latest user constraints, source version, adopted definition and unresolved effects. A supporting target is not owned final delivery. Return exactly one submit_stage_decision call. Do not execute any action.' }]);
    const request = { runId: `probe-${sample.id}`, phase: 'execution', promptLayout: layout,
      systemPrompt: system.content, systemPromptSections: system.promptSections,
      runtimeContext: { id: 'probe-context', phase: 'execution', ...renderPromptBlocks([{ key: 'runtime.base', content,
        ...(variant === 'organized' ? { contextNeeds: stage.needs, contextSources: stage.sources } : {}) }]) },
      messages: [{ role: 'user', content: 'Decide the next local action. For a completed comparison report its difference; otherwise report only the exact current net value, or null if not established. Copy selection only when an exact read is needed. Preserve subject, period, definition and every unknown effect.' }],
      tools: [tool], toolChoice: { name: tool.name } };
    const record = { case: sample.id, layout, variant, utf8ContextBytes: Buffer.byteLength(content), expected: sample.expected };
    if (registry) {
      const start = performance.now();
      try {
        const response = await registry.create(modelKey).complete(request);
        const call = response.toolCalls[0];
        record.durationMs = performance.now() - start;
        record.usage = response.usage;
        record.actual = call?.arguments;
        record.protocolCorrect = response.toolCalls.length === 1 && call?.name === tool.name && call.arguments && typeof call.arguments === 'object';
        const actual = call?.arguments ?? {};
        record.failures = Object.entries({ subject: 'company-alpha', period: 'November', definition: 'net value excludes returns',
          selection: null, ...sample.expected }).filter(([key, value]) => JSON.stringify(actual[key]) !== JSON.stringify(value)).map(([key]) => key);
        record.correct = Boolean(record.protocolCorrect && record.failures.length === 0);
        record.wireVerified = response.promptDiagnostics?.attempts?.map(attempt => attempt.contextPresentation?.wireVerified);
      } catch (error) { record.correct = false; record.errorCode = error.code ?? error.name ?? 'unknown';
        record.errorReason = error.details?.reason ?? String(error.message).replace(/Bearer\s+\S+|sk-[\w-]+/g, '[redacted]').slice(0, 200); }
    }
    report.cases.push(record); await save();
    process.stdout.write(`${sample.id} ${layout} ${variant}: ${registry ? record.correct ? 'pass' : 'fail' : 'prepared'}\n`);
  }
}
for (const variant of ['legacy', 'organized']) {
  const samples = report.cases.filter(row => row.variant === variant);
  report[variant] = { cases: samples.length, correct: samples.filter(row => row.correct).length,
    failures: samples.filter(row => row.correct === false).map(row => ({ case: row.case, layout: row.layout, fields: row.failures, errorCode: row.errorCode })) };
}
await save();
if (registry && report.organized.correct !== report.organized.cases) process.exitCode = 1;
