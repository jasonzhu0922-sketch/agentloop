import { join, resolve } from 'node:path';

/** Preserve existing default Host data; an explicit test/deployment root isolates every Host-owned file. */
export function runtimeHostPaths(appRoot, runtimeId, environment = process.env) {
  const isolated = environment.RUNTIME_DATA_ROOT !== undefined;
  const root = isolated ? resolve(appRoot, environment.RUNTIME_DATA_ROOT) : join(appRoot, 'data');
  const hostRoot = join(root, runtimeId);
  return {
    DATABASE_PATH: environment.DATABASE_PATH ?? join(hostRoot, isolated ? 'runtime.db' : 'agentloop.db'),
    RUNTIME_CATALOGUE_FILE: environment.RUNTIME_CATALOGUE_FILE ?? join(hostRoot, 'catalogue.db'),
    SKILL_PACKAGE_STORE_ROOT: environment.SKILL_PACKAGE_STORE_ROOT ?? join(hostRoot, 'skill-packages'),
    RUNTIME_ARCHIVE_ROOT: environment.RUNTIME_ARCHIVE_ROOT ?? join(root, 'runtime-archives'),
  };
}

/** Validate mandatory Redis history configuration before provisioning tools or opening any state. */
export function assertRuntimeHistoryConfiguration(environment) {
  const backend = environment.AGENTLOOP_RUNTIME_STATE_BACKEND ?? 'redis';
  if (!['redis', 'sqlite'].includes(backend)) throw new TypeError('AGENTLOOP_RUNTIME_STATE_BACKEND must be sqlite or redis');
  if (backend === 'sqlite') return;
  const value = environment.RUNTIME_HISTORY_DATABASE_URL ?? environment.RUNTIME_HISTORY_TIDB_URL ?? environment.RUNTIME_SUMMARY_TIDB_URL;
  if (!value?.trim()) throw new Error('Redis Runtime requires RUNTIME_HISTORY_DATABASE_URL (TiDB or PostgreSQL history database); configure it before starting Multi Runtime');
  let url;
  try { url = new URL(value); } catch { throw new TypeError('RUNTIME_HISTORY_DATABASE_URL must be a valid mysql://, tidb://, postgres://, or postgresql:// database URL'); }
  if (!['mysql:', 'tidb:', 'postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname.slice(1)) throw new TypeError('RUNTIME_HISTORY_DATABASE_URL must identify a TiDB or PostgreSQL history database');
}
