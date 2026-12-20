import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { summarizeContextArchive } from '../scripts/context-archive-summary.mjs';

const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
async function archive(t: any, mode = 'valid') {
  const root = await mkdtemp(join(tmpdir(), 'context-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rows = [
    { seq: 1, type: 'model.request.started', run_id: 'run', payload_json: JSON.stringify({ requestId: 'request',
      request: { phase: 'execution' }, contextComposition: { schema: 'agentloop.modelContextComposition/v1',
        componentCharacters: { runtimeContext: 0 }, componentReferences: { toolSchemas: 2 } }, privateBody: 'PRIVATE_BODY' }) },
    { seq: mode === 'gap' ? 3 : 2, type: 'model.request.completed', run_id: mode === 'identity' ? 'other-run' : 'run',
      payload_json: JSON.stringify({ requestId: 'request', request: { phase: 'execution' }, usage: { inputTokens: 10,
        outputTokens: 0, cacheReadInputTokens: 0 }, cacheUsageReporting: 'reported' }) },
  ];
  const bytes = JSON.stringify(rows);
  await writeFile(join(root, 'events.json'), bytes);
  const manifest = JSON.stringify({ schema: 'agentloop.runtimeArchive/v1', summary: { run: { id: 'run' }, lastEventSeq: 2 },
    tables: { privateState: 'PRIVATE_CANONICAL_BODY' }, segments: [{ key: 'events.json', sha256: sha(bytes), firstSeq: 1, lastSeq: 2 }] });
  await writeFile(join(root, 'manifest.json'), manifest);
  return { root, key: 'manifest.json', sha256: sha(manifest) };
}

test('verified archive reporting preserves zero and missing measurements without exporting private facts', async t => {
  const reference = await archive(t);
  const report = await summarizeContextArchive(reference);
  assert.equal(report.archive.eventCount, 2);
  const group = report.composition.groups[0];
  assert.equal(group.matchedCompletedRequests, 1);
  assert.deepEqual(group.components.runtimeContext, { observations: 1, first: 0, last: 0, max: 0 });
  assert.deepEqual(group.providerUsage.cacheReadInputTokens, { observations: 1, sum: 0 });
  assert.equal(group.wireCompositionAttempts, 0);
  assert.equal(group.inputMeasurementAttempts, 0);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/);
});

test('an invalid checksum, event gap or other Run cannot become historical measurement evidence', async t => {
  const reference = await archive(t);
  await assert.rejects(summarizeContextArchive({ ...reference, sha256: '0'.repeat(64) }), /checksum mismatch/);
  for (const mode of ['gap', 'identity']) await assert.rejects(summarizeContextArchive(await archive(t, mode)), /identity\/sequence mismatch/);
  await writeFile(join(reference.root, 'events.json'), '[]');
  await assert.rejects(summarizeContextArchive(reference), /checksum mismatch/);
});
