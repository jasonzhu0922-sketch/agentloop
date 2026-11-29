import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteConnection } from "../src/storage/sqlite-connection.ts";
import { SqlRuntimeHistoryStore } from "../src/storage/runtime-history.ts";
import { runtimeHistoryDialect } from "../src/storage/runtime-history-factory.ts";
import type { SqlConnection } from "../src/storage/connection.ts";
import type { RuntimeHistoryUpdate } from "../src/storage/runtime-history.ts";

const namespace = "test:{history-reopen}";
const owner = "owner";

test("history storage selects the configured TiDB or PostgreSQL dialect and rejects non-SQL URLs", () => {
  assert.equal(runtimeHistoryDialect("mysql://history@tidb:4000/runtime_history"), "tidb");
  assert.equal(runtimeHistoryDialect("tidb://history@tidb/runtime_history"), "tidb");
  assert.equal(runtimeHistoryDialect("postgresql://history@postgres:5432/runtime_history"), "postgres");
  assert.equal(runtimeHistoryDialect("postgres://history@postgres/runtime_history"), "postgres");
  for (const url of ["redis://redis/history", "postgresql://postgres", "not-a-url"]) {
    assert.throws(() => runtimeHistoryDialect(url), /TiDB or PostgreSQL|Invalid URL/);
  }
});

function conversation(id: string, time: number): RuntimeHistoryUpdate {
  return { kind: "conversations", objectId: id, version: 1, deleted: false, ownerId: owner,
    conversationId: id, runId: "", planId: "", updatedAt: time,
    payload: { id, title: id, owner_user_id: owner, created_at: time, updated_at: time } };
}

// Execute real persistence/query SQL; only the duplicate-index error is translated
// to the exact driver response observed on the configured TiDB server.
function connection(filename: string, duplicate: () => Error): SqlConnection {
  const db = new SqliteConnection(filename);
  return { dialect: db.dialect, prepare: sql => db.prepare(sql),
    transaction: operation => db.transaction(operation), close: () => db.close(),
    async exec(sql) {
      try { await db.exec(sql); }
      catch (error) {
        if (/^CREATE INDEX runtime_history_/.test(sql) && /already exists/.test(String(error))) throw duplicate();
        throw error;
      }
    } };
}

for (const [label, duplicate] of [
  ["TiDB driver response", () => Object.assign(new Error("index already exist runtime_history_owner"), { code: "ER_DUP_KEYNAME", errno: 1061, sqlState: "42000" })],
  ["numeric error without driver code", () => Object.assign(new Error("index already exist runtime_history_owner"), { errno: 1061 })],
  ["driver code without numeric error", () => Object.assign(new Error("index already exist runtime_history_owner"), { code: "ER_DUP_KEYNAME" })],
  ["SQLite duplicate index", () => new Error("index runtime_history_owner already exists")],
  ["MySQL duplicate index", () => new Error("Duplicate key name 'runtime_history_owner'")],
] as const) {
  test(`history accumulates across fresh stores with existing indexes: ${label}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "history-schema-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const filename = join(root, "history.sqlite");
    const open = () => new SqlRuntimeHistoryStore({ namespace, connect: async () => connection(filename, duplicate) });
    let store = open();
    try {
      await store.writeBatch(namespace, [conversation("old", 1)]);
      await store.close(); store = open();
      assert.deepEqual((await store.listConversations(owner)).conversations.map(row => row.id), ["old"]);
      await store.writeBatch(namespace, [conversation("new", 2)]);
      await store.close(); store = open();
      const first = await store.listConversations(owner, { limit: 1 });
      assert.deepEqual(first.conversations.map(row => row.id), ["new"]);
      assert.equal(first.hasMore, true);
      const second = await store.listConversations(owner, { limit: 1, cursor: first.nextCursor });
      assert.deepEqual(second.conversations.map(row => row.id), ["old"]);
      assert.equal(second.hasMore, false);
      assert.deepEqual((await store.listConversations("other-owner")).conversations, []);
    } finally { await store.close(); }
  });
}

test("history initialization propagates other DDL errors and retries on the next request", async () => {
  const denied = Object.assign(new Error("CREATE INDEX denied"), { code: "ER_TABLEACCESS_DENIED_ERROR", errno: 1142 });
  let failure: Error | undefined = denied, connects = 0, closes = 0;
  const store = new SqlRuntimeHistoryStore({ namespace, connect: async () => {
    connects++;
    return { dialect: "tidb", async exec(sql: string) { if (sql.startsWith("CREATE INDEX") && failure) throw failure; },
      prepare: () => ({ async all() { return []; } }), async close() { closes++; },
    } as unknown as SqlConnection;
  } });
  try {
    await assert.rejects(store.listConversations(owner), error => error === denied);
    assert.equal(closes, 1);
    failure = undefined;
    assert.deepEqual((await store.listConversations(owner)).conversations, []);
    assert.equal(connects, 2);
  } finally { await store.close(); }
});

test("offline baseline recovery cannot block the first normal versioned update", async () => {
  const store = new SqlRuntimeHistoryStore({ namespace, connect: async () => new SqliteConnection(":memory:") });
  try {
    await store.writeBatch(namespace, [{ ...conversation("old", 1), version: 0 }]);
    const next = conversation("old", 2);
    next.payload.title = "updated";
    await store.writeBatch(namespace, [next]);
    const row = (await store.listConversations(owner)).conversations[0];
    assert.equal(row.historyVersion, 1);
    assert.equal(row.title, "updated");
  } finally { await store.close(); }
});
