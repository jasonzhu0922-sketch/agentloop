import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeContextComposition } from '../scripts/context-composition-summary.mjs';
const event = (type: string, requestId?: string, composition?: any, runId = 'run') => ({ type, runId, data: {
  requestId, purpose: 'resolver', request: { phase: 'planning', model: 'fixture', promptLayout: 'history-prefix-v1' },
  ...(composition ? { contextComposition: composition } : {}),
} });
const composition = { schema: 'agentloop.modelContextComposition/v1', componentCharacters: { systemPrompt: 0, toolSchemas: 12 },
  decisionContextDiagnostics: { residentHistoryReadCount: 3, exactNativeBodyOverlap: { characters: 0 } },
  skillInstructionDiagnostics: { characters: 0 }, privateBody: 'PRIVATE_BODY' };

test('composition reporting preserves zero, unknown metrics and diagnostic subcomponent boundaries', () => {
  const report = summarizeContextComposition([event('model.request.started', 'request', composition), event('model.request.completed', 'request')]);
  const group = report.groups[0];
  assert.deepEqual(group.components.systemPrompt, { observations: 1, first: 0, last: 0, max: 0 });
  assert.deepEqual(group.components.runtimeContext, { observations: 0 });
  assert.equal(group.matchedCompletedRequests, 1);
  assert.equal(group.residentHistoryReadCount.max, 3);
  assert.equal(group.exactNativeBodyOverlapCharacters.max, 0);
  assert.equal(JSON.stringify(report).includes('PRIVATE_BODY'), false);
  assert.equal('httpReceived' in group, false);
  assert.equal('committed' in group, false);
});

test('missing, duplicate and cross-scope request identities cannot manufacture receipt pairs', () => {
  const report = summarizeContextComposition([
    event('model.request.started', undefined), event('model.request.completed', undefined),
    event('model.request.started', 'duplicate'), event('model.request.started', 'duplicate'), event('model.request.completed', 'duplicate'),
    event('model.request.started', 'cross'), event('model.request.completed', 'cross', undefined, 'another-run'),
    event('model.request.started', 'failed'), event('model.request.failed', 'failed'),
  ]);
  assert.equal(report.groups[0].matchedCompletedRequests, 0);
  assert.equal(report.groups[0].matchedFailedRequests, 1);
  assert.equal(report.groups[0].startsWithoutUsableIdentity, 1);
  assert.equal(report.groups[0].ambiguousRequestIdentities, 1);
  assert.equal(report.groups[0].unmatchedRequestIdentities, 1);
  assert.equal(report.groups[1].unmatchedRequestIdentities, 1);
});

test('existing cache CLI output stays compatible and extra composition reporting is explicit', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = await mkdtemp(join(tmpdir(), 'composition-cli-')); t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'events.json');
  await writeFile(file, JSON.stringify([event('model.request.started', 'request', composition),
    { ...event('model.request.completed', 'request'), data: { ...event('model.request.completed', 'request').data,
      cacheUsageReporting: 'reported', usage: { inputTokens: 100, outputTokens: 5, cacheReadInputTokens: 0 } } }]));
  const script = fileURLToPath(new URL('../scripts/summarize-prefix-cache.mjs', import.meta.url));
  const run = (extra: string[] = []) => JSON.parse(execFileSync(process.execPath, [script, file, ...extra], { encoding: 'utf8' }));
  const existing = run(), extended = run(['--context-composition']);
  assert.equal('contextComposition' in existing, false);
  assert.deepEqual(extended.groups, existing.groups);
  assert.deepEqual(extended.limitations, existing.limitations);
  assert.equal(existing.groups[0].cacheReadRatio, 0);
  assert.equal(existing.groups[0].cacheReportingCoverage, 1);
  assert.equal(extended.contextComposition.groups[0].matchedCompletedRequests, 1);
});
