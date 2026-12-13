/** Read-only saved Run replay. Outputs counts/sizes only; canonical reasoning is never removed. */
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { reconstructRecoveryTranscript } from '../src/runtime/recovery-transcript.ts';
import { committedDecisionRecords } from '../src/runtime/committed-decision-records.ts';
import { deriveDecisionWorkingSet } from '../src/runtime/decision-working-set.ts';

const args = process.argv.slice(2);
const baselineAt = args.indexOf('--baseline-module');
const baseline = baselineAt < 0 ? undefined : (await import(pathToFileURL(resolve(args[baselineAt + 1])).href)).deriveDecisionWorkingSet;
const paths = [...args];
if (baselineAt >= 0) paths.splice(baselineAt, 2);
if (!paths.length) throw Error('Provide saved Run JSON paths; optional --baseline-module /path/to/decision-working-set.js');
const output = [];
for (const path of paths) {
  const bytes = await fs.readFile(path);
  const snapshot = JSON.parse(bytes);
  const stepId = snapshot.events.find(event => event.type === 'plan.step.started')?.data.stepId;
  if (!stepId) throw Error('Saved Run has no started Step');
  const transcript = reconstructRecoveryTranscript({ userInput: snapshot.run.input, stepId, events: snapshot.events });
  const records = committedDecisionRecords(transcript.workProductEvents ?? []);
  const input = { runId: snapshot.run.id, messages: transcript.messages, records,
    materializeObservations: true, evidenceBudgetCharacters: 64000, evidenceEntryCharacters: 16000, retainUnconsumedEffects: true };
  const original = JSON.stringify(input);
  const measurements = [];
  for (const mode of [...(baseline ? ['installed_baseline'] : []), 'retain', 'releasable']) {
    const result = mode === 'installed_baseline' ? baseline(input)
      : deriveDecisionWorkingSet({ ...input, releaseNativeExchanges: true, reasoningHistoryPolicy: mode });
    measurements.push({ mode, evidenceInventoryCount: result.view.evidenceInventory?.length ?? 0,
      materializedObservationCount: result.view.materializedObservationCount ?? 0,
      currentEvidenceCount: result.view.currentEvidence?.length ?? 0,
      releasedExchangeCount: result.view.absorbedExchangeCount, retainedExchangeCount: result.view.retainedExchangeCount,
      ...(result.transportDiagnostics ? { transport: result.transportDiagnostics } : {}) });
  }
  if (JSON.stringify(input) !== original || !(await fs.readFile(path)).equals(bytes)) throw Error('Read-only replay modified input');
  output.push({ runId: snapshot.run.id, snapshotSha256: createHash('sha256').update(bytes).digest('hex'),
    reasoningMessageCount: transcript.messages.filter(message => message.role === 'assistant' && message.reasoningContent !== undefined).length,
    measurements });
}
console.log(JSON.stringify({ limitation: 'Projection replay only, not provider continuation approval, business validation or latency measurement.', output }, null, 2));
