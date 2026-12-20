import assert from 'node:assert/strict';
import { copyFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
const root = resolve('verification/context-body-pi-20261218');
const before = new URL('./baseline-package/dist/', import.meta.url);
const after = new URL('./candidate-package/dist/', import.meta.url);
const load = (base, file) => import(new URL(file, base).href);
const { AppDatabase } = await load(before, 'index.js');
const { PlanRepository } = await load(before, 'planning/plan-repository.js');
const { buildTaskProfile } = await load(before, 'runtime/dynamic-prompt.js');
const { createDecisionCommit } = await load(before, 'runtime/decision-ledger.js');
const arms = await Promise.all([before, after].map(async base => ({
  build: (await load(base, 'runtime/execution-context-policy.js')).buildStepRuntimeContextSnapshot,
  typed: (await load(base, 'runtime/stage-context-assembly.js')).stageContextForSection,
})));
const samples = [
  ['pdf', 'verification/context-body-pi-20261218/private/pdf-baseline', 'executor-verification', true],
  ['material', 'verification/context-minimal-view-s1-s5-20261218/private/Q3-material-calendar-2-candidate', null, false],
];
const report = { boundary: 'Real persisted Plan/Step/source facts through both typed production assemblers; this is an offline projection check, separate from live model acceptance.', samples: [] };
await mkdir(join(root, 'private', 'projection'), { recursive: true });
const facts = input => {
  const value = structuredClone(input);
  // These exact paths are producer-owned explanatory text, not user content.
  delete value.toolSelectionPolicy;
  delete value.decisionAuthority;
  delete value.stageEvidencePrecedence;
  delete value.evidenceAcquisitionDiscipline;
  if (value.evidenceProductionPolicy) delete value.evidenceProductionPolicy.instruction;
  if (value.stepDependencyContexts) delete value.stepDependencyContexts.instruction;
  if (value.conversationReuseContext) delete value.conversationReuseContext.instruction;
  if (value.skillArtifactWorkflowDiscipline) delete value.skillArtifactWorkflowDiscipline.rules;
  return value;
};
for (const [label, directory, _owner, fileOutput] of samples) {
  const file = join(root, 'private', 'projection', label + '.sqlite');
  await copyFile(resolve(directory, 'runtime.sqlite'), file);
  const database = new AppDatabase(file);
  try {
    const summary = JSON.parse(await readFile(resolve(directory, 'summary.json'), 'utf8'));
    const plan = await new PlanRepository(database).getByRun(summary.runId);
    const row = await database.prepare("SELECT payload_json FROM run_events WHERE run_id=? AND type='run.started' ORDER BY seq LIMIT 1").get(summary.runId);
    const started = JSON.parse(row.payload_json);
    const step = plan.steps.filter(step => !step.retiredAt).at(-1);
    for (const acceptedChoice of [false, true]) {
      const decisionLedger = acceptedChoice ? [createDecisionCommit({ requestId: 'offline-choice', requestRevision: 1,
        mode: 'exact', satisfaction: 'required', selectedOptions: [{ id: 'false', label: 'Preserve zero, false and null', identityRefs: ['scope:current'] }] })] : [];
      const input = { step, plan, skills: [], workspaceRoot: started.workspaceRoot,
        sources: started.sources ?? [], visibleDirectories: started.visibleDirectories ?? [],
        requiresFileOutput: fileOutput, decisionLedger,
        ...(fileOutput ? { skillExecutionRoots: [{ id: 'offline-root', skillId: 'pdf', name: 'pdf', cwd: '@skill/pdf', readOnly: true, invocationMode: 'named-actions' }] } : {}),
        taskProfile: buildTaskProfile({ phase: 'execution', intent: 'execute', sourceNeed: 'source_grounded' }),
        operationProfile: { id: fileOutput ? 'artifact_production' : 'data_analysis' } };
      const snapshots = arms.map(arm => arm.build(input));
      const views = snapshots.map((snapshot, index) => arms[index].typed(snapshot.promptSections.sections[0]).assembly.view);
      assert.deepEqual(facts(views[1]), facts(views[0]), 'All non-guidance values remain byte-for-byte identical');
      assert.deepEqual(views[1].decisionLedger, decisionLedger);
      assert.equal('decisionAuthority' in views[1], acceptedChoice);
      assert.equal('stageEvidencePrecedence' in views[1], false);
      assert.ok(snapshots[1].content.length < snapshots[0].content.length);
      report.samples.push({ sample: label, acceptedChoice,
        beforeCharacters: snapshots[0].content.length, afterCharacters: snapshots[1].content.length,
        savedCharacters: snapshots[0].content.length - snapshots[1].content.length,
        reductionPercent: 100 * (snapshots[0].content.length - snapshots[1].content.length) / snapshots[0].content.length,
        exactFactsEqual: true, authoritativeChoicePreserved: true });
    }
  } finally { await database.close(); }
}
await writeFile(join(root, 'projection-comparison.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
