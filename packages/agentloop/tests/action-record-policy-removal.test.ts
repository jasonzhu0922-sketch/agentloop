import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { RuntimeActionRepository } from "../src/runtime/runtime-action-repository.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { createToolReceipt } from "../src/runtime/tool-output-protocol.ts";
import { toolEventReceipt } from "../src/runtime/tool-event-outcome.ts";
import { runtimeRecordSchema } from "../src/storage/runtime-record-schema.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

test("legacy SQL Action classification migrates to audit metadata without blocking current work", async t => {
  const root = await mkdtemp(join(tmpdir(), "action-record-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "runtime.sqlite");
  let database = new AppDatabase(file); await database.ready();
  await database.prepare("INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,created_at) VALUES('run','owner',0,0,'running','correct input',1)").run();
  const actions = new RuntimeActionRepository(database);
  await assert.rejects(actions.execute({ runId: "run", kind: "tool_call", deadlineMs: 1000,
    metadata: { toolName: "query", original: "preserved" } }, async () => { throw Error("old failure"); }));
  await database.exec("ALTER TABLE runtime_actions ADD COLUMN replay_policy TEXT NOT NULL DEFAULT 'unsafe'");
  await database.exec("ALTER TABLE runtime_actions ADD COLUMN effect_state TEXT NOT NULL DEFAULT 'unknown'");
  const events = await database.prepare("SELECT * FROM run_events ORDER BY seq").all();
  await database.close(); database = new AppDatabase(file); await database.ready();
  t.after(() => database.close());
  const columns = await database.prepare("PRAGMA table_info(runtime_actions)").all<{ name: string }>();
  assert.equal(columns.some(column => ["effect_state", "replay_policy"].includes(column.name)), false);
  const restored = new RuntimeActionRepository(database);
  const [old] = await restored.list("run");
  assert.equal(old.state, "failed"); assert.equal(old.metadata.original, "preserved");
  assert.deepEqual(old.metadata.retiredActionPolicy, { replay_policy: "unsafe", effect_state: "unknown" });
  assert.deepEqual(await database.prepare("SELECT * FROM run_events ORDER BY seq").all(), events);
  assert.equal(await restored.execute({ runId: "run", kind: "tool_call", deadlineMs: 1000, metadata: { toolName: "query" } }, async () => 42), 42);
  await database.installActionRecordSchema();
  assert.equal((await restored.list("run")).length, 2);
});

test("63afd348: a returned MCP parameter error permits a corrected call and independently assessed delivery", async t => {
  const root = await mkdtemp(join(tmpdir(), "mcp-argument-correction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = new AppDatabase(":memory:"); t.after(() => database.close());
  const calls: any[] = []; let assessments = 0;
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), maxSteps: 10,
    compiledPlan: singleStepTestPlanner,
    tools: [{ name: "query_directory", description: "Read the approved directory", effect: "read", replaySafe: false,
      executionMode: "exclusive", inputSchema: { type: "object" }, parse: value => value,
      execute: async (_context, args: any) => {
        calls.push(args);
        return args.params ? { schema: "agentloop.mcpToolResult/v1", isError: false,
          raw: { structuredContent: { rows: [{ company: "A", account: "001" }], complete: true } } }
          : { schema: "agentloop.mcpToolResult/v1", isError: true,
            raw: { structuredContent: { code: "invalid_arguments", message: "arguments.params is required" } } };
      } }],
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      assert.ok(request.tools.some(tool => tool.name === "query_directory"), "a parameter error must not remove the tool");
      if (calls.length === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "bad", name: "query_directory", arguments: { period: "202610" } }] };
      if (calls.length === 1) {
        assert.match(JSON.stringify(request.messages), /invalid_arguments/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "corrected", name: "query_directory", arguments: { params: { period: "202610" } } }] };
      }
      assert.match(JSON.stringify(request.messages), /001/);
      return { content: "Company A has account 001.", finishReason: "stop", toolCalls: [] };
    } }),
    assessorFactory: () => ({ assess: async input => {
      assessments++; assert.match(JSON.stringify(input), /001/);
      return approvingTestAssessor().assess(input);
    } }),
  });
  const run = await runs.execute("owner", "Query the directory for October 2026 and report the company account.");
  assert.equal(run.status, "completed", run.output);
  assert.deepEqual(calls, [{ period: "202610" }, { params: { period: "202610" } }]);
  assert.equal(assessments, 1);
  const actions = (await new RuntimeActionRepository(database).list(run.id)).filter(action => action.kind === "tool_call");
  assert.deepEqual(actions.map(action => action.state), ["failed", "succeeded"]);
  assert.ok(actions.every(action => action.resultRef));
  const events = await runs.events("owner", run.id);
  assert.equal(events.some(event => event.type === "tool.rejected"), false);
  assert.equal(events.filter(event => event.type === "terminal.delivery_committed").length, 1);
});


test("current records and reconstructed receipts expose commit facts without legacy safety fields", () => {
  const input = { toolCallId: "call", toolName: "query", invocationStatus: "completed" as const,
    operation: { status: "failed" as const }, execution: { actionId: "action", attempt: 1, fence: 2,
      replayPolicy: "unsafe", effectState: "unknown" } };
  const receipt = createToolReceipt(input);
  assert.deepEqual(receipt.execution, { actionId: "action", attempt: 1, fence: 2 });
  const restored = toolEventReceipt("tool.completed", { toolCallId: "call", toolName: "query", result: "{}",
    operationStatus: "failed", toolReceipt: { ...receipt, execution: input.execution } });
  assert.deepEqual(restored.execution, receipt.execution);
  for (const field of ["effect_state", "replay_policy"]) assert.equal(Object.hasOwn(runtimeRecordSchema.runtime_actions.defaults, field), false);
});
