import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const calls = new AsyncLocalStorage();
const fetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const call = calls.getStore();
  if (call && typeof init?.body === 'string') {
    let body;
    try { body = JSON.parse(init.body); } catch { /* Non-provider requests are outside this audit. */ }
    if (body && (Array.isArray(body.messages) || Array.isArray(body.input) || typeof body.instructions === 'string')) {
      const priority = entries => (Array.isArray(entries) ? entries : []).flatMap((entry, index) =>
        ['system', 'developer'].includes(entry?.role) ? [{ position: index, ...entry }] : []);
      const highPriority = { boundary: 'Actual JSON request passed to fetch; headers, credentials, URL and ordinary history are excluded.',
        runId: call.runId, phase: call.phase, logicalRequestIndex: call.index, sdkAttempt: ++call.attempt,
        model: body.model, ...(body.instructions === undefined ? {} : { instructions: body.instructions }),
        messages: priority(body.messages), input: priority(body.input) };
      await writeFile(join(call.directory, `${call.index}-wire-${call.attempt}.json`), JSON.stringify(highPriority, null, 2), { mode: 0o600 });
    }
  }
  return Reflect.apply(fetch, globalThis, [url, init]);
};

export async function traceModelRequest(request, index, output, operation) {
  const directory = join(output, 'injections');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const logical = { boundary: 'Typed application model input, before provider encoding. This is not the assistant platform prompt.',
    runId: request.runId, phase: request.phase, index,
    systemPrompt: request.systemPrompt, systemPromptSections: request.systemPromptSections,
    runtimeContent: request.runtimeContext?.content, runtimeSections: request.runtimeContext?.promptSections,
    messages: request.messages.filter(message => ['system', 'developer'].includes(message.role)) };
  await writeFile(join(directory, `${index}-logical.json`), JSON.stringify(logical, null, 2), { mode: 0o600 });
  return calls.run({ directory, runId: request.runId, phase: request.phase, index, attempt: 0 }, operation);
}
