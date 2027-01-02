// Local verification only. Calls the original model, but never executes an MCP
// business operation. Use the application's working directory and local .env.
import assert from 'node:assert/strict';
import { parseEnv, isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AppDatabase, runtimePersistence, openRuntimeState, LlmProviderRegistry,
  loadMcpToolsFromConfig, inspectSkillPackage } from '@zhujun/agentloop';
import { PgConnection } from '../../../packages/agentloop/src/storage/pg-connection.ts';
import { AgentRegistry } from '../src/platform/registry.ts';
import { ModelCatalogService } from '../src/router/models/model-catalog-service.ts';
import { IntegrationSettingsService } from '../src/router/settings/integration-settings-service.ts';
import { createAgentRuntime } from '../src/platform/runtime-factory.ts';
import { packageReportAgent } from '../../../agents/report-agent/package.ts';

if (process.argv[2] !== '--live-model') throw Error('Explicit --live-model required to send the case to the original model');
const env = { ...parseEnv(await readFile('.env', 'utf8')), ...process.env };
const id = '36aae256-c064-4bfe-b2ce-01b684633c79';
const state = await openRuntimeState({ backend: 'redis', url: env.AGENTLOOP_RUNTIME_REDIS_URL ?? 'redis://127.0.0.1:6379',
  namespace: 'agentloop-runtime-state:report-06' });
let original, recordings;
try {
  [original] = await state.records.find('runs', { id });
  assert.equal(original.status, 'completed');
  assert.equal(original.model_key, 'model-74da0574');
  recordings = (await state.records.find('run_events', { run_id: id }))
    .filter(e => e.type === 'tool.completed').map(e => JSON.parse(e.payload_json))
    .filter(p => p.toolName === 'mcp_report_data_report_data_call' && !p.isError)
    .map(p => JSON.parse(p.result));
  assert.equal(recordings.length, 4);
  for (const item of recordings) {
    const content = item.raw.structuredContent;
    assert.ok(item.serverKey === 'report-data' && content.complete && content.provision === 'inline');
  }
} finally { await state.close(); }

const sql = await PgConnection.create(env.AGENTLOOP_ROUTER_STATE_DATABASE_URL);
let loaded, db, runtime;
try {
  const reg = new AgentRegistry(sql);
  const integrations = new IntegrationSettingsService(sql, reg, await readFile('data/private/integrations.key'));
  const host = await new ModelCatalogService(sql, reg, await readFile('data/private/model-catalog.key'))
    .forHost(undefined, [original.model_key]);
  const registry = LlmProviderRegistry.fromConfigObject(host.configuration, { ...env, ...host.credentials });
  const cfg = await integrations.forHost('report-agent', false, true);
  loaded = await loadMcpToolsFromConfig({ servers: cfg.mcpServers });
  assert.equal(loaded.failedServers.length, 0);
  const used = new Set();
  const tools = loaded.tools.map(tool => ({
    ...tool,
    async execute(_context, input) {
      const key = 'mcp:' + tool.source.id;
      const current = await integrations.forHost('report-agent', true, true);
      if (!cfg.stamps[key] || current.stamps[key] !== cfg.stamps[key]) throw Error('revoked');
      const match = recordings.find(item => {
        const { source, operation, arguments: args } = item.raw.structuredContent;
        return tool.source.id === item.serverKey && tool.source.toolName === item.toolName
          && isDeepStrictEqual(input, { source, operation, arguments: args });
      });
      if (!match || used.has(match)) throw Error('unmatched_or_repeated_recording');
      used.add(match);
      return structuredClone(match);
    },
  }));

  const root = await realpath(await mkdtemp(join(tmpdir(), 'report-replay-')));
  const pkg = await packageReportAgent(join(root, 'package'));
  const mod = (await import(pathToFileURL(pkg.entryPath).href)).default;
  db = new AppDatabase(join(root, 'verification.sqlite'));
  const bindings = await Promise.all(pkg.skills.map(async name => ({
    skillId: 'discovered:' + name, mode: 'named-actions',
    packageHash: (await inspectSkillPackage(join(root, 'package/skills', name))).packageHash,
  })));
  runtime = await createAgentRuntime({
    runtimeId: 'report-replay', state: runtimePersistence(db), catalogue: db, namespace: 'replay',
    moduleRoot: resolve(pkg.entryPath,".."), module: mod, moduleConfig: { python: resolve('data/report-runtime-python/bin/python') },
    workspaceRoot: join(root, 'workspace'), archiveRoot: join(root, 'archive'),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, 'store') },
    platformTools: tools, maxConcurrentRuns: 1, attachmentToken: 'isolated',
    resourceImporter: () => ({ importForRun: async () => [] }),
    runOptions: {
      modelFactory: (retry, key) => registry.create(key ?? original.model_key, retry),
      modelKeys: [original.model_key], requireExplicitModel: true, stepCandidateControl: true,
      assessmentMode: 'auto_approve', promptLayout: 'history-prefix-v1', maxSteps: 24, skillInvocationBindings: bindings,
    },
  });
  const { runs } = runtime;
  const actor = 'verification';
  const run = await runs.startConversation(actor, original.input,
    { modelKey: original.model_key, allowDangerousTools: !!original.allow_dangerous_tools });
  console.log({ root, id: run.id });
  const deadline = Date.now() + 340000;
  while (!['completed', 'failed', 'cancelled'].includes((await runs.get(actor, run.id)).status)) {
    if (Date.now() > deadline || await runs.currentHumanLoop(actor, run.id)) {
      await runs.cancel(actor, run.id);
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 1300));
  }
  await runs.whenRunIdle(run.id);
  const events = await runs.events(actor, run.id);
  const row = await runs.get(actor, run.id);
  const requests = events.filter(e => e.type === 'model.request.completed').map(e => e.data);
  const files = (await runs.processArtifacts(actor, run.id)).filter(a => a.registration?.status === 'registered');
  const total = key => requests.every(m => Number.isFinite(m.usage?.[key]))
    ? requests.reduce((sum, m) => sum + m.usage[key], 0) : null;
  const summary = {
    id: run.id, status: row.status, ms: events.at(-1).createdAt - events[0].createdAt,
    model: requests[0]?.request?.model, requests: requests.length,
    input: total('inputTokens'), output: total('outputTokens'), cache: total('cacheReadInputTokens'),
    cacheReported: requests.filter(m => m.cacheUsageReporting === 'reported').length,
    sources: used.size, registered: files.length,
    automatic: events.filter(e => e.type === 'tool.planned' && e.data.runtimeOwned && e.data.basisResultId).map(e => e.data.toolName),
    errors: events.filter(e => ['run.failed', 'tool.failed', 'tool.rejected', 'run.repairing', 'runtime.input_preparation.stopped',
      'model.request.failed'].includes(e.type) || e.type === 'tool.completed' && e.data.isError).length,
  };
  console.log(summary);
  await writeFile(join(root, 'summary.json'), JSON.stringify(summary, null, 2));
  assert.equal(row.status, 'completed');
  assert.equal(used.size, recordings.length);
  assert.equal(summary.errors, 0);
  assert.equal(summary.automatic.length, 8);
  assert.equal(files.length, 3);
  assert.ok(files.every(f => f.name.endsWith('.docx') && f.bytes > 0 && row.output.includes(f.path)));
  assert.equal(new Set([...row.output.matchAll(/\[([^\]]+)\]\([^)]+\.docx\)/gu)].map(m => m[1])).size, 3);
} finally {
  await runtime?.close();
  await loaded?.close?.();
  await db?.close();
  await sql.close();
}
