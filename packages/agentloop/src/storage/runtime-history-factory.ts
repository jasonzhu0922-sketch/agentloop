import { TiDbConnection } from './tidb-connection.ts';
import { PgConnection } from './pg-connection.ts';
import { PersistenceRuntimeHistoryReader, RuntimeHistoryWorker, SqlRuntimeHistoryStore, type RuntimeHistoryReader, type RuntimeHistoryStore } from './runtime-history.ts';
import type { RuntimePersistence } from './runtime-records.ts';
import type { RuntimeArchiveStore } from './runtime-record-maintenance.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SqlConnection } from './connection.ts';

export interface RuntimeHistoryConfig {
  url: string; connectionLimit?: number; timeoutMs?: number; batchSize?: number; intervalMs?: number; retryBaseMs?: number; retryMaxMs?: number;
}

/**
 * Keep history readers from asking a non-waiting driver pool for more clients
 * than it owns. History detail reads legitimately fan out across Run entities;
 * driver-level pool exhaustion must therefore become bounded local admission,
 * not a transient HTTP 500. A transaction retains its permit for its complete
 * dynamic extent, while nested statements reuse it.
 */
export function boundedHistoryConnection(connection: SqlConnection, options: { limit: number; timeoutMs: number; maxPending?: number }): SqlConnection {
  const { limit, timeoutMs, maxPending = 128 } = options;
  if (![limit, timeoutMs, maxPending].every(value => Number.isSafeInteger(value) && value > 0)) throw new TypeError('Invalid history SQL admission settings');
  const scope = new AsyncLocalStorage<{ active: boolean }>();
  const pending: { grant: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  let active = 0, closed = false;
  const unavailable = (code: string) => Object.assign(new Error('History SQL admission unavailable'), { code });
  const release = () => {
    const next = pending.shift();
    if (next) { clearTimeout(next.timer); next.grant(); }
    else active--;
  };
  const acquire = async () => {
    if (closed) throw unavailable('HISTORY_SQL_CLOSED');
    if (active < limit) { active++; return; }
    if (pending.length >= maxPending) throw unavailable('HISTORY_SQL_QUEUE_FULL');
    await new Promise<void>((resolve, reject) => {
      const waiter = { grant: resolve, reject, timer: undefined as unknown as ReturnType<typeof setTimeout> };
      waiter.timer = setTimeout(() => {
        const index = pending.indexOf(waiter);
        if (index >= 0) pending.splice(index, 1);
        reject(unavailable('HISTORY_SQL_QUEUE_TIMEOUT'));
      }, timeoutMs);
      pending.push(waiter);
    });
  };
  const run = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (scope.getStore()?.active) return await operation();
    await acquire();
    const current = { active: true };
    try { return await scope.run(current, operation); }
    finally { current.active = false; release(); }
  };
  return {
    dialect: connection.dialect,
    ...(connection.runEventStore === undefined ? {} : { runEventStore: connection.runEventStore }),
    ...(connection.supportsRunEventTransactions === undefined ? {} : { supportsRunEventTransactions: connection.supportsRunEventTransactions }),
    diagnosticEnvironment: () => connection.diagnosticEnvironment?.() ?? {},
    exec: sql => run(() => connection.exec(sql)),
    prepare(sql) {
      const statement = connection.prepare(sql);
      return {
        run: (...params) => run(() => statement.run(...params)),
        get: <T = unknown>(...params: Parameters<typeof statement.get>) => run(() => statement.get<T>(...params)),
        all: <T = unknown>(...params: Parameters<typeof statement.all>) => run(() => statement.all<T>(...params)),
      };
    },
    transaction: operation => run(() => connection.transaction(operation)),
    async close() {
      closed = true;
      for (const waiter of pending.splice(0)) { clearTimeout(waiter.timer); waiter.reject(unavailable('HISTORY_SQL_CLOSED')); }
      await connection.close();
    },
  };
}
export function runtimeHistoryDialect(url: string): 'tidb' | 'postgres' {
  const parsed = new URL(url);
  if (!parsed.hostname || !parsed.pathname.slice(1)) throw new TypeError('History requires a TiDB or PostgreSQL database URL');
  if (['mysql:', 'tidb:'].includes(parsed.protocol)) return 'tidb';
  if (['postgres:', 'postgresql:'].includes(parsed.protocol)) return 'postgres';
  throw new TypeError('History requires a TiDB or PostgreSQL database URL');
}
/** A dedicated, bounded pool. Timed-out clients are destroyed before reuse; no orphan SQL commit can be acknowledged. */
export async function connectRuntimeHistory(config: RuntimeHistoryConfig) {
  const parsed = new URL(config.url), dialect = runtimeHistoryDialect(config.url), timeout = config.timeoutMs ?? 3000, limit = config.connectionLimit ?? 2;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 16) throw new TypeError('Invalid history connection limits');
  if (dialect === 'postgres') return boundedHistoryConnection(await PgConnection.create({
    connectionString: config.url,
    max: limit,
    connectionTimeoutMillis: timeout,
    query_timeout: timeout,
    statement_timeout: timeout,
  }), { limit, timeoutMs: timeout });
  const mysql = await import('mysql2/promise');
  const pool = mysql.createPool({ host: parsed.hostname, port: Number(parsed.port || 4000), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), database: decodeURIComponent(parsed.pathname.slice(1)),
    connectTimeout: timeout, connectionLimit: limit, waitForConnections: false, supportBigNumbers: true, bigNumberStrings: false,
    ...(parsed.searchParams.get('ssl') === 'true' ? { ssl: {} } : {}) });
  const bounded = async (operation: Promise<any>, expire: () => void) => {
    let timer: ReturnType<typeof setTimeout>;
    try { return await Promise.race([operation, new Promise((_,reject) => { timer = setTimeout(() => { expire(); reject(new Error(`History SQL timeout after ${timeout} ms`)); }, timeout); })]); }
    finally { clearTimeout(timer!); }
  };
  return boundedHistoryConnection(TiDbConnection.fromPool({
    async getConnection() {
      let expired = false;
      const client = await bounded(pool.getConnection().then(client => { if (expired) { client.destroy(); throw new Error('History connection acquisition timed out'); } return client; }), () => { expired = true; });
      const query = (sql: string, values?: readonly unknown[]) => bounded(client.query(sql, values), () => client.destroy());
      return { query, execute: query, release: () => client.release() };
    },
    query: async (sql, values) => pool.query(sql, values as any), end: () => pool.end(),
  }), { limit, timeoutMs: timeout });
}

/** Host assembly chooses storage once. RunService never selects a backend or waits on this worker. */
export function createRuntimeHistory(options: { state: RuntimePersistence; namespace: string; config?: RuntimeHistoryConfig; store?: RuntimeHistoryStore; content?: RuntimeArchiveStore; onError?: (error: Error) => void }): {
  reader: RuntimeHistoryReader; worker?: RuntimeHistoryWorker; close(): Promise<void>;
} {
  if (!options.state.historyOutbox) return { reader: new PersistenceRuntimeHistoryReader(options.state), close: async () => {} };
  if (!options.store && !options.config) throw new Error('Redis Runtime requires history SQL configuration');
  // Reader and writer have independent pools; an expensive history read cannot consume worker capacity.
  const writer = options.store ?? new SqlRuntimeHistoryStore({ namespace: options.namespace, connect: () => connectRuntimeHistory(options.config!), content: options.content });
  const reader = options.store ?? new SqlRuntimeHistoryStore({ namespace: options.namespace, connect: () => connectRuntimeHistory(options.config!), content: options.content });
  const worker = new RuntimeHistoryWorker({ outbox: options.state.historyOutbox, state: options.state, sink: writer, namespace: options.namespace, ...options.config, onError: options.onError });
  return { reader, worker, close: async () => { await worker.close(); if (reader !== writer) await reader.close?.(); } };
}
