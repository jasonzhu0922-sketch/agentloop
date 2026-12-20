import { readFileSync } from "node:fs";
import { parseMcpServersConfig } from "@zhujun/agentloop";
import { tmpdir } from "node:os";
import { ComputerExecutor, createComputerTools, createSkillLoader, createWebTools } from "@zhujun/agentloop";
import { createResultJsonMaterializer } from "../../../../packages/agentloop/dist/tools/result-materializer.js";

export function reportPlanningTools() {
  const { servers } = parseMcpServersConfig(JSON.parse(readFileSync(new URL("../../config/mcp-servers.example.json", import.meta.url), "utf8")));
  const executor = new ComputerExecutor(tmpdir());
  const local = [...createComputerTools(executor), createSkillLoader([]), ...createWebTools(),
    createResultJsonMaterializer({} as Parameters<typeof createResultJsonMaterializer>[0], executor)];
  return [...local.map(({name, description, capabilities, effect, scopeRole}) => ({name, description, capabilities, effect, scopeRole})),
    ...servers.filter(server => ["report-data", "baowu-main-data-mcp"].includes(server.key))
      .flatMap(server => (server.operationCapabilities ?? []).map(({ toolName, capabilities }) => ({
        name: "mcp_registered_" + toolName, description: toolName, effect: "read" as const, capabilities,
        source: { id: server.key, displayName: server.displayName, toolName, transport: "mcp" as const },
      })))];
}
