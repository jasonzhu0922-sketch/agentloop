import type { SqlConnection } from "./connection.ts";

/** One-way migration. Old classification remains audit metadata, never execution control. */
export async function removeActionPolicyColumns(database: SqlConnection): Promise<void> {
  const columns = database.dialect === "sqlite"
    ? (await database.prepare("PRAGMA table_info(runtime_actions)").all<{ name: string }>()).map(row => row.name)
    : (await database.prepare(`SELECT column_name FROM information_schema.columns
        WHERE table_schema = ${database.dialect === "tidb" ? "DATABASE()" : "current_schema()"}
          AND table_name = 'runtime_actions'`).all<{ column_name: string }>()).map(row => row.column_name);
  const retired = ["replay_policy", "effect_state"].filter(column => columns.includes(column));
  if (!retired.length) return;
  let offset = 0;
  for (;;) {
    const rows = await database.prepare(`SELECT id, metadata_json, ${retired.join(", ")}
      FROM runtime_actions ORDER BY id LIMIT 200 OFFSET ?`).all<Record<string, any>>(offset);
    for (const row of rows) {
      const metadata = JSON.parse(row.metadata_json);
      const retiredActionPolicy = { ...metadata.retiredActionPolicy, ...Object.fromEntries(retired.map(key => [key, row[key]])) };
      await database.prepare("UPDATE runtime_actions SET metadata_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...metadata, retiredActionPolicy }), row.id);
    }
    if (rows.length < 200) break;
    offset += rows.length;
  }
  for (const column of retired) await database.exec(`ALTER TABLE runtime_actions DROP COLUMN ${column}`);
}
