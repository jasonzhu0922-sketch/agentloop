import type { SqlConnection } from "@zhujun/agentloop";
import { TIDB_DEVICE_SCHEMA_SQL } from "./tidb-schema.ts";

/** Frozen DDL for migration 0001. Retained for checksum-compatible upgrades; no device service is installed. */
export async function installDeviceSchema(database: SqlConnection): Promise<void> {
    const canonicalSchema = `
      CREATE TABLE IF NOT EXISTS mr_devices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        public_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
        last_seen_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mr_devices_owner_idx ON mr_devices(tenant_id, owner_user_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS mr_device_registration_tokens (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mr_device_agent_sessions (
        device_id TEXT PRIMARY KEY REFERENCES mr_devices(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mr_device_local_sessions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES mr_devices(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mr_device_local_sessions_expiry_idx ON mr_device_local_sessions(expires_at);
    `;
    await database.exec(database.dialect === "tidb" ? TIDB_DEVICE_SCHEMA_SQL : canonicalSchema);
}
