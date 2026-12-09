import { createHash } from "node:crypto";
import type { SqlConnection } from "@zhujun/agentloop";
import { IdentityError } from "@zhujun/agentloop-identity";

export const CLIENT_PRESENCE_TTL_MS = 90_000;

/** Account-owned leases shared by all service replicas; login sessions remain the authority. */
export async function installClientPresenceSchema(database: SqlConnection) {
  await database.exec(`CREATE TABLE IF NOT EXISTS ac_client_presence (
    session_hash TEXT NOT NULL REFERENCES mr_identity_sessions(token_hash) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    client_type TEXT NOT NULL CHECK(client_type IN ('web', 'desktop')),
    last_seen_at ${database.dialect === "sqlite" ? "INTEGER" : "BIGINT"} NOT NULL,
    PRIMARY KEY(session_hash, client_id)
  );
  CREATE INDEX IF NOT EXISTS ac_client_presence_seen_idx ON ac_client_presence(last_seen_at);`);
}

export class ClientPresence {
  private cleanupAt = 0;
  private readonly database: SqlConnection;
  constructor(database: SqlConnection) { this.database = database; }

  async report(authorization: string | undefined, value: Record<string, unknown>, now = Date.now()) {
    const { clientId, clientType, online } = value;
    if (Object.keys(value).some(key => !["clientId", "clientType", "online"].includes(key))
      || typeof clientId !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(clientId)
      || (clientType !== "web" && clientType !== "desktop") || typeof online !== "boolean") {
      throw new IdentityError(400, "invalid_client_presence");
    }
    const token = authorization?.match(/^Bearer\s+([A-Za-z0-9_-]{32,512})$/i)?.[1];
    if (!token) throw new IdentityError(401, "authentication_required");
    const hash = createHash("sha256").update(token).digest("hex");
    if (!online) {
      await this.database.prepare("DELETE FROM ac_client_presence WHERE session_hash = ? AND client_id = ?").run(hash, clientId);
      return;
    }
    if (now >= this.cleanupAt) {
      await this.database.prepare("DELETE FROM ac_client_presence WHERE last_seen_at <= ?").run(now - CLIENT_PRESENCE_TTL_MS);
      this.cleanupAt = now + 60_000;
    }
    // One bounded set of page leases per session. Insert from current sessions also closes revoke races.
    const result = await this.database.prepare(`INSERT INTO ac_client_presence(session_hash, client_id, client_type, last_seen_at)
      SELECT token_hash, ?, ?, ? FROM mr_identity_sessions
      WHERE token_hash = ? AND expires_at > ? AND (
        EXISTS (SELECT 1 FROM ac_client_presence WHERE session_hash = ? AND client_id = ?)
        OR (SELECT COUNT(*) FROM ac_client_presence WHERE session_hash = ? AND last_seen_at > ?) < 32
      )
      ON CONFLICT(session_hash, client_id) DO UPDATE SET client_type = excluded.client_type, last_seen_at = excluded.last_seen_at`)
      .run(clientId, clientType, now, hash, now, hash, clientId, hash, now - CLIENT_PRESENCE_TTL_MS);
    if (Number(result.changes) === 0) {
      const session = await this.database.prepare("SELECT 1 FROM mr_identity_sessions WHERE token_hash = ? AND expires_at > ?").get(hash, now);
      throw new IdentityError(session ? 429 : 401, session ? "client_presence_limit" : "session_invalid");
    }
  }
}
