import { REPORT_RESOLVER_PLANNING_GUIDANCE } from '../../../agents/report-agent/src/report-planning-context.ts';
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { GraphDecisionRuntime } from "../../../packages/agentloop/dist/planning/planner.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createCanonicalRunState, understandTask, inspectSkillPackage, assertModelPromptSections } from '@zhujun/agentloop';
import { planningCapabilitiesFromTools, planningCapabilitiesFromSkills } from '../../../packages/agentloop/dist/planning/step-execution-binding.js';
import { compilePlanDraft } from '../../../packages/agentloop/dist/planning/planner.js';
import reportModule from '../../../agents/report-agent/module.mjs';

test.skip('df70bc47: archived draft uses the retired ledger-directory Skill and must be replaced by an MCP-backed replay', async t => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/planning/df70bc47-drafts.json', import.meta.url), 'utf8'));
  const root = resolve(import.meta.dirname, '../../../agents/report-agent');
  const catalog = await Promise.all(['prepay-overdue-report', 'enterprise-info-query', 'hr-report', 'banned-supplier-report'].map(async name => {
    const inspected = await inspectSkillPackage(resolve(root, 'skills', name));
    return { id: `discovered:${name}`, name, description: inspected.description, instructions: inspected.instructions,
      version: 1, contentHash: inspected.packageHash, sourceDirectory: inspected.root, packageHash: inspected.packageHash,
      sourceKind: 'package', agentLoop: inspected.agentLoop };
  }));
  const selected = catalog.slice(0, 2);
  const tools = ['load_skill', 'computer_run_command', 'verify_artifact_acceptance'].map(name => ({ name, description: name }));
  const state = createCanonicalRunState({ runId: 'df70bc47-replay', userInput: fixture.userInput,
    understanding: understandTask({ objective: fixture.userInput, evidenceDemand: 'lookup_lite', resolvedTaskIntent: {
      schema: 'agentloop.conversationTaskIntent/v1', operation: 'create_artifact', requiresExecution: true,
      deliverables: [{ targetId: 'prepay-overdue-report-baosteel-oct', purpose: '宝钢股份10月份预付账款超期提示报告',
        expectedArtifactCount: 1, kind: 'document', format: 'docx', action: 'create', surface: 'workspace_artifact' }],
    } }),
  });
  const task: any = { runId: state.runId, canonicalState: { ...state, executionProtocol: { ...state.executionProtocol, planningDraft: 'v2' } },
    availableSkills: selected, availableToolNames: tools.map(tool => tool.name), availableTools: tools,
    availableCapabilities: [...planningCapabilitiesFromTools(tools), ...planningCapabilitiesFromSkills(selected as any)],
  };
  const python = process.env.REPORT_MODULE_PYTHON ?? resolve(import.meta.dirname, '../data/report-runtime-python/bin/python');
  const domain = await reportModule.prepare({
    state: { records: { find: async (table: string) => table === 'runs' ? [{ owner_user_id: 'replay-owner' }] : [] } },
    moduleConfig: { python },
    accessForActor: async () => ({ skillNames: ['*'] }),
  } as any);
  const requests: any[] = [], events: any[] = [];
  const original = fixture.draftsByEventSeq['44'];
  const proposal = await new GraphDecisionRuntime(createDefaultPlanner(), {
    limits: { contextWindowTokens: 128_000, maxOutputTokens: 8192 },
    complete: async (invocation: any) => {
      requests.push(invocation);
      assertModelPromptSections(invocation);
      assert.equal(invocation.systemPrompt.includes(REPORT_RESOLVER_PLANNING_GUIDANCE), false);
      if (requests.length === 1) {
        assert.match(invocation.runtimeContext.content, /prepay-overdue-report/u);
        assert.doesNotMatch(invocation.runtimeContext.content, /hr-report|banned-supplier-report/u);
        const receipts = invocation.tools[0].inputSchema.properties.leaves.items.properties.receipts.items.enum;
        assert.ok(!receipts.includes('format_matches_request'));
        return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'archived-first-draft', name: 'submit_outcome_plan', arguments: original }] };
      }
      assert.equal(invocation.tools[0].name, 'submit_plan_field_correction');
      const correction = JSON.parse(invocation.runtimeContext.promptSections.sections.find((section: any) => section.key === 'runtime.correction').content);
      assert.deepEqual(correction.candidate, original);
      assert.deepEqual(correction.diagnostics.map((row: any) => row.pointer).sort(),
        ['/leaves/0/requiredFacts', '/leaves/0/resultRequirements', '/leaves/1/receipts/3', '/roundScope']);
      return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'correct-fields', name: 'submit_plan_field_correction', arguments: {
        expectedRevision: 1, edits: [{ pointer: '/roundScope', value: null },
          { pointer: '/leaves/0/resultRequirements', value: [] }, { pointer: '/leaves/1/receipts/3', remove: true }],
      } }] };
    },
  } as any, { }).plan({ ...task, planningExtensionContexts: [domain.planningKnowledge!.forSkills!(selected as any)] }, undefined, async (event: any) => { events.push(event); });
  assert.equal(requests.length, 2);
  assert.equal(events.find(row => row.type === 'planning.started').data.availableSkillCount, 3);
  assert.equal(events.filter(row => row.type === 'planning.outcome_plan.admitted').length, 1);
  assert.equal(proposal.steps.length, 2);
  assert.deepEqual(proposal.steps[1].dependencies, ['outcome.1']);
  assert.equal(task.canonicalState.targets['prepay-overdue-report-baosteel-oct'].format, 'docx');
  assert.deepEqual(requests[0].systemPromptSections, requests[1].systemPromptSections);
  assert.ok(requests[1].runtimeContext.content.length < requests[0].runtimeContext.content.length);
  assert.equal(JSON.stringify(requests[1].runtimeContext).includes('report-agent.planningContext'), false);
  t.diagnostic(JSON.stringify({ kind: 'deterministic_archived_draft_replay', modelRequests: requests.length,
    firstRuntimeCharacters: requests[0].runtimeContext.content.length,
    correctionRuntimeCharacters: requests[1].runtimeContext.content.length,
    candidateSkillCount: selected.length }));
  // Older complete drafts remain readable. Unsupported mandatory evidence
  // stays rejected; no compiler fallback deletes a receipt or an obligation.
  assert.throws(() => compilePlanDraft(fixture.draftsByEventSeq['60'], task), /mandatory receipt/u);
  assert.equal(compilePlanDraft(fixture.draftsByEventSeq['77'], task).steps.length, 2);
});
