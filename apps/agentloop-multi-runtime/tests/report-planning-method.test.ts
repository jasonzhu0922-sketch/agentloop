import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { GraphDecisionRuntime } from "../../../packages/agentloop/dist/planning/planner.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportPlanningTask } from './fixtures/report-planning-task.ts';
import { compilePlanDraft } from '../../../packages/agentloop/dist/planning/planner.js';
import { admitPlan } from '../../../packages/agentloop/dist/planning/admission.js';
import { OpenAICompatibleModel, ResponsesModel } from '../../../packages/agentloop/dist/runtime/models.js';
import { bindSkillInvocationRoots } from '../../../packages/agentloop/dist/runtime/skill-invocation-policy.js';
import { createCapabilityGrant } from '../../../packages/agentloop/dist/runtime/capability-grant.js';
import { skillOperationCapabilityId } from "../../../packages/agentloop/dist/planning/step-execution-binding.js";
import { ComputerExecutor } from '../../../packages/agentloop/dist/computer/computer-executor.js';
import { executorForContext } from '../../../packages/agentloop/dist/tools/computer-tools.js';

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`Report v2 first-choice contract reaches authorized Skill reads: ${Model.name}`, async t => {
  const task = await reportPlanningTask();
  assert.equal(task.availableSkills.length, 5);
  assert.ok(task.selectedSkillRoles?.some(item => item.skillId === 'discovered:banned-supplier-report'));
  const leaf = { key: 'report', objective: task.canonicalState.intent.userInput, targetIds: ['banned-supplier-report-5651-202610'] };
  assert.throws(() => compilePlanDraft({ schema: 'agentloop.planDraft/v2', leaves: [leaf] }, task), /execution/u);
  const args = { schema: 'agentloop.planDraft/v2', shape: 'single_leaf', leaves: [{ ...leaf, execution: { kind: 'skills',
    bindings: [{ skillId: 'discovered:banned-supplier-report', role: 'primary_builder', reason: 'Owns the requested settlement report and business facts.' }],
    additionalCapabilityIds: [skillOperationCapabilityId('discovered:banned-supplier-report', 'report', 'generate')] } }] };
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const tool = body.tools[0].function ?? body.tools[0];
    assert.ok(tool.parameters.properties.leaves.items.required.includes('execution'));
    const tail = (body.messages ?? body.input).at(-1);
    assert.ok(['system', 'developer'].includes(tail.role));
    assert.ok(!JSON.stringify(tail).includes('directDeliveryTargetIds'));
    for (const skill of task.availableSkills) assert.ok(JSON.stringify(tail).includes(skill.id));
    assert.ok(!Object.hasOwn(body, 'promptLayout'));
    return Response.json(Model === ResponsesModel
      ? { id: 'r', status: 'completed', output: [{ type: 'function_call', call_id: 'p', name: tool.name, arguments: JSON.stringify(args) }] }
      : { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [
        { id: 'p', type: 'function', function: { name: tool.name, arguments: JSON.stringify(args) } },
      ] } }] });
  });
  const model = new Model({ baseUrl: 'https://fixture.example.test/v1', apiKey: 'fixture', model: 'fixture',
    contextWindowTokens: 128000, maxOutputTokens: 8192, maxAttempts: 1, promptLayout: 'history-prefix-v1' });
  const proposal = await new GraphDecisionRuntime(createDefaultPlanner(), model, { maxPlanningTurns: 1 }).plan(task);
  assert.equal(fetch.mock.callCount(), 1);
  const plan = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal,
    availableSkills: task.availableSkills, availableToolNames: new Set(task.availableToolNames), availableTools: task.availableTools, availableCapabilities: task.availableCapabilities });
  assert.deepEqual(plan.steps[0]!.skillIds, ['discovered:banned-supplier-report']);
  for (const name of ['mcp_registered_report_data_call', 'mcp_registered_report_data_read', 'materialize_result_json']) {
    assert.ok(plan.steps[0]!.executionBinding?.resolvedToolNames.includes(name), name + ' must be admitted on the report leaf');
  }
  assert.ok(!plan.steps[0]!.executionBinding.requiredCapabilities.includes("authorized_tool_use"));
  assert.ok(!plan.steps[0]!.executionBinding.resolvedToolNames.includes("websearch"));
  const grounded = await reportPlanningTask('source-method-replay', 'source_grounded');
  const groundedPlan = admitPlan({ runId: grounded.runId, canonicalState: grounded.canonicalState,
    proposal: compilePlanDraft(args as any, grounded), availableSkills: grounded.availableSkills,
    availableToolNames: new Set(grounded.availableToolNames), availableTools: grounded.availableTools, availableCapabilities: grounded.availableCapabilities });
  assert.ok(groundedPlan.steps[0]!.evidenceContract?.requiredKinds.includes('source_summary'),
    'the chosen workflow and task derive provenance without model-declared receipts');
  const selected = task.availableSkills.filter(skill => plan.steps[0]!.skillIds.includes(skill.id));
  const roots = bindSkillInvocationRoots(selected);
  assert.deepEqual(roots.map(root => root.cwd), ['@skills/banned-supplier-report']);
  const workspace = await mkdtemp(join(tmpdir(), 'report-method-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const grant = createCapabilityGrant({ actorUserId: 'verification', runId: task.runId, depth: 0,
    allowedSkillIds: selected.map(skill => skill.id), allowedToolNames: task.availableToolNames, skillExecutionRoots: roots });
  const executor = executorForContext(new ComputerExecutor(workspace), { grant } as any);
  const entries = await executor.listDirectory('@skills/banned-supplier-report');
  assert.ok(entries.some(entry => entry.name === 'SKILL.md'));
  await assert.rejects(executor.listDirectory('@skills/enterprise-info-query'), /not authorized/u);
});

test("Report Skill needs query initiation, while account discovery and chunk reads are conditional", async () => {
  const task = await reportPlanningTask();
  const draft = {schema:"agentloop.planDraft/v2",shape:"single_leaf",leaves:[{key:"produce",
    objective:task.canonicalState.intent.userInput,targetIds:["banned-supplier-report-5651-202610"],
    execution:{kind:"skills",bindings:[{skillId:"discovered:banned-supplier-report",role:"primary_builder",reason:"Report builder"}]}}]};
  const proposal = compilePlanDraft(draft as any, task);
  const admit = (omit: string[]) => admitPlan({...task, proposal, availableToolNames: new Set(task.availableToolNames.filter(n=>!omit.includes(n)))});
  assert.throws(() => admit(["mcp_registered_report_data_call"]), /report_data.call/);
  const binding = admit(["mcp_registered_baowu_search_company_accounts", "mcp_registered_report_data_read"]).steps[0]!.executionBinding;
  assert.ok(binding.resolvedToolNames.includes("mcp_registered_report_data_call"));
  assert.ok(!binding.resolvedToolNames.includes("mcp_registered_report_data_read"));
  assert.ok(!binding.requiredCapabilities.includes("company_accounts.lookup"));
  assert.ok(admit([]).steps[0]!.executionBinding.resolvedToolNames.includes("mcp_registered_baowu_search_company_accounts"));
});
