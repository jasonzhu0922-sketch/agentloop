import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { IdentityError, type IdentityService, type Principal } from "@zhujun/agentloop-identity";
import type { AccountUserManagement } from "./user-management.ts";

export interface AccountAdministration {
  readonly users: AccountUserManagement;
  readonly serviceToken: string;
  readonly administrators: readonly Pick<Principal, "tenantId" | "userId">[];
}
type Identity = Pick<IdentityService, "authenticate" | "createAccount" | "resetPassword">;

/** Management requires BOTH the trusted Router service identity and a current administrator session. */
export async function accountAdminRequest(request: IncomingMessage, identity: Identity, options?: AccountAdministration) {
  if (!options) throw new IdentityError(503, "account_administration_unavailable");
  const provided = request.headers["x-agentloop-account-service-token"];
  if (typeof provided !== "string" || provided.length > 512 || Buffer.byteLength(provided) !== Buffer.byteLength(options.serviceToken)
    || !timingSafeEqual(Buffer.from(provided), Buffer.from(options.serviceToken))) throw new IdentityError(403, "account_service_identity_required");
  const url = new URL(request.url ?? "/", "http://account.local");
  if (request.method === "POST" && ["/v1/internal/subjects/authorize", "/v1/internal/subjects/attributes"].includes(url.pathname)) {
    const body = await readBody(request, ["tenantId", "userId"]);
    if (typeof body.userId !== "string" || typeof body.tenantId !== "string") throw new IdentityError(400, "invalid_subject");
    await options.users.assertEnabled({ userId: body.userId, tenantId: body.tenantId });
    if (url.pathname.endsWith("/attributes")) return { status: 200, body: await options.users.attributes({ userId: body.userId, tenantId: body.tenantId }) };
    return { status: 204 };
  }
  const principal = await identity.authenticate(request.headers.authorization);
  await options.users.assertEnabled(principal);
  if (!options.administrators.some(a => a.tenantId === principal.tenantId && a.userId === principal.userId)) throw new IdentityError(403, "platform_admin_required");
  const role = url.searchParams.get("role");
  if (role && role !== "platform" && role !== "administrator") throw new IdentityError(400, "invalid_user_query");
  const audience = role ? { role: role as "platform" | "administrator", administratorIds: options.administrators.map(a => a.userId) } : undefined;
  if (url.pathname === "/v1/admin/users/summary" && request.method === "GET") return { status: 200, body: await options.users.summary(audience) };
  if (url.pathname === "/v1/admin/users" && request.method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? 30), offset = Number(url.searchParams.get("offset") ?? 0);
    const result = await options.users.list(url.searchParams.get("query") ?? "", limit, offset, url.searchParams.get("state") ?? "all", audience);
    return { status: 200, body: { ...result, users: result.users.map(user => ({ ...user,
      platformAdministrator: options.administrators.some(a => a.userId === user.userId && a.tenantId === user.tenantId) })) } };
  }
  if (url.pathname === "/v1/admin/users/audit" && request.method === "GET") return { status: 200, body: { audit: await options.users.auditEntries() } };
  if (url.pathname === "/v1/admin/users" && request.method === "POST") {
    const body = await readBody(request, ["email", "password", "displayName", "userNumber"]);
    return { status: 201, body: await options.users.create(identity, principal, body) };
  }
  const target = url.pathname.match(/^\/v1\/admin\/users\/([A-Za-z0-9_-]{1,200})(\/revoke-sessions|\/reset-password)?$/);
  if (target && request.method === "POST") {
    if (target[2] === "/reset-password") {
      const body = await readBody(request, ["password"]);
      return { status: 200, body: await options.users.resetPassword(identity, principal, target[1], body.password) };
    }
    const body = await readBody(request, target[2] ? [] : ["enabled", "displayName", "userNumber"]);
    if (!target[2] && !Object.keys(body).length) throw new IdentityError(400, "user_update_required");
    return { status: 200, body: target[2]
      ? await options.users.revokeSessions(principal, target[1])
      : await options.users.update(principal, target[1], body, options.administrators.map(a => a.userId)) };
  }
  throw new IdentityError(404, "route_not_found");
}

async function readBody(request: IncomingMessage, fields: readonly string[]): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) throw new IdentityError(415, "json_required");
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size <= 8192) chunks.push(chunk); }
  if (size > 8192) throw new IdentityError(413, "body_too_large");
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new IdentityError(400, "json_invalid"); }
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) throw new IdentityError(400, "invalid_admin_fields");
  return body as Record<string, unknown>;
}
