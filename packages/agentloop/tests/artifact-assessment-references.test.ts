import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppDatabase } from '../src/storage/database.ts';
import { runtimePersistence } from '../src/storage/runtime-records.ts';
import { FileRuntimeArchiveStore } from '../src/storage/runtime-record-maintenance.ts';
import { ArtifactRegistrationService } from '../src/runtime/artifact-registration.ts';
import { assessmentArtifactFacts } from '../src/runtime/artifact-reference.ts';
import { createArtifactRegistrationTool } from '../src/tools/artifact-registration-tool.ts';
import { createComputerTools } from '../src/tools/computer-tools.ts';
import { ComputerExecutor } from '../src/computer/computer-executor.ts';
import { createCapabilityGrant } from '../src/runtime/capability-grant.ts';
import { WorkProductContext } from '../src/runtime/work-product-context.ts';
import { deriveCurrentDecisionView, projectCurrentDecisionView } from '../src/runtime/current-decision-view.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import { ModelStepAssessor, enforceAdmittedAssessment } from '../src/planning/assessor.ts';
import type { StepAssessmentInput } from '../src/planning/contracts.ts';
import { fromJSONSchema } from 'zod';
import { AppError } from '../src/shared/errors.ts';
import { RunService } from '../src/runtime/run-service.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { TEST_MODEL_LIMITS } from './runtime-test-helpers.ts';

const contextOf = (request: any) => JSON.parse(request.runtimeContext.content.split('<assessment_context source="server">\n')[1].split('\n</assessment_context>')[0]);
function submission(view: any, versions: any[], supported = true, evidenceRef = 'candidateOutput') {
  return { criteria: view.step.successCriteria.map((criterion: any) => ({ criterionId: criterion.id, satisfied: supported,
    rationale: supported ? 'The supplied candidate answers the user request.' : 'The candidate does not establish the requested result.',
    evidenceRefs: [evidenceRef], contractCheck: { status: 'valid', rationale: 'Requested by the user.' } })),
    skills: [], claimDependencies: [{ claimId: 'file-delivery', claim: 'The complete result file is registered.', material: true,
      status: supported ? 'supported' : 'unverified', evidenceRefs: [evidenceRef],
      scope: { description: 'This authorized Run and supplied source.', evidenceRefs: ['canonicalIntent'] }, versions }],
    feedback: supported ? '' : 'The requested business result is not verified.', failedBoundary: null, concernResolutions: [] };
}
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'artifact-assessment-')); const workspaceRoot = join(root, 'workspace'); await mkdir(workspaceRoot);
  const db = new AppDatabase(join(root, 'state.db')); await db.ready(); const state = runtimePersistence(db);
  const archive = new FileRuntimeArchiveStore(join(root, 'archive')); const registrations = new ArtifactRegistrationService(state, archive);
  const addRun = (id: string, owner = 'owner', parent: string | null = null) => state.records.insert('runs', {
    id, owner_user_id: owner, conversation_id: null, parent_run_id: parent, depth: parent ? 1 : 0,
    status: 'running', input: 'Summarize supplied records', created_at: 1,
  });
  await addRun('run');
  const grant = createCapabilityGrant({ actorUserId: 'owner', runId: 'run', depth: 0, workspaceRoot,
    allowedToolNames: ['computer_write_file', 'register_artifacts'], allowedSkillIds: [] });
  const products = new WorkProductContext('run', { workspaceId: 'workspace', goalId: 'goal', goal: 'Summarize supplied records', storeSnapshot: async () => { throw new Error('not needed'); } });
  const evidence: any[] = [];
  const capture = (toolName: string, result: unknown) => { const call = { toolCallId: `call-${evidence.length}`, toolName, result: JSON.stringify(result), isError: false, invocationStatus: 'completed', operationStatus: 'succeeded' };
    evidence.push(call); products.capture({ type: 'tool.completed', data: call }); return result; };
  const writer = createComputerTools(new ComputerExecutor(workspaceRoot)).find(tool => tool.name === 'computer_write_file')!;
  const write = async (path: string, content: string) => capture('computer_write_file', await writer.execute({ grant } as any, writer.parse({ path, content, mode: 'overwrite' })));
  const tool = createArtifactRegistrationTool(registrations, async () => ({ workspaceRoot }));
  const register = async (path: string) => capture('register_artifacts', await tool.execute({ grant } as any, tool.parse({ files: [{ path }] }))) as any;
  const input = async (): Promise<StepAssessmentInput> => {
    const canonical = createCanonicalRunState({ runId: 'run', userInput: 'Summarize supplied records', understanding: understandTask({ objective: 'Summarize supplied records' }) });
    const view = deriveCurrentDecisionView({ runId: 'run', workProducts: products.derive() });
    return { runId: 'run', planId: 'plan', attempt: 1, canonicalState: canonical,
      step: { id: 'answer', dependencies: [], requiredFacts: [], role: 'produce', objective: 'Answer', executionBinding: { schema: 'agentloop.stepExecutionBinding/v1', targetIds: [] },
        successCriteria: [{ id: 'answer', description: 'Answer using supplied records', source: 'task', verification: 'model_judged', blocking: true }] },
      skills: [], evidence: { candidateOutput: 'The result file is registered.', toolCalls: evidence },
      currentDecisionView: projectCurrentDecisionView(view), artifactFacts: assessmentArtifactFacts('run', view, await registrations.assessmentSnapshots('owner', 'run')),
    } as StepAssessmentInput;
  };
  t.after(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  return { root, workspaceRoot, db, state, archive, registrations, products, evidence, capture, write, register, input, addRun };
}
async function assess(input: StepAssessmentInput, versions: any[], supported = true, strict = true, evidenceRef = 'candidateOutput') {
  return new ModelStepAssessor({ limits: TEST_MODEL_LIMITS, async complete(request) {
    const args = submission(contextOf(request), versions, supported, evidenceRef);
    if (strict) fromJSONSchema(request.tools.find(tool => tool.name === 'submit_assessment')!.inputSchema as any).parse(args);
    return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'assessment', name: 'submit_assessment', arguments: args }] };
  } }).assess(input);
}

test('production schema accepts only Runtime handles; snapshot and observation identities remain distinct', async t => {
  const f = await fixture(t); await f.write('result.txt', 'complete result'); const receipt = await f.register('result.txt');
  const artifact = receipt.artifacts[0]; const input = await f.input();
  assert.ok(artifact.artifactRef.startsWith('ar_'));
  const live = input.artifactFacts!.liveVersions.find(version => version.path === artifact.path)!;
  assert.notEqual(live.versionId, artifact.registration.versionId);
  const check = await assess(input, [{ artifactRef: artifact.artifactRef }], true, true, artifact.artifactRef);
  assert.equal(check.approved, true); assert.equal(enforceAdmittedAssessment(input, check).approved, true);
  assert.deepEqual(check.claimDependencies![0]!.versions, [{ artifactRef: artifact.artifactRef, path: artifact.path,
    versionId: artifact.registration.versionId, identityKind: 'registered_snapshot' }]);
  const liveCheck = await assess(input, [{ artifactRef: live.artifactRef }]);
  assert.equal(liveCheck.claimDependencies![0]!.versions[0]!.identityKind, 'workspace_current');
  const fact = f.products.derive().observations.observations.find(observation => observation.source.toolName === 'register_artifacts')!;
  assert.equal(fact.artifactRef, artifact.artifactRef);
  const compatibility = await assess(input, [{ path: artifact.path, versionId: artifact.registration.versionId }], true, false);
  assert.equal(compatibility.claimDependencies![0]!.versions[0]!.artifactRef, artifact.artifactRef);
  const old = await assess(input, [{ path: artifact.path, versionId: live.versionId }], true, false);
  assert.deepEqual(old.claimDependencies![0]!.versions, [{ path: artifact.path, versionId: live.versionId }]);
});

test('validation uses all authoritative objects even when the prompt omits their paths', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 25; i++) await f.write(`file-${String(i).padStart(2, '0')}.txt`, `${i}`);
  const receipt = await f.register('file-24.txt'); const input = await f.input();
  assert.equal(input.artifactFacts!.liveVersions.length, 25);
  assert.equal(input.currentDecisionView!.workProducts.currentObjects.length, 12);
  assert.equal(input.currentDecisionView!.workProducts.currentObjects.some(object => object.path === 'file-24.txt'), false);
  const live = input.artifactFacts!.liveVersions.find(version => version.path === 'file-24.txt')!;
  assert.equal((await assess(input, [{ artifactRef: live.artifactRef }])).approved, true);
  assert.equal((await assess(input, [{ artifactRef: receipt.artifacts[0].artifactRef }])).approved, true);
  assert.equal((await assess(input, [{ path: live.path, versionId: live.versionId }], true, false)).approved, true);
});

test('saved snapshots survive overwrite and deletion; explicit live claims cannot borrow old snapshots', async t => {
  const f = await fixture(t); await f.write('result.txt', 'old'); const first = (await f.register('result.txt')).artifacts[0];
  const oldLive = (await f.input()).artifactFacts!.liveVersions[0]!;
  await f.write('result.txt', 'new'); const second = (await f.register('result.txt')).artifacts[0];
  assert.notEqual(second.artifactRef, first.artifactRef);
  assert.equal((await f.register('result.txt')).artifacts[0].artifactRef, second.artifactRef);
  const rewritten = await f.input(); assert.equal(rewritten.artifactFacts!.registeredSnapshots.length, 2);
  for (const artifact of [first, second]) assert.equal((await assess(rewritten, [{ artifactRef: artifact.artifactRef }])).approved, true);
  await assert.rejects(assess(rewritten, [{ artifactRef: oldLive.artifactRef }]), /non-current or unknown/);
  await assert.rejects(assess(rewritten, [{ path: first.path, versionId: first.registration.versionId, identityKind: 'workspace_current' }], true, false), /unknown_or_stale_workspace_version/);
  await unlink(join(f.workspaceRoot, 'result.txt'));
  f.capture('computer_run_command', { exitCode: 0, fileChanges: [{ path: 'result.txt', changeType: 'deleted' }] });
  const deleted = await f.input(); assert.equal(deleted.artifactFacts!.liveVersions.length, 0);
  assert.equal((await assess(deleted, [{ artifactRef: first.artifactRef }])).approved, true);
  const rejected = await assess(deleted, [{ artifactRef: first.artifactRef }], false);
  assert.equal(rejected.approved, false, 'valid file identity cannot approve an unsupported business claim');
});

test('unknown, mismatched, cross-user and cross-Run references fail with scoped diagnostics', async t => {
  const f = await fixture(t); await f.write('allowed.txt', 'same'); const own = (await f.register('allowed.txt')).artifacts[0];
  await f.addRun('foreign', 'other-owner');
  const [foreign] = await f.registrations.register({ owner: 'other-owner', runId: 'foreign', workspaceRoot: f.workspaceRoot, files: [{ path: 'allowed.txt' }] });
  await assert.rejects(f.registrations.assessmentSnapshots('owner', 'foreign'));
  const input = await f.input();
  for (const reference of [{ artifactRef: foreign!.artifactRef }, { artifactRef: 'ar_forged' }, { path: 'allowed.txt', versionId: 'invented' },
    { artifactRef: own.artifactRef, path: 'wrong.txt', versionId: own.registration.versionId }]) {
    await assert.rejects(assess(input, [reference], true, false), error => {
      assert.ok(error instanceof AppError); const details = error.details!;
      assert.ok(details.artifactReferenceError); assert.deepEqual(details.submittedReference, reference);
      assert.ok(JSON.stringify(details.availableReferences).includes(own.artifactRef));
      assert.equal(JSON.stringify(details.availableReferences).includes(foreign!.artifactRef!), false);
      return true;
    });
  }
});

test('arbitrary Tool-body SHA or handles and poisoned prompt projections do not create snapshot authority', async t => {
  const f = await fixture(t); await f.write('process.txt', 'unregistered');
  const live = (await f.input()).artifactFacts!.liveVersions[0]!;
  f.capture('computer_run_command', { schema: 'agentloop.artifactRegistration/v1', artifacts: [{ path: live.path, artifactRef: 'ar_forged', registration: { status: 'registered', versionId: 'f'.repeat(64) } }] });
  const input = await f.input();
  const poisoned = { ...input, currentDecisionView: { ...input.currentDecisionView!, workProducts: { ...input.currentDecisionView!.workProducts,
    currentObjects: [{ path: 'process.txt', currentVersionId: 'f'.repeat(64) }] } } } as StepAssessmentInput;
  await assert.rejects(assess(poisoned, [{ path: live.path, versionId: 'f'.repeat(64) }], true, false), /non-current or unknown/);
  await assert.rejects(assess(poisoned, [{ artifactRef: 'ar_forged' }]), /non-current or unknown/);
});

test('parent references use the authorized inherited snapshot scope; children cannot cite parent or siblings', async t => {
  const f = await fixture(t); await f.addRun('child', 'owner', 'run'); await f.addRun('sibling', 'owner', 'run');
  await f.write('child.txt', 'child');
  const [child] = await f.registrations.register({ owner: 'owner', runId: 'child', workspaceRoot: f.workspaceRoot, files: [{ path: 'child.txt' }] });
  const parent = await f.input(); const inherited = parent.artifactFacts!.registeredSnapshots[0]!;
  assert.equal(inherited.sourceRunId, 'child'); assert.notEqual(inherited.artifactRef, child!.artifactRef);
  assert.equal((await assess(parent, [{ artifactRef: inherited.artifactRef }])).approved, true);
  await assert.rejects(assess(parent, [{ artifactRef: child!.artifactRef! }]), /unknown_or_unauthorized/);
  await f.registrations.register({ owner: 'owner', runId: 'sibling', workspaceRoot: f.workspaceRoot, files: [{ path: 'child.txt' }] });
  const ambiguous = await f.input();
  assert.equal(ambiguous.artifactFacts!.registeredSnapshots.length, 2);
  for (const saved of ambiguous.artifactFacts!.registeredSnapshots) assert.equal((await assess(ambiguous, [{ artifactRef: saved.artifactRef }])).approved, true);
  await assert.rejects(assess(ambiguous, [{ path: child!.path, versionId: child!.registration.versionId }], true, false), /ambiguous_legacy_version/);
  const sibling = { ...parent, runId: 'sibling', artifactFacts: assessmentArtifactFacts('sibling', undefined, await f.registrations.assessmentSnapshots('owner', 'sibling')) } as StepAssessmentInput;
  await assert.rejects(assess(sibling, [{ artifactRef: inherited.artifactRef }]), /unknown_or_unauthorized/);
});

test('missing or corrupt stored bytes reject only the affected snapshot identity', async t => {
  const f = await fixture(t); await f.write('result.txt', 'data'); const artifact = (await f.register('result.txt')).artifacts[0];
  const descriptor = (await f.registrations.list('owner', 'run'))[0]!;
  await rm(join(f.root, 'archive', descriptor.storageRef));
  const input = await f.input(); assert.equal(input.artifactFacts!.registeredSnapshots[0]!.integrity, 'unavailable');
  await assert.rejects(assess(input, [{ artifactRef: artifact.artifactRef }]), /snapshot_unavailable/);
  assert.equal((await assess(input, [{ artifactRef: input.artifactFacts!.liveVersions[0]!.artifactRef }])).approved, true);
});

for (const invalidClaim of [false, true]) test(`conversation-only production assessment preserves registration (invalid claim=${invalidClaim})`, async t => {
  const f = await fixture(t); let execution = 0, assessments = 0, snapshotRef = '', retrying = false;
  const runs = new RunService({ database: f.db, workspaceRoot: f.workspaceRoot, artifactArchiveStore: f.archive, skills: new SkillService(f.db), assessmentMode: 'model',
    plannerFactory: () => ({ plan: async task => ({ goal: task.canonicalState.intent.userInput, selectedSkillIds: [], steps: [{ id: 'answer', objective: 'Answer from supplied counts', dependencies: [], skillIds: [],
      requiredCapabilities: ['conversation_delivery'], successCriteria: [{ id: 'answer', description: 'Answer using supplied counts', source: 'task', verification: 'model_judged' }] }] }) }),
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request) {
      if (request.phase === 'assessment') {
        assessments++; const view = contextOf(request); const snapshot = view.artifactReferenceContract.registeredSnapshots[0]; snapshotRef = snapshot.artifactRef;
        if (retrying) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'repair', name: 'repair_assessment', arguments: {
          path: '/claimDependencies/0/versions/0', replacementJson: JSON.stringify({ artifactRef: snapshotRef }),
        } }] };
        const args = submission(view, [{ artifactRef: invalidClaim ? 'ar_forged' : snapshotRef }], true, snapshotRef);
        fromJSONSchema(request.tools.find(tool => tool.name === 'submit_assessment')!.inputSchema as any).parse(args);
        const schema = (request.tools.find(tool => tool.name === 'submit_assessment')!.inputSchema as any).properties.claimDependencies.items.properties.versions.items;
        assert.deepEqual(schema.required, ['artifactRef']); assert.equal(schema.properties.versionId, undefined);
        return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'assessment', name: 'submit_assessment', arguments: args }] };
      }
      if (++execution === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'write', name: 'computer_write_file', arguments: { path: 'complete.csv', content: 'organization,count\nA,35\n' } }] };
      if (execution === 2) return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'register', name: 'register_artifacts', arguments: { files: [{ path: 'complete.csv' }] } }] };
      return { content: 'Organization A has 35 employees. The complete detail file is registered.', finishReason: 'stop', toolCalls: [] };
    } }), maxSteps: 5,
  });
  let run;
  try { run = await runs.execute('owner', 'Give the organization counts'); } catch (error) {
    assert.equal(invalidClaim, true); assert.ok(error instanceof AppError); assert.equal(error.code, 'ASSESSMENT_ERROR');
    run = await runs.get('owner', error.details!.runId as string);
  }
  assert.equal(run.status, invalidClaim ? 'running' : 'completed');
  if (invalidClaim) { assert.equal(run.assessment?.label, '评估未完成'); assert.match(run.assessment!.candidateOutput, /35/); } assert.equal(assessments, invalidClaim ? 2 : 1);
  const events = await runs.events('owner', run.id);
  assert.equal(events.filter(event => event.type === 'tool.completed' && event.data.toolName === 'register_artifacts').length, 1);
  assert.equal(events.some(event => ['bind_delivery_target', 'verify_artifact_acceptance'].includes(String(event.data.toolName))), false);
  const state = JSON.parse((await f.state.records.find('canonical_run_states', { run_id: run.id }))[0]!.state_json);
  assert.ok(Object.values(state.targets).every((target: any) => target.surface === 'conversation'));
  if (!invalidClaim) {
    const plan = (await f.state.records.find('plans', { run_id: run.id }))[0]!;
    const saved = (await f.state.records.find('skill_compliance_assessments', { plan_id: plan.id }))[0]!;
    const claims = JSON.parse(saved.claim_dependencies_json);
    assert.equal(claims[0].versions[0].artifactRef, snapshotRef);
    assert.equal(claims[0].versions[0].identityKind, 'registered_snapshot');
  }
  const files = await runs.processArtifacts('owner', run.id); assert.equal(files[0]!.artifactRef, snapshotRef);
  assert.equal((await runs.readProcessArtifact('owner', run.id, files[0]!.id)).content.toString(), 'organization,count\nA,35\n');
  if (invalidClaim) {
    await writeFile(join(f.workspaceRoot, 'complete.csv'), 'changed after registration');
    retrying = true;
    const retried = await runs.retryAssessment('owner', run.id);
    assert.equal(retried.status, 'completed'); assert.equal(execution, 3); assert.equal(assessments, 3);
    assert.equal((await runs.processArtifacts('owner', run.id))[0]!.artifactRef, snapshotRef);
    assert.equal((await runs.readProcessArtifact('owner', run.id, files[0]!.id)).content.toString(), 'organization,count\nA,35\n');
  }
});
