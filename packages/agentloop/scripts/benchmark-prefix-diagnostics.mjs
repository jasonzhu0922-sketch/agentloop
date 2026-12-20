// Offline CPU/record-size measurement, never provider cache or business proof.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { createHash } from 'node:crypto';
const destination = resolve(process.argv[2] ?? 'verification/prefix-cache-reuse-20261217/diagnostic-overhead.json');
const source = await readFile(new URL('../src/runtime/prompt-cache-diagnostics.ts', import.meta.url), 'utf8');
// Reconstruct only the pre-C0 diagnostic observer; no request behavior differs.
let before = source;
before = before.slice(0, before.indexOf('const TOOL_LIMIT')) + before.slice(before.indexOf('function fingerprint'));
before = before.slice(0, before.indexOf('    const typedParts:')) + before.slice(before.indexOf('    const parts ='));
before = before.replace('      ...typedParts,\n', '').replace('    const started = performance.now();\n', '')
  .replace(/    const tools = toolCatalogFingerprint[^\n]+\n    const toolCatalog = compareToolCatalog[^\n]+\n/, '')
  .replace('history: historyPrint, tools', 'history: historyPrint')
  .replace(/      removedComponents:[^\n]+\n/, '').replace('      toolCatalog,\n', '')
  .replace(/      typedSectionCoverage:[\s\S]+?        : "unknown",\n/, '')
  .replace('      diagnosticDurationMs: performance.now() - started,\n', '');
assert.ok(!before.includes('toolCatalogFingerprint'));
const load = async value => (await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(value)).toString('base64'))).PromptCacheDiagnostics;
const Before = await load(before), After = await load(source);
const sha = value => createHash('sha256').update(value).digest('hex');
const tools = Array.from({ length: 37 }, (_, index) => ({ type: 'function', function: { name: `tool_${index}`,
  description: 'Bounded representative operation description. '.repeat(20), parameters: { type: 'object', properties: { value: { type: 'string' } } } } }));
const wire = { messages: [{ role: 'system', content: 'Fixed rules. '.repeat(500) },
  { role: 'user', content: 'History evidence. '.repeat(2000) }, { role: 'system', content: 'Current Runtime. '.repeat(2000) }], tools };
const sections = { system: { sections: [{ key: 'system.base', stability: 'stable', content: wire.messages[0].content }] },
  runtime: { sections: [{ key: 'runtime.base', stability: 'dynamic', content: wire.messages[2].content }] } };
const quantile = (values, q) => [...values].sort((a,b) => a-b)[Math.ceil(values.length*q)-1];
function measure(Model) {
  const diagnostics = new Model();
  let value;
  for (let i = 0; i < 50; i++) diagnostics.observe('benchmark', wire, 'chat-completions', 'history-prefix-v1', sections);
  const times = [], cpus = [];
  for (let batch = 0; batch < 7; batch++) {
    const cpu = process.cpuUsage(), start = performance.now();
    for (let i = 0; i < 200; i++) value = diagnostics.observe('benchmark', wire, 'chat-completions', 'history-prefix-v1', sections);
    const used = process.cpuUsage(cpu); times.push((performance.now()-start)/200); cpus.push((used.user+used.system)/200/1000);
  }
  return { medianWallMsPerObservation: quantile(times,.5), p95BatchMeanWallMs: quantile(times,.95),
    medianCpuMsPerObservation: quantile(cpus,.5), serializedRecordBytes: Buffer.byteLength(JSON.stringify(value)) };
}
const baseline = measure(Before), candidate = measure(After);
const result = { fixture: { tools: tools.length, toolBytes: Buffer.byteLength(JSON.stringify(tools)), wireBytes: Buffer.byteLength(JSON.stringify(wire)) },
  iterationsPerVariant: 1400, warmupIterations: 50, baselineSourceSha256: sha(before), candidateSourceSha256: sha(source), baseline, candidate,
  extraMedianWallMs: candidate.medianWallMsPerObservation-baseline.medianWallMsPerObservation,
  extraMedianCpuMs: candidate.medianCpuMsPerObservation-baseline.medianCpuMsPerObservation,
  extraRecordBytes: candidate.serializedRecordBytes-baseline.serializedRecordBytes,
  limits: ['Synthetic offline observer fixture; not a provider request or business benchmark',
    'CPU batches run sequentially; JIT, GC and host load affect measurements', 'Typed section fingerprints are assembly diagnostics; final wire integrity remains separately verified'] };
await mkdir(resolve(destination, '..'), { recursive: true }); await writeFile(destination, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
