import { IdentityService } from "@zhujun/agentloop-identity";
import { createAccountServer } from "./server.ts";
import { openAccountDatabase } from "./database.ts";
import { AccountUserManagement } from "./user-management.ts";
import { ClientPresence } from "./client-presence.ts";

async function main() {
  const host = process.env.ACCOUNT_SERVICE_HOST ?? "127.0.0.1";
  const port = Number(process.env.ACCOUNT_SERVICE_PORT ?? "8795");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("account_port_invalid");
  const serviceToken = process.env.ACCOUNT_ADMIN_SERVICE_TOKEN;
  if (serviceToken && (serviceToken.length < 32 || serviceToken.length > 512)) throw new Error("account_admin_service_token_invalid");
  const administrators = JSON.parse(process.env.PLATFORM_ADMIN_SUBJECTS ?? "[]");
  if (!Array.isArray(administrators) || administrators.some(a => !a || typeof a.userId !== "string" || typeof a.tenantId !== "string")) throw new Error("account_administrators_invalid");
  const database = await openAccountDatabase();
  const users = new AccountUserManagement(database);
  const identity = new IdentityService(database, undefined, undefined, users);
  // Additive account-only schema. Old users have enabled=true when no state row exists.
  try { await identity.ready(); await users.ready(); } catch (error) { await database.close(); throw error; }
  const server = createAccountServer(identity, { presence: new ClientPresence(database), ...(serviceToken ? { administration: { users, serviceToken, administrators } } : {}) });
  try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => { server.off("error", reject); resolve(); }); }); }
  catch (error) { await database.close(); throw error; }
  console.log(`AgentLoop Account Service listening on port ${port}; database=${database.dialect}; use an HTTPS ingress for remote clients.`);
  let closing = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
    if (closing) return; closing = true;
    server.close(() => { void database.close().catch(() => { process.exitCode = 1; }); }); server.closeIdleConnections();
  });
}
if (import.meta.main) void main().catch(() => { console.error("Account service startup failed; check port and account database configuration."); process.exitCode = 1; });
