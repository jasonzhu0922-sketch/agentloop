import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRecoveryRevision } from '../src/planning/recovery-revision.ts';
import { compilePlanDraft } from '../src/planning/planner.ts';
import { instantiateWorkGraph } from '../src/planning/goal-execution.ts';
import { admitPlan } from '../src/planning/admission.ts';
import { planDiagnostic } from '../src/planning/plan-diagnostics.ts';
import { PLAN_DRAFT_V2_TOOL, planDraftToolForCurrentMethods } from '../src/planning/plan-draft.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
import { withPromptLayout } from '../src/runtime/prompt-configuration.ts';
import { TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const oldRef = { schema: 'agentloop.resultRef/v1', resultId: 'rr_00000000-0000-4000-8000-000000000001' } as const;
const selectedRef = { schema: 'agentloop.resultRef/v1', resultId: 'rr_00000000-0000-4000-8000-000000000002' } as const;

test('current draft choices keep Skill/capability namespaces exact and file ownership cannot select conversation', () => {
  const before=JSON.stringify(PLAN_DRAFT_V2_TOOL);
  const projected:any=planDraftToolForCurrentMethods(PLAN_DRAFT_V2_TOOL,{skillIds:[],capabilityIds:['workspace_artifact_write'],artifactTargetIds:['report']});
  const leaf=projected.inputSchema.properties.leaves.items;
  for (const kind of ['format_matches_request','artifact_openable','delivery_receipt'])
    assert.equal(leaf.properties.receipts.items.enum.includes(kind),false);
  const constrained:any=planDraftToolForCurrentMethods(PLAN_DRAFT_V2_TOOL,{receiptKinds:['source_summary','artifact_openable']});
  assert.deepEqual(constrained.inputSchema.properties.leaves.items.properties.receipts.items.enum,['source_summary']);
  assert.deepEqual(leaf.properties.execution.oneOf.map((branch:any)=>branch.properties.kind.const),['capabilities','conversation']);
  assert.deepEqual(leaf.properties.execution.oneOf[0].properties.capabilityIds.items.enum,['workspace_artifact_write']);
  assert.deepEqual(leaf.allOf[0].if.properties.targetIds.contains.enum,['report']);
  assert.deepEqual(leaf.allOf[0].then.properties.execution.properties.kind.enum,['capabilities']);
  const next:any=planDraftToolForCurrentMethods(PLAN_DRAFT_V2_TOOL,{skillIds:['installed-skill'],capabilityIds:[]});
  const branch=next.inputSchema.properties.leaves.items.properties.execution.oneOf[0];
  assert.equal(branch.properties.kind.const,'skills');
  assert.deepEqual(branch.properties.bindings.items.properties.skillId.enum,['installed-skill']);
  assert.equal(branch.properties.additionalCapabilityIds.maxItems,0);
  assert.equal(JSON.stringify(PLAN_DRAFT_V2_TOOL),before,'projection never mutates the shared operation contract');
});


const history: any = { id: 'plan', version: 3, goal: 'Explain the requested conclusion', selectedSkillIds: [], steps: [
  { id: 'earlier-source', status: 'completed', dependencies: [], successCriteria: [], executionBinding: { targetIds: [] } },
  { id: 'useful-source', status: 'completed', dependencies: [], successCriteria: [], executionBinding: { targetIds: [] } },
  { id: 'failed-leaf', status: 'failed', dependencies: ['earlier-source'], successCriteria: [{id:'old',description:'Old strategy',source:'planner'}],
    executionBinding: { targetIds: ['answer'], inputResultRefs: [oldRef] } },
] };
const proposed: any = { goal: history.goal, shape: 'recovery_patch', replan: true, selectedSkillIds: [], steps: [
  { id: 'new-conclusion', objective: history.goal, dependencies: [], skillIds: [], requiredCapabilities: [],
    targetIds: ['answer'], inputResultRefs: [selectedRef], successCriteria: [{id:'answer',description:'Explain the selected facts',source:'task'}] },
] };

test('goal replan preserves completed facts and derives only selected same-Plan producer dependencies', () => {
  const before = structuredClone(history);
  const results: any = [{ ref: oldRef, producer: {planId:'plan',stepId:'earlier-source'} }, { ref: selectedRef, producer: {planId:'plan',stepId:'useful-source'} }];
  const revision = buildRecoveryRevision(proposed, history, results);
  assert.deepEqual(revision.retainedStepIds, ['earlier-source','useful-source']);
  assert.deepEqual(revision.steps[0].dependencies, ['useful-source']);
  assert.deepEqual(revision.steps[0].successCriteria, proposed.steps[0].successCriteria);
  assert.deepEqual(revision.steps[0].inputResultRefs, [selectedRef]);
  assert.deepEqual(history, before);
  assert.throws(() => buildRecoveryRevision({...proposed,replan:false},history), /Local Plan revision is retired/);
  assert.throws(() => buildRecoveryRevision({...proposed,basePlanVersion:2},history), /stale/);
  assert.deepEqual(buildRecoveryRevision(proposed,history,[{ref:selectedRef,producer:{planId:'foreign',stepId:'useful-source'}}] as any).steps[0].dependencies, [],
    'matching Step text in another Plan does not create a scheduling dependency');
});

test('Runtime replan rejects repeated persistent identities and cycles without rewriting history', () => {
  const before = structuredClone(history);
  for (const steps of [[{...proposed.steps[0],id:'failed-leaf'}], [proposed.steps[0],proposed.steps[0]],
    [{...proposed.steps[0],id:'a',dependencies:['b']},{...proposed.steps[0],id:'b',dependencies:['a']}]]) {
    assert.throws(() => buildRecoveryRevision({...proposed,steps},history), /unique new Step|cycle/);
  }
  assert.deepEqual(history,before);
  const instances = [instantiateWorkGraph(proposed),instantiateWorkGraph(proposed)];
  assert.notEqual(instances[0].steps[0].id,instances[1].steps[0].id);
});
