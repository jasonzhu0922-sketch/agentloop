import { randomUUID } from "node:crypto";
import type { SqlConnection } from "@zhujun/agentloop";
import { IdentityError, type IdentityService, type Principal } from "@zhujun/agentloop-identity";
import { CLIENT_PRESENCE_TTL_MS, installClientPresenceSchema } from "./client-presence.ts";

/** Account-service-owned additions; the shared legacy identity schema remains unchanged. */
export async function installAccountManagementSchema(database: SqlConnection) {
  const timestamp = database.dialect === "sqlite" ? "INTEGER" : "BIGINT";
  await database.exec(`
    CREATE TABLE IF NOT EXISTS ac_user_states (
      user_id TEXT PRIMARY KEY REFERENCES mr_identity_users(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), updated_at ${timestamp} NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ac_user_audit (
      id TEXT PRIMARY KEY, actor_user_id TEXT NOT NULL, actor_tenant_id TEXT NOT NULL,
      target_user_id TEXT NOT NULL, action TEXT NOT NULL, created_at ${timestamp} NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ac_user_attributes (
      user_id TEXT PRIMARY KEY REFERENCES mr_identity_users(id) ON DELETE CASCADE,
      user_number TEXT NOT NULL
    );
  `);
  await installClientPresenceSchema(database);
}

/** Only this service writes account administration state. Router stores no copy. */
export class AccountUserManagement {
  private readonly database: SqlConnection;
  constructor(database: SqlConnection) { this.database = database; }
  async ready() { await installAccountManagementSchema(this.database); }

  async assertEnabled(subject: { userId: string; tenantId: string }) {
    // During session issuance this lock is held through session insertion, serializing disable/revoke.
    if (this.database.dialect === "postgres") await this.database.prepare("SELECT id FROM mr_identity_users WHERE id = ? FOR UPDATE").get(subject.userId);
    const row = await this.database.prepare(`SELECT COALESCE(s.enabled, 1) AS enabled
      FROM mr_identity_memberships m LEFT JOIN ac_user_states s ON s.user_id = m.user_id
      WHERE m.user_id = ? AND m.tenant_id = ?`).get<{ enabled: number }>(subject.userId, subject.tenantId);
    if (!row || Number(row.enabled) !== 1) throw new IdentityError(403, "account_disabled_or_unknown");
  }

  async attributes(subject: { userId: string; tenantId: string }) {
    await this.assertEnabled(subject);
    const row = await this.database.prepare("SELECT user_number FROM ac_user_attributes WHERE user_id = ?").get<{ user_number: string }>(subject.userId);
    const user = await this.database.prepare("SELECT email FROM mr_identity_users WHERE id = ?").get<{ email: string }>(subject.userId);
    return { email: user!.email, ...(row ? { userNumber: row.user_number } : {}) };
  }

  private async writeNumber(userId: string, userNumber: string) {
    await this.database.prepare("DELETE FROM ac_user_attributes WHERE user_id = ?").run(userId);
    if (userNumber) await this.database.prepare("INSERT INTO ac_user_attributes(user_id, user_number) VALUES (?, ?)").run(userId, userNumber);
  }

  async summary(audience?: { administratorIds: readonly string[]; role: "platform" | "administrator" }) {
    const filter = audienceFilter(audience, "u.id");
    const row = await this.database.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN COALESCE(s.enabled, 1) = 1 THEN 1 ELSE 0 END), 0) AS enabled
      FROM mr_identity_users u LEFT JOIN ac_user_states s ON s.user_id = u.id WHERE ${filter.sql}`).get<{ total: number; enabled: number }>(...filter.params);
    const sessions = await this.database.prepare(`SELECT COUNT(*) AS count FROM mr_identity_sessions u WHERE expires_at > ? AND ${audienceFilter(audience, "u.user_id").sql}`).get<{ count: number }>(Date.now(), ...filter.params);
    return { total: Number(row?.total ?? 0), enabled: Number(row?.enabled ?? 0), disabled: Number(row?.total ?? 0) - Number(row?.enabled ?? 0), activeSessions: Number(sessions?.count ?? 0) };
  }

  async list(query: string, limit: number, offset: number, state = "all", audience?: { administratorIds: readonly string[]; role: "platform" | "administrator" }) {
    const now = Date.now();
    const filter = audienceFilter(audience, "u.id");
    if (!["all", "enabled", "disabled"].includes(state)) throw new IdentityError(400, "invalid_user_query");
    if (query.length > 254 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) throw new IdentityError(400, "invalid_user_query");
    const rows = await this.database.prepare(`SELECT u.id, u.email, u.created_at, p.display_name, m.tenant_id, a.user_number,
      COALESCE(s.enabled, 1) AS enabled,
      (SELECT COUNT(*) FROM mr_identity_sessions t WHERE t.user_id = u.id AND t.expires_at > ?) AS session_count
      FROM mr_identity_users u JOIN mr_identity_memberships m ON m.user_id = u.id AND m.role = 'owner'
      LEFT JOIN mr_identity_profiles p ON p.user_id = u.id LEFT JOIN ac_user_states s ON s.user_id = u.id
      LEFT JOIN ac_user_attributes a ON a.user_id = u.id
      WHERE (LOWER(u.email) LIKE ? OR LOWER(COALESCE(p.display_name, '')) LIKE ? OR LOWER(COALESCE(a.user_number, '')) LIKE ?)
      AND (? = 'all' OR COALESCE(s.enabled, 1) = ?)
      AND ${filter.sql}
      ORDER BY u.created_at DESC, u.id, m.tenant_id LIMIT ? OFFSET ?`).all<{
        id: string; email: string; created_at: number; display_name: string | null; user_number: string | null; tenant_id: string; enabled: number; session_count: number;
      }>(Date.now(), `%${query.trim().toLowerCase()}%`, `%${query.trim().toLowerCase()}%`, `%${query.trim().toLowerCase()}%`, state, state === "disabled" ? 0 : 1, ...filter.params, limit + 1, offset);
    const page = rows.slice(0, limit);
    const presence = page.length ? await this.database.prepare(`SELECT s.user_id, p.client_type, COUNT(*) AS connections
      FROM ac_client_presence p JOIN mr_identity_sessions s ON s.token_hash = p.session_hash
      WHERE s.user_id IN (${page.map(() => "?").join(",")}) AND s.expires_at > ? AND p.last_seen_at > ?
      GROUP BY s.user_id, p.client_type`).all<{ user_id: string; client_type: string; connections: number }>(
        ...page.map(row => row.id), now, now - CLIENT_PRESENCE_TTL_MS) : [];
    return { users: page.map(row => {
      const client = (type: string) => {
        const connections = Number(row.enabled) === 1 ? Number(presence.find(p => p.user_id === row.id && p.client_type === type)?.connections ?? 0) : 0;
        return { online: connections > 0, connections };
      };
      return { userId: row.id, tenantId: row.tenant_id, email: row.email,
        displayName: row.display_name ?? "", userNumber: row.user_number ?? "", createdAt: Number(row.created_at), enabled: Number(row.enabled) === 1, activeSessionCount: Number(row.session_count),
        presence: { web: client("web"), desktop: client("desktop"), observedAt: now, ttlMs: CLIENT_PRESENCE_TTL_MS } };
    }),
      hasMore: rows.length > limit, ...(rows.length > limit ? { nextOffset: offset + limit } : {}) };
  }

  async create(identity: Pick<IdentityService, "createAccount">, actor: Principal, body: Record<string, unknown>) {
    const userNumber = validateUserNumber(body.userNumber);
    const principal = await identity.createAccount(body.email, body.password, body.displayName,
      async target => { if (userNumber) await this.writeNumber(target.userId, userNumber); await this.audit(actor, target.userId, "user.create"); });
    return { user: { ...principal, userNumber: userNumber ?? "", enabled: true, activeSessionCount: 0 } };
  }

  async update(actor: Principal, userId: string, body: Record<string, unknown>, protectedUsers: readonly string[]) {
    const userNumber = validateUserNumber(body.userNumber);
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw new IdentityError(400, "invalid_enabled");
    if (body.displayName !== undefined && (typeof body.displayName !== "string" || body.displayName.trim().length < 2 || body.displayName.trim().length > 40 || /[\u0000-\u001f\u007f-\u009f]/u.test(body.displayName))) throw new IdentityError(400, "invalid_display_name");
    if (body.enabled === false && protectedUsers.includes(userId)) throw new IdentityError(409, "protected_administrator");
    await this.database.transaction(async () => {
      await this.requireUser(userId);
      if (userNumber !== undefined) {
        if (this.database.dialect === "postgres") await this.database.prepare("SELECT id FROM mr_identity_users WHERE id = ? FOR UPDATE").get(userId);
        await this.writeNumber(userId, userNumber);
        await this.audit(actor, userId, "user.number.update");
      }
      if (body.enabled !== undefined) {
        // Lock the account row on PG so concurrent state updates cannot lose the audit/state pair.
        if (this.database.dialect === "postgres") await this.database.prepare("SELECT id FROM mr_identity_users WHERE id = ? FOR UPDATE").get(userId);
        const exists = await this.database.prepare("SELECT user_id FROM ac_user_states WHERE user_id = ?").get(userId);
        if (exists) await this.database.prepare("UPDATE ac_user_states SET enabled = ?, updated_at = ? WHERE user_id = ?").run(body.enabled ? 1 : 0, Date.now(), userId);
        else await this.database.prepare("INSERT INTO ac_user_states(user_id, enabled, updated_at) VALUES (?, ?, ?)").run(userId, body.enabled ? 1 : 0, Date.now());
        if (!body.enabled) await this.database.prepare("DELETE FROM mr_identity_sessions WHERE user_id = ?").run(userId);
        await this.audit(actor, userId, body.enabled ? "user.enable" : "user.disable");
      }
      if (body.displayName !== undefined) {
        // Serialize profile updates with state updates for the same account.
        if (this.database.dialect === "postgres") await this.database.prepare("SELECT id FROM mr_identity_users WHERE id = ? FOR UPDATE").get(userId);
        const exists = await this.database.prepare("SELECT user_id FROM mr_identity_profiles WHERE user_id = ?").get(userId);
        if (exists) await this.database.prepare("UPDATE mr_identity_profiles SET display_name = ? WHERE user_id = ?").run((body.displayName as string).trim(), userId);
        else await this.database.prepare("INSERT INTO mr_identity_profiles(user_id, display_name) VALUES (?, ?)").run(userId, (body.displayName as string).trim());
        await this.audit(actor, userId, "user.profile.update");
      }
    });
    return { updated: true };
  }

  async revokeSessions(actor: Principal, userId: string) {
    await this.database.transaction(async () => {
      await this.requireUser(userId);
      await this.database.prepare("DELETE FROM mr_identity_sessions WHERE user_id = ?").run(userId);
      await this.audit(actor, userId, "user.sessions.revoke");
    });
    return { revoked: true };
  }

  async resetPassword(identity: Pick<IdentityService, "resetPassword">, actor: Principal, userId: string, password: unknown) {
    await identity.resetPassword(userId, password, () => this.audit(actor, userId, "user.password.reset"));
    return { reset: true };
  }

  async auditEntries(limit = 100) {
    return this.database.prepare("SELECT id, actor_user_id, actor_tenant_id, target_user_id, action, created_at FROM ac_user_audit ORDER BY created_at DESC, id LIMIT ?").all(limit);
  }
  private async requireUser(userId: string) {
    if (!await this.database.prepare("SELECT id FROM mr_identity_users WHERE id = ?").get(userId)) throw new IdentityError(404, "user_not_found");
  }
  private async audit(actor: Principal, userId: string, action: string) {
    await this.database.prepare("INSERT INTO ac_user_audit(id, actor_user_id, actor_tenant_id, target_user_id, action, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), actor.userId, actor.tenantId, userId, action, Date.now());
  }
}

function validateUserNumber(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 120 || (value !== "" && !/^[\x21-\x2b\x2d-\x7e]+$/.test(value))) throw new IdentityError(400, "invalid_user_number");
  return value;
}

function audienceFilter(audience: { administratorIds: readonly string[]; role: "platform" | "administrator" } | undefined, column: string) {
  if (!audience) return { sql: "1=1", params: [] as string[] };
  if (!audience.administratorIds.length) return { sql: audience.role === "administrator" ? "1=0" : "1=1", params: [] as string[] };
  return { sql: `${column} ${audience.role === "platform" ? "NOT IN" : "IN"} (${audience.administratorIds.map(() => "?").join(",")})`, params: [...audience.administratorIds] };
}
