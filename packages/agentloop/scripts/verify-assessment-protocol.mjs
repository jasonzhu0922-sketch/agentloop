/** Isolated saved-candidate assessment. Never executes SQL, tools, or writes a Run. */
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { ModelStepAssessor } from '../src/planning/assessor.ts';
import { assessmentRepairDetails, assessmentRepairPath } from '../src/planning/assessment-repair.ts';
import { assessmentArtifactFacts } from '../src/runtime/artifact-reference.ts';
import { LlmProviderRegistry } from '../src/runtime/provider-registry.ts';
import { fromJSONSchema } from 'zod';

const args = process.argv.slice(2), arg = name => args[args.indexOf(name) + 1];
if (!args.includes('--snapshot') || !args.includes('--output')) throw Error('Provide --snapshot saved-run.json --output counts-only.json');
const bytes = await fs.readFile(arg('--snapshot'));
const snapshot = JSON.parse(bytes);
const checkpoint = JSON.parse(snapshot.actions.find(action => JSON.parse(action.metadata_json ?? '{}').reason === 'assessment_incomplete').metadata_json).checkpoint;
const candidate = checkpoint.candidate;
const step = snapshot.events.find(event => event.type === 'plan.admitted').data.steps.find(step => step.id === checkpoint.stepId);
const input = { runId: snapshot.run.id, planId: checkpoint.planId, attempt: 1, step,
  canonicalState: JSON.parse(snapshot.canonical.state_json), skills: checkpoint.skillHashes.map(skill => ({ ...skill,
    name: skill.id.split(':').at(-1), version: 1, sourceKind: 'package', ownerUserId: snapshot.run.owner_user_id,
    description: 'Activated Skill from the saved Run', instructions: '' })),
  evidence: { candidateOutput: candidate.output, deliveryCandidate: candidate.deliveryCandidate, toolCalls: candidate.toolEvidence, modelSteps: candidate.modelSteps },
  modelEvidence: { candidateOutput: candidate.output, deliveryCandidate: candidate.deliveryCandidate, toolCalls: candidate.projectedToolEvidence, modelSteps: candidate.modelSteps },
  currentDecisionView: candidate.currentDecisionView, decisionWorkingSet: candidate.decisionWorkingSet,
  artifactFacts: assessmentArtifactFacts(snapshot.run.id, candidate.fullDecisionView, []),
};
const details = assessmentRepairDetails(checkpoint.repair);
const output = { scope: 'Saved candidate/evidence reconstruction, not an exact historical outbound prompt. No SQL execution or historical Run mutation.',
  runId: snapshot.run.id, snapshotSha256: createHash('sha256').update(bytes).digest('hex'),
  offline: { retainedRootKeys: Object.keys(checkpoint.repair.draft), repairScope: details?.repairScope, nextPatchPath: assessmentRepairPath(checkpoint.repair) ?? null,
    requiresRootResubmission: details?.repairScope === 'root' }, samples: [] };
await fs.writeFile(arg('--output'), JSON.stringify(output, null, 2), { mode: 0o600 });
if (!args.includes('--live')) { console.log(JSON.stringify(output)); process.exit(0); }
const config = JSON.parse(await fs.readFile(arg('--config'), 'utf8'));
const modelKey = arg('--model-key');
const repeat = Number(arg('--repeat') ?? 1);
if (!config.models?.[modelKey] || !Number.isInteger(repeat) || repeat < 1 || repeat > 3) throw Error('Invalid explicit model/repeat');
const baseline = args.includes('--baseline-module') ? (await import(pathToFileURL(resolve(arg('--baseline-module'))).href)).ModelStepAssessor : undefined;
for (let iteration = 1; iteration <= repeat; iteration++) for (const [variant, Assessor] of [...(baseline ? [['baseline', baseline]] : []), ['current', ModelStepAssessor]]) {
  // A new adapter isolates request diagnostics; both variants keep the same
  // model/thinking/provider options. No on-disk configuration is changed.
  const raw = structuredClone(config); raw.models[modelKey] = { ...raw.models[modelKey], maxAttempts: 1 };
  const provider = LlmProviderRegistry.fromConfigObject(raw, process.env).create(modelKey);
  const requestRunId = 'assessment-protocol-' + randomUUID();
  const sample = { variant, iteration, transport: args.includes('--stream') ? 'SSE' : 'JSON', modelRequests: 0, formalSubmissions: 0, structuralRejections: 0, validationRejections: 0, firstFormalSchemaValid: null };
  const started = performance.now();
  const generate = async (request, sink) => {
    if (sample.modelRequests >= 1) throw Error('FIRST_GENERATION_ONLY');
    sample.modelRequests++;
    const response = sink ? await provider.streamComplete({ ...request, runId: requestRunId }, sink)
      : await provider.complete({ ...request, runId: requestRunId });
    sample.durationMs = Math.round(performance.now() - started);
    sample.usage = response.usage;
    sample.reasoningCharacters = response.reasoningContent?.length ?? 0;
    sample.finishReason = response.finishReason;
    sample.toolNames = response.toolCalls.map(call => call.name);
    const formal = response.toolCalls.find(call => call.name === 'submit_assessment');
    if (formal) {
      sample.formalSubmissions++;
      sample.rootType = Array.isArray(formal.arguments) ? 'array' : formal.arguments === null ? 'null' : typeof formal.arguments;
      sample.rootKeys = formal.arguments && typeof formal.arguments === 'object' ? Object.keys(formal.arguments) : [];
      const schema = request.tools.find(tool => tool.name === 'submit_assessment').inputSchema;
      sample.firstFormalSchemaValid = fromJSONSchema(schema).safeParse(formal.arguments).success;
    }
    return response;
  };
  const model = { ...provider, limits: provider.limits, complete: request => generate(request),
    ...(args.includes('--stream') ? { streamComplete: (request, sink) => generate(request, sink) } : {}) };
  try {
    const result = await new Assessor(model).assess(input, undefined, async event => {
      if (event.type === 'assessment.validation.rejected') {
        sample.validationRejections++;
        if (event.data.validationDetails?.repairScope === 'root') sample.structuralRejections++;
        sample.validationError = event.data.validationError;
      }
    });
    sample.runtimeAccepted = true; sample.approved = result.approved;
  } catch (error) {
    sample.runtimeAccepted = false;
    sample.stoppedAfterFirstGeneration = error.message === 'FIRST_GENERATION_ONLY';
    if (!sample.stoppedAfterFirstGeneration) sample.error = error.code ?? error.name;
  }
  output.samples.push(sample);
  await fs.writeFile(arg('--output'), JSON.stringify(output, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(sample));
}
if (!(await fs.readFile(arg('--snapshot'))).equals(bytes)) throw Error('Saved snapshot changed during verification');
