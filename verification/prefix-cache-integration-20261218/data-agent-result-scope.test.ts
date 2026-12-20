import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanonicalRunState, understandTask } from '@zhujun/agentloop';
import { executionToolScope } from './workspace/packages/agentloop/src/runtime/execution-tool-scope.ts';
import { createGoalStepExecutionBinding, planningCapabilitiesFromTools } from './workspace/packages/agentloop/src/planning/step-execution-binding.ts';
import { createSemanticRetrievalMcpTools } from '/Users/zhujun/coding/data-agent/src/mcp/semantic-retrieval/index.ts';

test('production Data Agent retained-result operations survive current-work projection without adding database acquisition', async () => {
  const queryPlan = { properties: { context_id: { type: 'string' } } };
  const tools = await createSemanticRetrievalMcpTools({ scenarioForOwner: () => 'fixture',
    executionRequestSchemas: { sql: { properties: { query_plan: queryPlan, sql: { type: 'string' }, params: { type: 'array' }, refresh: { type: 'boolean' } } },
      compiled: { properties: { query_plan: queryPlan, query_spec: { type: 'object' }, refresh: { type: 'boolean' } } } },
    overview: async () => { throw Error('scope inspection must not acquire source data'); },
    discover: async () => { throw Error('scope inspection must not acquire source data'); },
    prepare: async () => { throw Error('scope inspection must not prepare queries'); },
    execute: async () => { throw Error('scope inspection must not execute queries'); },
  });
  const state = createCanonicalRunState({ runId: 'retained-transform', userInput: 'Export the complete saved result as XLSX.',
    understanding: understandTask({ objective: 'Export the complete saved result as XLSX.', resolvedTaskIntent: {
      schema: 'agentloop.conversationTaskIntent/v1', operation: 'transform_artifact', requiresExecution: true,
      deliverables: [{ targetId: 'output', purpose: 'Complete saved result', expectedArtifactCount: 1,
        surface: 'workspace_artifact', action: 'transform', kind: 'spreadsheet', format: 'xlsx' }],
    } }) });
  const step: any = { id: 'export', objective: state.intent.userInput, role: 'deliver', dependencies: [],
    skillIds: [], requiredCapabilities: [], targetIds: ['output'],
    inputResultRefs: [{ schema: 'agentloop.resultRef/v1', resultId: 'rr_saved' }], successCriteria: [] };
  step.executionBinding = createGoalStepExecutionBinding({ step, availableTools: tools,
    availableToolNames: new Set(tools.map(tool => tool.name)), availableCapabilities: planningCapabilitiesFromTools(tools),
    intentId: state.intent.id, intentRevision: state.intent.revision });
  const expected = tools.filter(tool => tool.capabilities?.some(capability => capability.id === 'semantic_retrieval.result')).map(tool => tool.name);
  assert.equal(expected.length, 3);
  assert.deepEqual(executionToolScope({ state, step, tools }).names, expected);
  const withoutExport = tools.filter(tool => !tool.name.endsWith('_export_result'));
  assert.ok(!executionToolScope({ state, step, tools: withoutExport }).names.some(name => name.endsWith('_export_result')));
  const renamed = tools.map((tool, index) => ({ ...tool, name: 'opaque_' + index }));
  assert.equal(executionToolScope({ state, step, tools: renamed }).names.length, 3);
});
