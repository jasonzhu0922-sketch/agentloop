import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const root = new URL('.', import.meta.url);
const workspace = new URL('private/audit-workspace/', root).pathname;
await mkdir(workspace, { recursive: true });
const compiled = new URL('./private/kernel-source/dist/', root);
const load = file => import(new URL(file, compiled).href);
const run = await load('runtime/run-service.js');
const { buildTaskProfile } = await load('runtime/dynamic-prompt.js');
const { renderPromptBlocks } = await load('runtime/prompt-sections.js');
const canonical = await load('runtime/canonical-run-state.js');
const { understandTask } = await load('runtime/task-intent.js');
const { admitPlan } = await load('planning/admission.js');
const { planningCapabilitiesFromTools } = await load('planning/step-execution-binding.js');
const { createComputerTools } = await load('tools/computer-tools.js');
const { ComputerExecutor } = await load('computer/computer-executor.js');
const { ModelPlanner } = await load('planning/planner.js');
const { ModelStepAssessor } = await load('planning/assessor.js');
const { ModelRecoveryPlanner } = await load('runtime/recovery-planning.js');
const { decideRunInput } = await load('runtime/run-input-decision.js');
const compaction = await load('runtime/context-assembler.js');
const clock = await load('runtime/runtime-clock.js');
const { OpenAICompatibleModel, ResponsesModel } = await load('runtime/models.js');
const { buildStepRuntimeContextSnapshot } = await load('runtime/execution-context-policy.js');
const { decisionContextToolDefinitions } = await load('runtime/decision-context-transport.js');
const { DECISION_WORKING_SET_INSTRUCTION, ACTION_DECISION_INSTRUCTION } = await load('runtime/decision-working-set.js');
const { stageContextForSection } = await load('runtime/stage-context-assembly.js');
const { boundedAuthoringContext, toolContentBudget } = await load('runtime/tool-content-budget.js');
const captures = [];
const limits = { contextWindowTokens: 128000, maxOutputTokens: 4096 };
const STOP = new Error('Offline audit capture completed before any model call');
const collect = (name, request, boundary = 'current production builder, synthetic domain-neutral inputs') => {
  captures.push({ name, boundary, request });
};
const capture = async (name, operation) => {
  let count = 0;
  const model = { limits, complete: async request => { collect(name, request); count++; throw STOP; } };
  try { await operation(model); } catch (error) { if (!count) throw error; }
  if (count !== 1) throw Error(`Expected one offline capture for ${name}; received ${count}`);
};

const goal = 'Explain the supplied record and preserve exact values, scope and uncertainty.';
const intent = { schema: 'agentloop.conversationTaskIntent/v1', operation: 'analysis', requiresExecution: true,
  deliverables: [{ targetId: 'answer', purpose: goal, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }] };
const state = canonical.createCanonicalRunState({ runId: 'offline-kernel-audit', userInput: goal,
  understanding: understandTask({ objective: goal, resolvedTaskIntent: intent }), now: 1 });
const registered = createComputerTools(new ComputerExecutor(workspace));
const tools = registered.filter(tool => ['computer_read_file', 'computer_write_file'].includes(tool.name));
const availableCapabilities = planningCapabilitiesFromTools(tools);
const task = { runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: tools.map(tool => tool.name),
  availableTools: tools, availableCapabilities, responseOnly: false };
const plan = admitPlan({ ...task, availableToolNames: new Set(task.availableToolNames), proposal: { goal,
  selectedSkillIds: [], steps: [{ id: 'answer', objective: goal, dependencies: [], skillIds: [], targetIds: ['answer'],
    requiredCapabilities: ['conversation_delivery'], successCriteria: [{ id: 'answer', description: goal, source: 'task', verification: 'model_judged' }] }] } });
const step = plan.steps[0];
const taskProfile = buildTaskProfile({ phase: 'execution', intent: 'execute', deliverySurface: 'conversation', sourceNeed: 'none' });
const runtime = buildStepRuntimeContextSnapshot({ step, plan, skills: [], workspaceRoot: workspace,
  requiresFileOutput: false, taskProfile, operationProfile: { id: 'direct_answer' }, systemProfileGuidanceProvided: true });
const common = { runId: state.runId, phase: 'execution', messages: [{ role: 'user', content: goal }],
  tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  runtimeContext: { ...runtime, id: 'offline-kernel-audit:context:1' } };
for (const [name, clarification, final] of [['execution-final', false, true], ['execution-intermediate', false, false], ['execution-clarification', true, false]]) {
  const prompt = run.__auditStepPrompt(run.DEFAULT_RUNNER_SYSTEM_PROMPT, taskProfile, clarification, final);
  collect(name, { ...common, systemPrompt: prompt.content, systemPromptSections: prompt.promptSections });
}
const resolver = renderPromptBlocks([{ key: 'resolver.rules', stability: 'stable', content: run.__auditResolverPrompt() }]);
collect('resolver', { ...common, phase: 'planning', systemPrompt: resolver.content, systemPromptSections: resolver.promptSections, runtimeContext: undefined });
await capture('planner', model => new ModelPlanner(model).plan(task));
const assessment = { runId: state.runId, planId: plan.id, attempt: 1, step, skills: [],
  canonicalState: canonical.startCanonicalStep(canonical.bindCanonicalPlan(state, plan, 2), step.id, 3),
  evidence: { candidateOutput: 'The supplied value is zero; the unresolved condition is disclosed.', toolCalls: [], modelSteps: 1 } };
await capture('assessment', model => new ModelStepAssessor(model).assess(assessment));
await capture('recovery', model => new ModelRecoveryPlanner(model).decide({ runId: state.runId, userInput: goal,
  canonicalState: state, plan, events: [], userResponses: [], availableTools: tools, availableSkills: [], availableCapabilities,
  action: { id: 'offline-recovery', kind: 'recovery_review', revision: 1, state: 'recovery_required', replayPolicy: 'safe', effectState: 'not_started', metadata: {} } }));
await capture('run-input', model => decideRunInput({ model, state, evidence: {}, message: {
  id: 'offline-input', runId: state.runId, seq: 1, text: 'Keep the existing work and answer with the available verified evidence.', createdAt: 1 } }));
collect('compaction', { ...common, phase: 'compaction', systemPrompt: compaction.__auditSummarySystem,
  runtimeContext: undefined, messages: [{ role: 'user', content: compaction.__auditSummaryInstructions(2048) }], tools: [] });
const selected = captures.find(value => value.name === 'execution-final').request;
const scope = clock.resolveTemporalScope({ expression: 'recent complete days', window: { kind: 'rolling', unit: 'day', count: 7, end: 'day_start' } },
  clock.createRuntimeClock(Date.parse('2026-12-18T02:00:00.000Z'), 'Asia/Shanghai'), ['recent complete days']);
collect('execution-time-resolved', clock.withRuntimeClock(selected, clock.createRuntimeClock(Date.parse('2026-12-18T02:00:00.000Z'), 'Asia/Shanghai'), scope));
collect('execution-clock-only', clock.withRuntimeClock(selected, clock.createRuntimeClock(Date.parse('2026-12-18T02:00:00.000Z'), 'Asia/Shanghai')));
const runtimeView = stageContextForSection(runtime.promptSections.sections[0]).assembly.view;
const budgetState = { shrinkCount: 0, consecutiveTruncations: 0 };
const auxiliary = [
  { name: 'decision-working-set-instruction', source: 'runtime/decision-working-set.ts:DECISION_WORKING_SET_INSTRUCTION', text: DECISION_WORKING_SET_INSTRUCTION },
  { name: 'action-decision-instruction', source: 'runtime/decision-working-set.ts:ACTION_DECISION_INSTRUCTION', text: ACTION_DECISION_INSTRUCTION },
  { name: 'decision-context-protocol', source: 'runtime/decision-context-transport.ts:decisionContextToolDefinitions', text: decisionContextToolDefinitions(common.tools).protocol ?? '' },
  { name: 'summary-request-user-instructions', source: 'runtime/context-assembler.ts:summaryInstructions', text: compaction.__auditSummaryInstructions(2048), role: 'user, not System' },
  { name: 'bounded-authoring', source: 'runtime/tool-content-budget.ts:boundedAuthoringContext',
    text: boundedAuthoringContext(new Map(tools.filter(tool => tool.boundedContent).map(tool => [tool.name, tool.boundedContent])), toolContentBudget(4096, budgetState), budgetState, []) ?? '' },
  { name: 'execution-runtime-view', source: 'runtime/execution-context-policy.ts:buildStepRuntimeContextSnapshot typed assembly',
    text: JSON.stringify(runtimeView, null, 2), role: 'Synthetic typed Runtime view; data and guidance, not all instruction text' },
];

await mkdir(new URL('exports/', root), { recursive: true });
const manifest = { boundary: 'Current-source offline builder audit. No application prompts, provider network calls, tool execution, installation or production changes. SDK requests below use mocked fetch responses.', stages: [], auxiliary: [] };
const hash = text => createHash('sha256').update(text).digest('hex');
for (const { name, request, boundary } of captures) {
  const system = request.systemPrompt;
  const sections = request.systemPromptSections?.sections ?? [{ key: 'system.unsegmented', content: system, stability: 'unknown' }];
  const text = [`# ${name} — 当前内核 System 原文`, '', `边界：${boundary}。无应用自定义指令；不是已部署实例或真实业务验收。`, '',
    `System 原文 ${system.length} 字符。`, '', '## 完整原文', '', '~~~~~~~~~~~~~~~~~~~~text', system, '~~~~~~~~~~~~~~~~~~~~', '', '## 逐项原文', ''];
  const items = [];
  let serial = 0;
  for (const section of sections) {
    for (const line of section.content.split('\n').filter(Boolean)) {
      const id = `${name.toUpperCase()}-${String(++serial).padStart(3, '0')}`;
      const kind = line.startsWith('<') ? 'tag' : line.startsWith('{') || line.startsWith('[') ? 'structured_contract_or_metadata' : 'rule_text';
      items.push({ id, section: section.key, stability: section.stability, kind, characters: line.length, sha256: hash(line), text: line });
      text.push(`### ${id} · ${section.key} · ${line.length} 字符`, '', line, '');
    }
  }
  const json = { name, boundary, systemPrompt: system, systemPromptSections: request.systemPromptSections,
    runtimeContext: request.runtimeContext, tools: request.tools, ordinaryHistoryOmitted: true, items };
  await writeFile(new URL(`exports/${name}.md`, root), text.join('\n'));
  await writeFile(new URL(`exports/${name}.json`, root), JSON.stringify(json, null, 2));
  manifest.stages.push({ name, systemCharacters: system.length, runtimeCharacters: request.runtimeContext?.content.length ?? 0,
    itemCount: items.length, sections: sections.map(section => ({ key: section.key, stability: section.stability, characters: section.content.length })), sha256: hash(system), wires: [] });
}
for (const item of auxiliary) {
  await writeFile(new URL(`exports/${item.name}.md`, root), `# ${item.name}\n\n来源：${item.source}。${item.role ?? 'Runtime 条件注入，随高优先级消息编码；不是每个请求必定存在。'}\n\n${item.text}\n`);
  manifest.auxiliary.push({ name: item.name, source: item.source, role: item.role, characters: item.text.length, sha256: hash(item.text) });
}
const originalFetch = globalThis.fetch;
try {
  for (const stage of manifest.stages) {
    const request = captures.find(value => value.name === stage.name).request;
    for (const [protocol, Model] of [['chat', OpenAICompatibleModel], ['responses', ResponsesModel]]) {
      let wire;
      globalThis.fetch = async (_url, init) => {
        wire = JSON.parse(String(init.body));
        return Response.json(protocol === 'responses' ? { status: 'completed', output_text: 'offline audit' }
          : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'offline audit' } }] });
      };
      const model = new Model({ baseUrl: 'https://offline-audit.invalid/v1', apiKey: 'offline-audit-not-a-credential', model: 'audit-model',
        contextWindowTokens: 128000, maxOutputTokens: 4096, maxAttempts: 1, promptLayout: 'history-prefix-v1' });
      await model.complete(request);
      const priority = (items = []) => items.flatMap((item, position) => ['system', 'developer'].includes(item.role) ? [{ ...item, position }] : []);
      const exported = { boundary: 'Actual SDK-encoded JSON at mocked fetch; no HTTP request leaves this process. Headers and ordinary history omitted.',
        protocol, ...(wire.instructions === undefined ? {} : { instructions: wire.instructions }),
        messages: priority(wire.messages), input: priority(wire.input) };
      await writeFile(new URL(`exports/${stage.name}-${protocol}-wire.json`, root), JSON.stringify(exported, null, 2));
      const asText = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(part => part.text ?? '').join('') : '';
      const printable = [`# ${stage.name} — ${protocol} 高优先级编码原文`, '', exported.boundary, ''];
      if (typeof exported.instructions === 'string') printable.push('## instructions', '', '~~~~~~~~~~~~~~~~~~~~text', exported.instructions, '~~~~~~~~~~~~~~~~~~~~', '');
      for (const [field, messages] of [['messages', exported.messages], ['input', exported.input]]) {
        for (const message of messages) printable.push(`## ${field}[${message.position}] role=${message.role}`, '', '~~~~~~~~~~~~~~~~~~~~text', asText(message.content), '~~~~~~~~~~~~~~~~~~~~', '');
      }
      await writeFile(new URL(`exports/${stage.name}-${protocol}-wire.md`, root), printable.join('\n'));
      stage.wires.push({ protocol, file: `exports/${stage.name}-${protocol}-wire.json`, sha256: hash(JSON.stringify(exported)) });
    }
  }
} finally { globalThis.fetch = originalFetch; }
await writeFile(new URL('inventory.json', root), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ stages: manifest.stages.map(({ name, systemCharacters, runtimeCharacters, itemCount, sections }) => ({ name, systemCharacters, runtimeCharacters, itemCount, sections })), auxiliary: manifest.auxiliary }));
