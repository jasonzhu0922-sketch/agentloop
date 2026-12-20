import type { SqlConnection } from "@zhujun/agentloop";
import { canonicalJson, PlatformError } from "./contracts.ts";

/** One-time data upgrade. The running registry never reads the old authorization model. */
export async function upgradeAgentAccess(database: SqlConnection): Promise<void> {
  const rows = await database.prepare("SELECT id, payload FROM mr_platform_records WHERE kind = ?").all<{ id: string; payload: string }>("grant");
  for (const row of rows) {
    const old = JSON.parse(row.payload) as { tenantId: string; userId: string; agentId: string; enabled: boolean };
    if (![old.tenantId, old.userId, old.agentId].every(value => typeof value === "string" && value.length > 0) || typeof old.enabled !== "boolean") throw new PlatformError("invalid_agent_access_upgrade");
    const current = await database.prepare("SELECT id FROM mr_platform_records WHERE kind = ? AND id = ?").get("agent-access", row.id);
    if (!current) await database.prepare("INSERT INTO mr_platform_records(kind, id, payload) VALUES (?, ?, ?)").run("agent-access", row.id,
      canonicalJson({ tenantId: old.tenantId, userId: old.userId, agentId: old.agentId, enabled: old.enabled }));
  }
  await database.prepare("DELETE FROM mr_platform_records WHERE kind = ?").run("grant");
}
