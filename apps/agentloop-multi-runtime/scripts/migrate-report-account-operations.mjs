// Run from apps/agentloop-multi-runtime. Default is a read-only preview.
import { parseEnv } from "node:util";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { PgConnection } from "../../../packages/agentloop/src/storage/pg-connection.ts";
import { AgentRegistry } from "../src/platform/registry.ts";
import { IntegrationSettingsService } from "../src/router/settings/integration-settings-service.ts";

const env = { ...parseEnv(await readFile(".env", "utf8")), ...process.env };
const sql = await PgConnection.create(env.AGENTLOOP_ROUTER_STATE_DATABASE_URL);
try {
  const registry = new AgentRegistry(sql);
  const service = new IntegrationSettingsService(sql, registry, await readFile("data/private/integrations.key"));
  const agent = await registry.agentSettings("report-agent");
  const current = await service.adminSnapshot();
  const matches = current.mcpServers.filter(s => agent.mcpBindings?.some(b=>b.key===s.key && (b.toolAllowlist==="*" || b.toolAllowlist.includes("baowu_search_company_accounts")))
    && s.operationCapabilities?.some(op => op.toolName === "baowu_search_company_accounts"));
  if (matches.length !== 1) throw Error("Expected one bound account provider");
  const provider = matches[0];
  const template = JSON.parse(await readFile("config/mcp-servers.example.json", "utf8")).servers
    .find(s => s.key === "baowu-main-data-mcp").operationCapabilities;
  const previous = provider.operationCapabilities;
  const next = [...previous.filter(op => !template.some(t => t.toolName === op.toolName)), ...template];
  const changed = !isDeepStrictEqual(next, previous);
  const actor = "report-account-operations-v2";
  console.log({ revision: current.revision, server: provider.key, current: previous.map(op => op.toolName),
    target: next.map(op => op.toolName), changed, skills: agent.skillNames, mcp: agent.mcpBindings });
  if (process.argv.includes("--apply") && changed) {
    const mcpServers = current.mcpServers.map(({ credentialConfigured, ...server }) =>
      server.key === provider.key ? { ...server, operationCapabilities: next } : server);
    const saved = await service.save({ expectedRevision: current.revision, mcpServers }, actor);
    const updated = saved.mcpServers.find(s => s.key === provider.key);
    if (!isDeepStrictEqual(updated.operationCapabilities, next)
        || updated.credentialConfigured !== provider.credentialConfigured) throw Error("Account binding verification failed");
    console.log({ appliedRevision: saved.revision });
  }
  if (process.argv.includes("--enable-export") && !agent.skillNames.includes("*") && !agent.skillNames.includes("company-accounts-export")) {
    await registry.saveAgentSettings({ agentId: agent.agentId, storageDomainId: agent.storageDomainId,
      expectedRevision: agent.revision, skillNames: [...agent.skillNames, "company-accounts-export"] }, actor);
    console.log({ skills: (await registry.agentSettings("report-agent")).skillNames });
  }
} finally { await sql.close(); }
