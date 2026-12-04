import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";

const grant = createCapabilityGrant({ actorUserId: "owner", runId: "read-preservation", planId: "plan", stepId: "step", depth: 0,
  allowedToolNames: ["computer_read_file", "read_result"], allowedSkillIds: [] });

test("large row selections form exact contiguous pages instead of an omitted full window", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "json-pages-"));
  try {
    const rows = Array.from({ length: 135 }, (_, id) => ({ id: `00${id}`, name: "实际对象😀", detail: "完整描述".repeat(100), n: 0, nullable: null, flag: false }));
    await fs.writeFile(join(root, "records.json"), JSON.stringify({ rows }));
    const tools = new ToolRegistry(createComputerTools(new ComputerExecutor(root))).materialize(grant);
    const observed: unknown[] = [];
    let args: any = { path: "records.json", select: { kind: "json", queries: [{ pointer: "/rows", itemCount: 135 }] } };
    let first: any;
    while (args !== null) {
      const prepared = tools.prepare({ id: "page", name: "computer_read_file", arguments: args });
      const receipt = await prepared.execute({ grant }) as any;
      first ??= receipt;
      const q = receipt.queries[0];
      assert.equal(q.offset, observed.length);
      assert.ok(q.value.length > 0);
      assert.ok(JSON.stringify(q.value).length <= 8_000);
      assert.equal(q.returned, q.value.length);
      observed.push(...q.value);
      args = q.nextRead?.arguments ?? null;
    }
    assert.ok(first.queries[0].returned < 135);
    assert.equal(first.queries[0].complete, false);
    assert.deepEqual(observed, rows);
    await fs.writeFile(join(root, "records.json"), '{"rows":[]}');
    const stale = tools.prepare({ id: "stale", name: "computer_read_file", arguments: first.queries[0].nextRead.arguments });
    await assert.rejects(() => stale.execute({ grant }), /version changed/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("one oversized record still advances and its complete original values are stored", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "json-large-row-"));
  try {
    const row = { long: "说明😀".repeat(10_000), nested: { a: { b: { c: { value: 0 } } } } };
    await fs.writeFile(join(root, "records.json"), JSON.stringify({ rows: [row, { next: true }] }));
    const tools = new ToolRegistry(createComputerTools(new ComputerExecutor(root))).materialize(grant);
    const prepared = tools.prepare({ id: "large", name: "computer_read_file", arguments: { path: "records.json", select: { kind: "json", queries: [{ pointer: "/rows" }] } } });
    const receipt = await prepared.execute({ grant }) as any;
    assert.deepEqual(receipt.queries[0].value, [row]);
    assert.equal(receipt.queries[0].nextOffset, 1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("root Result retains deep leaves across first model projection and later read_result", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "json-exact-result-"));
  try {
    const plan = { context_id: "ctx_exact", time_bindings: [], n: 0, flag: false, nullable: null };
    const document = { padding: "填充".repeat(20_000), decision: { execute: { request: { query_plan: plan } } },
      keys: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key${i}`, i])), rows: Array.from({ length: 60 }, (_, i) => i) };
    await fs.writeFile(join(root, "context.json"), JSON.stringify(document));
    const values = new Map<string, any>();
    const reader = createResultTool({ readAuthorized: async (input: any) => values.get(input.resultId) } as any);
    let turns = 0;
    let ref: any;
    const output = await runAgentLoop({ runId: grant.runId, grant, input: "Read the selected context", systemPrompt: "Read exact values.",
      maxSteps: 3, tools: new ToolRegistry([...createComputerTools(new ComputerExecutor(root)), reader]),
      actionTracker: { async executeToolCall(input, operation) {
        const value = await operation();
        if (!input.publishesRuntimeResult) return { value };
        ref = { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-0000-0000-000000000789" };
        values.set(ref.resultId, { ref, kind: "tool", producer: {}, payload: { content: JSON.stringify(value), contentFormat: "json" } });
        return { value, resultRef: ref };
      } },
      model: { limits: { contextWindowTokens: 128_000, maxOutputTokens: 4096 }, async complete(input) {
        turns++;
        if (turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "root", name: "computer_read_file",
          arguments: { path: "context.json", select: { kind: "json", queries: [{ pointer: "" }] } } }] };
        const message = input.messages.filter(m => m.role === "tool").at(-1)!;
        const receipt = JSON.parse(message.content.split("\n\n")[0]!);
        if (turns === 2) {
          assert.equal(receipt.queries[0].valueOmitted, true);
          assert.equal(receipt.queries[0].sourceComplete, true);
          const stored = JSON.parse(values.get(ref.resultId).payload.content);
          assert.deepEqual(stored.queries[0].value, document);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "leaf", name: "read_result",
            arguments: { resultId: ref.resultId, pointer: "/queries/0/value/decision/execute/request/query_plan" } }] };
        }
        assert.deepEqual(receipt.value, plan);
        return { content: "Exact context consumed.", finishReason: "stop", toolCalls: [] };
      } },
    });
    assert.equal(turns, 3);
    assert.equal(output.output, "Exact context consumed.");
    assert.equal(values.size, 1, "continuation does not publish another Result");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
