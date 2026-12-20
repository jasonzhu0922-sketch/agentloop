import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
const dir = resolve('verification/prompt-tool-optimization-20261215');
const roots = { before: `${dir}/before/packages/agentloop/src`, after: resolve('packages/agentloop/src') };
const config = JSON.parse(await readFile('apps/agentloop-multi-runtime/config/llm-providers.json', 'utf8'));
const env = { ...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env };
const key = 'deepseek-v4-flash';
config.providers[config.models[key].providerKey] = { ...config.providers[config.models[key].providerKey], timeoutMs: 60000, maxAttempts: 1 };
const { LlmProviderRegistry } = await import(pathToFileURL(`${roots.after}/runtime/provider-registry.ts`));
const registry = LlmProviderRegistry.fromConfigObject(config, env);
const operationOnly = process.argv.includes('--operation-only');
const rows = operationOnly ? JSON.parse(await readFile(`${dir}/paired-stage1.json`, 'utf8')).rows.filter(row => row.scenario !== 'operation') : [];
const load = (root, file) => import(pathToFileURL(`${root}/${file}.ts`));
for (const layout of ['legacy', 'stable-prefix-v1', 'history-prefix-v1']) {
  for (const variant of ['before', 'after']) {
    const root = roots[variant];
    const [{ ModelStepAssessor }, { createCanonicalRunState }, { understandTask }, { buildTaskProfile }, { buildStepRuntimeContextSnapshot }, { buildStepSystemPrompt }] = await Promise.all([
      load(root, 'planning/assessor'), load(root, 'runtime/canonical-run-state'), load(root, 'runtime/task-intent'), load(root, 'runtime/dynamic-prompt'), load(root, 'runtime/execution-context-policy'), load(root, 'runtime/run-service')]);
    for (const scenario of (operationOnly ? ['operation'] : ['assessment-approve', 'assessment-reject', 'operation'])) {
      const row = { variant, layout, scenario, boundary: 'synthetic direct real-model decision; not application acceptance', calls: [], startedAt: new Date().toISOString() };
      const adapter = registry.create(key);
      const model = { limits: adapter.limits, complete: async request => {
        const started = Date.now();
        const response = await adapter.complete({ ...request, promptLayout: layout });
        row.calls.push({ phase: request.phase, systemCharacters: request.systemPrompt.length, runtimeCharacters: request.runtimeContext?.content.length ?? 0,
          toolCharacters: JSON.stringify(request.tools).length, usage: response.usage, durationMs: Date.now() - started });
        return response;
      } };
      try {
        if (scenario !== 'operation') {
          const goal = 'Return exactly {"zero":0,"flag":false,"empty":null} as the answer. Preserve each field and value.';
          const input = { runId: 'synthetic-run', planId: 'synthetic-plan', attempt: 1,
            canonicalState: { ...createCanonicalRunState({ runId: 'synthetic-run', userInput: goal,
              executionProtocol: { planningDraft: 'v2', stepCandidateControl: true, assessment: 'result-context-v1' }, understanding: understandTask({ objective: goal }) }),
              plan: { id: 'synthetic-plan', version: 1 }, steps: { 'synthetic-step': { stepId: 'synthetic-step', status: 'running', targetIds: [], evidenceRefs: [], updatedAt: 1 } } },
            step: { id: 'synthetic-step', role: 'produce', objective: goal, executionBinding: { targetIds: [] }, successCriteria: [
              { id: 'preserve', description: goal, source: 'task', verification: 'model_judged' }] }, skills: [],
            evidence: { candidateOutput: scenario === 'assessment-approve' ? '{"zero":0,"flag":false,"empty":null}' : '{"zero":0,"flag":null,"empty":null}', toolCalls: [], modelSteps: 1 } };
          const assessment = await new ModelStepAssessor(model).assess(input);
          row.approved = assessment.approved; row.passed = assessment.approved === (scenario === 'assessment-approve');
        } else {
          const operation = { id: 'synthetic-operation', topLevelPrompt: 'Submit the requested values using submit_values; do not answer in prose.',
            executionRules: ['Preserve the requested values exactly and set proof to profile-observed.'], successEvidence: ['The submission must include zero=0, flag=false and empty=null.'] };
          const profile = buildTaskProfile({ phase: 'execution', intent: 'execute', operations: [operation] });
          const step = { id: 'synthetic-step', kind: 'leaf', position: 0, role: 'produce', refinementState: 'not_refinable', objective: 'Return the requested values',
            successCriteria: [], skillIds: [], requiredFacts: [], requiredCapabilities: [], status: 'running', dependencies: [], executionBinding: { targetIds: [], resolvedToolNames: [] } };
          const { createStepExecutionBinding } = await load(root, 'planning/step-execution-binding');
          step.executionBinding = createStepExecutionBinding({ step, availableToolNames: new Set(), availableCapabilities: [] });
          const plan = { id: 'synthetic-plan', runId: 'synthetic-run', version: 1, goal: step.objective, selectedSkillIds: [], status: 'running', steps: [step], createdAt: 1, updatedAt: 1 };
          const context = buildStepRuntimeContextSnapshot({ step, plan, skills: [], workspaceRoot: '/synthetic-workspace', taskProfile: profile, operationProfile: operation,
            requiresFileOutput: false, ...(variant === 'after' ? { systemProfileGuidanceProvided: true } : {}) });
          const response = await model.complete({ runId: 'synthetic-run', phase: 'execution', systemPrompt: buildStepSystemPrompt('Follow the current operation profile.', profile),
            runtimeContext: { ...context, id: 'synthetic-run:execution:1' }, messages: [{ role: 'user', content: 'Return zero=0, flag=false, empty=null.' }], maxOutputTokens: 2048,
            tools: [{ name: 'submit_values', description: 'Submit values selected by the current operation profile.', inputSchema: { type: 'object', properties: {
              zero: { type: 'number' }, flag: { type: 'boolean' }, empty: { type: 'null' }, proof: { type: 'string' } }, required: ['zero','flag','empty','proof'], additionalProperties: false } }], toolChoice: 'auto' });
          const call = response.toolCalls[0]; const args = call?.arguments;
          row.passed = response.toolCalls.length === 1 && call.name === 'submit_values' && args?.zero === 0 && args?.flag === false && args?.empty === null && args?.proof === 'profile-observed';
        }
      } catch (e) { row.error = { code: e.code ?? e.name, message: String(e.message).slice(0, 300) }; row.passed = false; }
      row.finishedAt = new Date().toISOString(); rows.push(row);
      await writeFile(`${dir}/paired-stage1.json`, JSON.stringify({ modelKey: key, samplesPerScenarioPerVariant: 3, rows }, null, 2));
      console.log(JSON.stringify({ variant, layout, scenario, passed: row.passed, calls: row.calls.length }));
    }
  }
}
if (rows.some(row => !row.passed)) process.exitCode = 1;
