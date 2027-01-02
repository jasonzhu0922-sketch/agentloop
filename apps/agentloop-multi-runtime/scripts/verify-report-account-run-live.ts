import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import { RESOLVER_ONLY_TEST_POLICY } from "../../../packages/agentloop/tests/fixtures/resolver-only-policy.ts";
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { PgConnection } from '../../../packages/agentloop/src/storage/pg-connection.ts';
import { LlmProviderRegistry } from '../../../packages/agentloop/src/runtime/provider-registry.ts';
import { AppDatabase } from '../../../packages/agentloop/src/storage/database.ts';
import { RunService } from '../../../packages/agentloop/src/runtime/run-service.ts';
import { SkillService } from '../../../packages/agentloop/src/skills/skill-service.ts';
import { createDefaultPlanner } from '@zhujun/agentloop-planner-default';
import { loadMcpToolsFromConfig } from '../../../packages/agentloop/src/mcp/mcp-loader.ts';
import { AgentRegistry } from '../src/platform/registry.ts';
import { ModelCatalogService } from '../src/router/models/model-catalog-service.ts';
import { IntegrationSettingsService } from '../src/router/settings/integration-settings-service.ts';
import { resolverKnowledge } from "@zhujun/agentloop-agent";
import reportModule from '../../../agents/report-agent/module.mjs';

// Isolated state and workspace, real configured model and read-only MCP sources.
const environment = { ...parseEnv(await readFile('.env', 'utf8')), ...process.env };
const sql = await PgConnection.create(environment.AGENTLOOP_ROUTER_STATE_DATABASE_URL!);
let host: any, integrations: any;
try {
  const registry = new AgentRegistry(sql);
  host = await new ModelCatalogService(sql, registry, await readFile('data/private/model-catalog.key')).forHost(undefined, ['model-74da0574']);
  integrations = await new IntegrationSettingsService(sql, registry, await readFile('data/private/integrations.key')).forHost('report-agent');
} finally { await sql.close(); }
const selected = integrations.mcpServers.filter((server: any) => ['report-data', 'baowu-main-data-mcp'].includes(server.key));
if (selected.length !== 2) throw new Error('Both selected MCP services are required for this verification');
console.log(JSON.stringify({ observation: 'mcp.configuration', servers: selected.map((server: any) => ({ key: server.key,
  endpointHost: (() => { try { return new URL(server.url).host; } catch { return 'invalid'; } })(),
  authKind: server.auth?.kind ?? 'none', hasStaticHeaders: Object.keys(server.headers ?? {}).length > 0 })) }));
const loaded = await loadMcpToolsFromConfig({ servers: selected });
if (loaded.failedServers.length) {
  console.log(JSON.stringify({ observation: 'mcp.discovery.failed', servers: loaded.failedServers.map((item: any) => ({
    key: item.key, category: /timeout/i.test(item.message) ? 'timeout' : /ECONNREFUSED|ENOTFOUND|fetch failed/i.test(item.message) ? 'connectivity' : 'protocol_or_auth',
  })) }));
  throw new Error(`MCP discovery failed: ${loaded.failedServers.map((x: any) => x.key).join(',')}`);
}
const config = structuredClone(host.configuration);
for (const provider of Object.values(config.providers)) Object.assign(provider, { maxAttempts: 1, timeoutMs: 90000 });
const registry = LlmProviderRegistry.fromConfigObject(config, { ...environment, ...host.credentials });
const root = await mkdtemp(join(tmpdir(), 'report-account-live-'));
await mkdir(join(root, 'workspace'));
const db = new AppDatabase(join(root, 'runtime.sqlite'));
const domain = await reportModule.prepare({ moduleConfig: { python: resolve('data/report-runtime-python/bin/python') } });
const skills = new SkillService(db, { ...domain.skillOptions, packageStoreRoot: join(root, 'skills') });
await skills.refreshSkillDirectory();
const privateSkills = await skills.resolveForConversation('verification');
const runs = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: RESOLVER_ONLY_TEST_POLICY, resolverKnowledge: resolverKnowledge(domain.planningKnowledge) }, ...domain.runOptions, computerExecutableAliases:{python3:resolve("data/report-runtime-python/bin/python")},
  computerCommandEnvironment:{PYTHONPATH:resolve(import.meta.dirname, "../../../agents/report-agent/python")},
  computerCommandSandbox:{mode:"required",readOnlyRoots:[resolve(import.meta.dirname, "../../../agents/report-agent/python")]}, database: db, skills, tools: loaded.tools, workspaceRoot: join(root, 'workspace'),
  promptLayout: 'history-prefix-v1', assessmentMode: 'advisory', stepCandidateControl: true,
  maxSteps: 24, maxPlanningTurns: 2,
  skillInvocationBindings: privateSkills.map(skill => ({ skillId: skill.id, packageHash: skill.package!.packageHash, mode: 'named-actions' as const })),
  modelFactory: () => registry.create('model-74da0574'),
  decisionHost: { authorize: async () => {}, planningKnowledge: candidates => domain.planningKnowledge.forSkills(candidates) },
});
let runId: string | undefined;
try {
  const run = await runs.startConversation('verification', '生成宝钢股份2026年9月份的预付账款超期提示报告。', { modelKey: 'model-74da0574', allowDangerousTools: true });
  runId = run.id;
  let observedEvents = 0;
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    const current = await runs.get('verification', runId);
    const liveEvents = await runs.events('verification', runId);
    for (const event of liveEvents.slice(observedEvents)) {
      const data = event.data as Record<string, any>;
      if (event.type === 'model.request.started') {
        console.log(JSON.stringify({ observation: 'model.request.started', seq: event.seq, phase: data.phase, step: data.step,
          model: data.request?.model, protocol: data.request?.protocol, composition: data.contextComposition?.componentCharacters,
          skillInstructions: data.contextComposition?.skillInstructionDiagnostics,
          decisionContext: data.contextComposition?.decisionContextDiagnostics }));
      } else if (event.type === 'tool.completed') {
        console.log(JSON.stringify({ observation: 'tool.completed', seq: event.seq, toolName: data.toolName,
          isError: data.isError, resultCharacters: data.resultCharacters ?? data.result?.length,
          resultSha256: data.resultSha256 }));
      } else if (event.type === 'context.assembled') {
        console.log(JSON.stringify({ observation: 'context.assembled', seq: event.seq, contextRevision: data.contextRevision,
          canonicalMessageCount: data.canonicalMessageCount, projectedMessageCount: data.projectedMessageCount,
          skillInstructions: data.skillInstructions, executionHistoryPolicy: data.executionHistoryPolicy,
          historyProjection: data.historyProjection }));
      }
    }
    observedEvents = liveEvents.length;
    if ((await runs.currentHumanLoop('verification', runId)) || ['completed', 'failed', 'cancelled'].includes(current.status)) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const pending = await runs.currentHumanLoop('verification', runId);
  let current = await runs.get('verification', runId);
  if (!pending && !['completed', 'failed', 'cancelled'].includes(current.status)) { await runs.cancel('verification', runId); current = await runs.get('verification', runId); }
  await runs.whenRunIdle(runId);
  const events = await runs.events('verification', runId);
  const calls = events.filter(e => e.type === 'tool.completed').map(e => ({ name: e.data.toolName, isError: e.data.isError }));
  const artifacts = await runs.processArtifacts('verification', runId);
  const summary = { runId, status: current.status, pendingHumanLoop: !!pending, root, calls,
    artifacts: artifacts.map(a => ({ name: a.name, bytes: a.bytes })),
    planningTurns: events.filter(e => e.type === 'planning.turn.started').length,
    failed: events.filter(e => ['run.failed', 'tool.failed', 'tool.rejected'].includes(e.type)).map(e => ({ type: e.type, code: e.data.code ?? e.data.errorCode })) };
  await writeFile(join(root, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
  const directoryIndex = calls.findIndex(c => String(c.name).includes('baowu_search_company_accounts') && !c.isError);
  const reportIndex = calls.findIndex(c => String(c.name).includes('report_data_call') && !c.isError);
  if (current.status !== 'completed' || directoryIndex < 0 || reportIndex <= directoryIndex || !artifacts.some(a => a.name.endsWith('.docx'))) process.exitCode = 1;
} finally { await runs.closeRunEvents(); await loaded.close?.(); await db.close(); }
