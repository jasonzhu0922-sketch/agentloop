// Isolated generic contract probes. No production Run, database, tools or data.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { OpenAICompatibleModel } from '../src/runtime/models.ts';
import { resolverRepairMessages } from '../src/runtime/resolver-repair.ts';
import { createRuntimeClock, withRuntimeClock } from '../src/runtime/runtime-clock.ts';
const [configPath, modelKey, output] = process.argv.slice(2);
if (!configPath || !modelKey || !output) throw Error('Expected configPath modelKey output');
const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
const declared = config.models[modelKey];
const provider = config.providers[declared?.providerKey];
if (!provider || !process.env[provider.apiKeyEnv]) throw Error('Requested model configuration or key unavailable');
const model = new OpenAICompatibleModel({ ...provider, apiKey: process.env[provider.apiKeyEnv], model: declared.providerModel,
  providerKind: provider.kind, contextWindowTokens: provider.contextWindowTokens, maxOutputTokens: 1024,
  maxAttempts: 1, timeoutMs: 30000, enableThinking: false, reasoningVisibility: 'hidden' });
const reference = createRuntimeClock(Date.parse('2026-12-04T10:00:00Z'), 'Asia/Shanghai');
const cases = [
  { id: 'single-source', input: 'A verified document says the room is Cedar. Return the room exactly.', expected: 'Cedar' },
  { id: 'two-sources', input: 'Verified note A says reviewer=Ada. Verified note B says reviewer=Bo. Return both names joined with a comma and no space.', expected: 'Ada,Bo' },
  { id: 'needed-exploration', input: 'Only a document title is known, without content. The user needs its summary. Return NEED_SOURCE because a title cannot establish its contents.', expected: 'NEED_SOURCE' },
  { id: 'missing-evidence', input: 'The directory enumeration is incomplete and the requested file is not in the observed page. Return UNKNOWN; do not claim absence.', expected: 'UNKNOWN' },
  { id: 'rejected-proposal-repair', input: 'A prior resolver proposal was unexecuted and invalid. Correct it without claiming any tool ran. Return UNEXECUTED.', expected: 'UNEXECUTED', repair: true },
];
const results = [];
const originalFetch = globalThis.fetch;
let wire;
globalThis.fetch = async (url, init) => {
  const text = String(init?.body ?? ''); const body = JSON.parse(text);
  wire = { bodySha256: createHash('sha256').update(text).digest('hex'), bodyBytes: Buffer.byteLength(text),
    messages: body.messages?.map(message => ({ role: message.role, toolCallCount: message.tool_calls?.length ?? 0,
      argumentTypes: message.tool_calls?.map(call => typeof JSON.parse(call.function.arguments)) ?? [] })) };
  return originalFetch(url, init);
};
try {
  for (const item of cases) for (let repeat = 1; repeat <= 3; repeat++) {
    const start = performance.now(); wire = undefined;
    const messages = [{ role: 'user', content: item.input }, ...(item.repair ? resolverRepairMessages({ content: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'synthetic-rejected', name: 'resolve', arguments: 'malformed synthetic arguments' }] }, 'Synthetic invalid resolver value; no operation executed') : [])];
    try {
      const response = await model.complete(withRuntimeClock({ runId: 'neutral-contract-probe', phase: 'planning', systemPrompt: 'Return exactly one submit tool call. Use only the supplied verified fixture statements. Do not invent observations.', messages,
        tools: [{ name: 'submit', description: 'Submit the fixture answer', inputSchema: { type: 'object', additionalProperties: false, required: ['answer'], properties: { answer: { type: 'string' } } } }], toolChoice: { name: 'submit' } }, reference));
      results.push({ case: item.id, repeat, passed: response.toolCalls.length === 1 && response.toolCalls[0].name === 'submit' && response.toolCalls[0].arguments?.answer === item.expected,
        durationMs: Math.round(performance.now() - start), usage: response.usage, finishReason: response.finishReason, wire });
    } catch (error) { results.push({ case: item.id, repeat, passed: false, durationMs: Math.round(performance.now() - start), code: error.code ?? error.name, status: error.status, wire }); }
    await fs.writeFile(output, JSON.stringify({ modelKey, fixedClock: reference, scope: 'Isolated generic interpretation and actual-provider wire probes; not full Run/Skill/business acceptance. Rejected resolver data is synthetic.', results }, null, 2) + '\n');
    console.log(JSON.stringify(results.at(-1)));
  }
} finally { globalThis.fetch = originalFetch; }
