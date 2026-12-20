import assert from 'node:assert/strict';
import test from 'node:test';
import { projectExecutionContractBinding } from '../src/runtime/execution-contract-projection.ts';
import type { StepExecutionBinding, SuccessCriterion } from '../src/planning/contracts.ts';

function fixture() {
  const criteria: SuccessCriterion[] = [{ id: 'source', description: 'Use the requested source and preserve zero and NULL separately.',
    source: 'task', blocking: true, verification: 'model_judged' },
    { id: 'scope', description: 'Answer the requested scope without inventing an extra total.', source: 'task', blocking: false, verification: 'model_judged' }];
  const contract = { schema: 'agentloop.goalEvaluationContract/v1', intentId: 'intent', intentRevision: 0,
    userInputDigest: 'a'.repeat(64), targets: [], digest: 'b'.repeat(64),
    requirements: criteria.map((criterion, index) => ({ id: 'requirement-' + index, criterion, method: 'model', checks: [], capabilities: [] })) };
  const binding = { schema: 'agentloop.stepExecutionBinding/v1', evaluationContract: contract,
    requiredCapabilities: ['read'], resolvedToolNames: ['read_result'], evidenceProducers: [], sourceKinds: [],
    sideEffect: 'read', evidenceKinds: [], targetIds: ['answer'], inputResultRefs: [{ schema: 'agentloop.resultRef/v1', resultId: 'rr_fixture' }] } as unknown as StepExecutionBinding;
  return { binding, criteria };
}

test('inline keeps the exact evaluation contract and omits the duplicate tool list', () => {
  const { binding, criteria } = fixture();
  const view = projectExecutionContractBinding(binding, criteria) as any;
  assert.equal(view.evaluationContract, binding.evaluationContract);
  assert.equal("resolvedToolNames" in view, false);
  const legacy = { ...binding, evaluationContract: undefined };
  assert.equal((projectExecutionContractBinding(legacy, criteria, 'references') as any).evaluationContract, undefined);
});

test('same-request criterion references reconstruct every exact formal requirement without changing state', () => {
  const { binding, criteria } = fixture();
  const before = structuredClone(binding);
  const projected = projectExecutionContractBinding(binding, criteria, 'references') as any;
  const view = { currentPlanStep: { successCriteria: criteria, executionBinding: projected } };
  const contract = projected.evaluationContract;
  assert.equal(contract.criterionReferenceRoot, 'execution_context');
  assert.equal(contract.sourceSchema, binding.evaluationContract!.schema);
  assert.equal(contract.schema, 'agentloop.goalEvaluationContractPrompt/v1');
  for (const [index, requirement] of contract.requirements.entries()) {
    const exact = requirement.criterionRef.split('/').slice(1).reduce((value: any, key: string) => value[key], view);
    assert.deepEqual(exact, binding.evaluationContract!.requirements[index]!.criterion);
  }
  assert.equal(contract.intentRevision, 0);
  assert.equal(view.currentPlanStep.successCriteria[1]!.blocking, false);
  assert.equal(contract.digest, binding.evaluationContract!.digest);
  assert.deepEqual(projected.inputResultRefs, binding.inputResultRefs);
  assert.deepEqual(binding, before);
  assert.deepEqual(projectExecutionContractBinding(binding, criteria.map(c => ({ ...c, description: 'Changed version' })), 'references'), projectExecutionContractBinding(binding, criteria),
    'same id never proves identical content');
});

test('mixed current and unmatched criterion versions preserve unmatched exact content and scopes', () => {
  const { binding, criteria } = fixture();
  const projected = projectExecutionContractBinding(binding, [criteria[0]!, { ...criteria[1]!, blocking: true }], 'references') as any;
  assert.equal(projected.evaluationContract.requirements[0].criterion, undefined);
  assert.deepEqual(projected.evaluationContract.requirements[1].criterion, criteria[1]);
  assert.equal(projected.evaluationContract.requirements[1].criterionRef, undefined);
});
