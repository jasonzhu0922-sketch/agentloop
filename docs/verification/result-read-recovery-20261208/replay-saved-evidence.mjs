import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const packageRoot = resolve(process.env.AGENTLOOP_TEST_PACKAGE_ROOT ?? 'packages/agentloop');
const consumer = resolve(process.env.DATA_AGENT_ROOT ?? '/Users/zhujun/coding/data-agent');
const live = process.argv.includes('--live');
const output = resolve(process.env.RESULT_READ_REPLAY_OUTPUT ?? `docs/verification/result-read-recovery-20261208/original-evidence-${live ? 'live' : 'replay'}.json`);
const load = relative => import(pathToFileURL(resolve(packageRoot, 'dist', relative)).href);
const [{ createResultTool }, { runAgentLoop }, { createCapabilityGrant }, { ToolRegistry }, { ComputerExecutor }, { createComputerTools }, { AppDatabase }, { RuntimeActionRepository }, { RuntimeResultRepository }, { createRuntimeResult }] = await Promise.all([
  load('tools/result-tool.js'), load('runtime/agent-loop.js'), load('runtime/capability-grant.js'), load('tools/tool-registry.js'), load('computer/computer-executor.js'), load('tools/computer-tools.js'), load('storage/database.js'), load('runtime/runtime-action-repository.js'), load('runtime/runtime-result-repository.js'), load('runtime/runtime-result.js'),
]);
const sha = value => createHash('sha256').update(value).digest('hex');
const events = JSON.parse(await readFile(resolve(consumer, 'outputs/run-7cafd91f-diagnosis-20261208/events.json'), 'utf8'));
const producer = events.find(e => e.type === 'tool.completed' && e.data.toolName?.endsWith('execute_sql'));
const value = JSON.parse(producer.data.result), receipt = value.raw.structuredContent, originalRef = producer.data.resultRef;
const workspace = receipt.path.slice(0, receipt.path.indexOf('/semantic-mcp/'));
const savedBytes = await readFile(receipt.path); assert.equal(sha(savedBytes), receipt.sha256);
const saved = JSON.parse(savedBytes); assert.equal(saved.result_facts.complete, true); assert.equal(saved.dataset.rows.length, 96);
const database = new AppDatabase(':memory:');
const runId = 'saved-evidence-replay', planId = 'saved-evidence-plan', stepId = 'consume-saved-evidence', actorUserId = 'replay-owner';
await database.prepare("INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,created_at) VALUES (?,?,0,0,'running','consume saved evidence',?)").run(runId, actorUserId, Date.now());
await database.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,input_bindings_json,status,created_at,updated_at) VALUES (?,?,1,'consume saved evidence','[]','[]','running',?,?)").run(planId, runId, Date.now(), Date.now());
await new RuntimeActionRepository(database).execute({ runId, planId, stepId, kind: 'tool_call', replayPolicy: 'safe', deadlineMs: 1000,
  metadata: { toolCallId: 'saved-producer', toolName: producer.data.toolName }, prepareResult: async (value, action) => ({ ...createRuntimeResult({ kind: 'tool', producer: { runId, planId, stepId, actionId: action.id, toolCallId: 'saved-producer', toolName: producer.data.toolName }, value, publication: { status: 'committed' } }), ref: originalRef }) }, async () => value);
const grant = createCapabilityGrant({ actorUserId, runId, planId, stepId, depth: 0, workspaceRoot: workspace, allowedToolNames: ['read_result', 'computer_read_file'], allowedSkillIds: [] });
const reader = createResultTool(new RuntimeResultRepository(database));
const parse = content => JSON.parse(content.split('\n\n')[0]);
const replayEvents = [], requests = []; let turn = 0, raw = '', rows = [], filePages = 0;
const startedAt = Date.now();
let delegate, selectedModel;
const responses = [], seen = new Set(), observedRows = new Map();
if (live) {
  try { process.loadEnvFile(resolve(consumer, '.env')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { LlmProviderRegistry } = await load('index.js');
  const config = JSON.parse(await readFile(resolve(consumer, process.env.DATA_AGENT_MODEL_CONFIG ?? 'config/llm-providers.json'), 'utf8'));
  const registry = LlmProviderRegistry.fromConfigObject(config, process.env);
  const key = events.find(e => typeof e.data.modelKey === 'string').data.modelKey;
  delegate = registry.create(key);
  const catalog = registry.modelCatalog().find(item => item.key === key);
  selectedModel = { key, providerModel: catalog.providerModel, limits: delegate.limits,
    promptLayout: 'history-prefix-v1', configuration: 'original consumer model document and environment; credentials omitted',
    boundary: 'targeted read recovery only; same saved directory/data and model settings; narrower read-only tools and task context than original full business Run' };
}
try {
  const result = await runAgentLoop({ runId, grant, maxSteps: 16,
    ...(live ? { initialMessages: [
      { role: 'user', content: 'Consume the already saved records, preserving unresolved business scope.' },
      { role: 'assistant', content: 'The source result is already saved. Use its original navigation.', toolCalls: [{ id: 'saved-producer', name: producer.data.toolName, arguments: {} }] },
      { role: 'tool', toolCallId: 'saved-producer', name: producer.data.toolName, content: JSON.stringify({ ...value, resultRef: originalRef }), resultRef: originalRef, isError: false },
    ] } : {}), promptLayout: 'history-prefix-v1',
    systemPrompt: 'Consume the already saved evidence exactly. Read completeness is independent of business correctness. Do not reacquire the source. The initial read failed; use its neutral diagnostic and preserve producer navigation. Read all saved rows. Do not claim SQL business semantics were verified.', input: '完整读取已保存的96行证据，不重新SQL取数。保留原始范围、版本和权限；最后只报告实际读到的覆盖与尚未核对的业务口径。',
    tools: new ToolRegistry([reader, ...createComputerTools(new ComputerExecutor(workspace))]),
    emit: event => { replayEvents.push(event); },
    model: { limits: delegate?.limits ?? { contextWindowTokens: 128000, maxOutputTokens: 16384 }, complete: async request => {
      requests.push(request); turn++;
      const tool = request.messages.filter(m => m.role === 'tool').at(-1), body = tool && parse(tool.content);
      const call = next => ({ content: '', finishReason: 'tool_calls', toolCalls: [{ id: `read-${turn}`, ...next }] });
      if (live) {
        if (turn === 1) return call({ name: 'read_result', arguments: { resultId: originalRef.resultId, pointer: '/content', limit: 100 } });
        if (tool && !seen.has(tool.toolCallId)) {
          seen.add(tool.toolCallId);
          if (!tool.isError && tool.name === 'computer_read_file' && body.sha256 === receipt.sha256) {
            for (const query of body.queries ?? []) if (query.sourcePointer === '/dataset/rows' && Array.isArray(query.value) && query.valueOmitted !== true) {
              query.value.forEach((row, i) => observedRows.set(query.offset + i, row)); filePages++;
            }
          }
        }
        const response = await delegate.complete(request);
        responses.push({ usage: response.usage, finishReason: response.finishReason, toolCalls: response.toolCalls?.map(call => ({ name: call.name, arguments: call.arguments })), output: response.content });
        console.log(JSON.stringify({ liveModelTurn: responses.length, finishReason: response.finishReason, toolCalls: response.toolCalls?.map(call => ({name:call.name,arguments:call.arguments})), visibleSavedRows: observedRows.size, usage: response.usage }));
        return response;
      }
      if (turn === 1) return call({ name: 'read_result', arguments: { resultId: originalRef.resultId, pointer: '/dataset/rows', limit: 100 } });
      if (turn === 2) { assert.equal(body.resultReadDiagnostic.selectedType, 'missing'); return call({ name: 'read_result', arguments: { resultId: originalRef.resultId, pointer: '/content', limit: 100 } }); }
      if (tool.isError) {
        assert.equal(body.resultReadDiagnostic.reason, 'array_item_too_large');
        assert.equal(body.resultReadDiagnostic.suggestedRead.arguments.pointer, '/content/0/text');
        return call(body.resultReadDiagnostic.suggestedRead);
      }
      if (body.schema === 'agentloop.resultRead/v1') {
        raw += body.content;
        if (body.nextRead) return call(body.nextRead);
        assert.deepEqual(JSON.parse(raw), receipt); return call(JSON.parse(raw).next_read);
      }
      assert.equal(body.sha256, receipt.sha256); const query = body.queries[0]; rows.push(...query.value); filePages++;
      if (query.nextRead) return call(query.nextRead);
      assert.deepEqual(rows, saved.dataset.rows);
      return { content: 'All saved rows consumed; SQL business semantics remain unverified.', finishReason: 'stop', toolCalls: [] };
    } },
  });
  if (live) rows = [...observedRows.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row);
  assert.deepEqual(rows, saved.dataset.rows);
  const originalRequests = events.filter(e => e.type === 'model.request.completed');
  const usage = originalRequests.reduce((total, e) => { for (const key of ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'inputTokensNoCache']) if (typeof e.data.usage?.[key] === 'number') total[key] = (total[key] ?? 0) + e.data.usage[key]; return total; }, {});
  const summary = { scope: live ? 'Targeted live-model read recovery through original saved data and pinned navigation. No SQL, consumer install, restart or full business Run acceptance.' : 'Deterministic model adapter through actual committed Result repository -> tools -> model input -> correction -> pinned original file reads. No live model, SQL, consumer install or restart.',
    originalSnapshot: { runId: events[0].data.runId, watermark: Math.max(...events.map(e => e.seq)), statusAtCapture: 'running; final status not queried', sqlCalls: events.filter(e => e.type === 'tool.completed' && e.data.toolName?.endsWith('execute_sql')).length,
      readCalls: events.filter(e => e.type === 'tool.planned' && e.data.toolName === 'read_result').length, modelCompletedRequests: originalRequests.length, usage, usageDetailCoverage: originalRequests.filter(e => e.data.usage).length + '/' + originalRequests.length },
    replay: { model: selectedModel ?? 'deterministic adapter', ...(live ? { responses } : {}), elapsedMs: Date.now() - startedAt, modelTurns: requests.length, tools: result.toolEvidence.length,
      readFailures: result.toolEvidence.filter(e => e.isError).length, repeatedFailedSelection: 0, filePages, savedRows: rows.length, exactRowEquality: true, sha256: receipt.sha256, resultFactsComplete: saved.result_facts.complete,
      inputCharactersPerModelTurn: requests.map(r => JSON.stringify(r).length), providerUsage: live ? responses.reduce((sum, response) => { for (const [key, value] of Object.entries(response.usage ?? {})) if (typeof value === 'number') sum[key] = (sum[key] ?? 0) + value; return sum; }, {}) : 'not applicable; deterministic adapter', cacheUsage: live ? 'see raw usage per response; absent fields mean unknown' : 'not reported; not zero', businessCorrectness: 'unverified: original SQL date role, date bound and join grain remain independent checks',
      diagnostics: replayEvents.filter(e => e.type === 'tool.failed').map(e => ({ toolCallId: e.data.toolCallId, diagnostic: e.data.resultReadDiagnostic, modelErrorCharacters: e.data.error.length })) },
  };
  await writeFile(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({ modelTurns: requests.length, toolCalls: result.toolEvidence.length, recoveredRows: rows.length, filePages, exact: true, output }));
} catch (error) {
  const failure = { scope: 'Saved-evidence targeted recovery failure; no SQL, consumer install or restart', model: selectedModel ?? 'deterministic',
    elapsedMs: Date.now() - startedAt, modelTurns: responses.length, visibleSavedRows: observedRows.size, filePages,
    error: { code: error.code, message: error.message }, responses,
    toolEvents: replayEvents.filter(e => ['tool.completed', 'tool.failed', 'tool.rejected', 'execution.failure_observed'].includes(e.type)).map(e => ({ type: e.type, toolName: e.data.toolName,
      error: e.data.error, diagnostic: e.data.resultReadDiagnostic, toolCallId: e.data.toolCallId })) };
  await writeFile(output, JSON.stringify(failure, null, 2) + '\n');
  console.error(JSON.stringify({ code: error.code, message: error.message, output }));
  process.exitCode = 1;
} finally { await database.close(); }
