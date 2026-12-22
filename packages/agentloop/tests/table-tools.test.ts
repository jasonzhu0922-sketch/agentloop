import { registeredTestTools } from "./registered-runtime-tools.ts";
import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { workspaceInputs } from "../src/runtime/workspace-inputs.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { deriveWorkProductObservations } from "../src/runtime/work-product-observations.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { createStepExecutionBinding, } from "../src/planning/step-execution-binding.ts";
import { admittedEvidenceKindsForCommittedResult, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";

async function fixture(document: unknown, fn: (read: (name: string, args: unknown) => Promise<any>, root: string) => Promise<void>) {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-neutral-tables-"));
  try {
    await fs.writeFile(join(root, "input.json"), JSON.stringify(document));
    const tools = createComputerTools(new ComputerExecutor(root));
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "tables", planId: "p", stepId: "s", depth: 0, workspaceRoot: root,
      allowedToolNames: tools.map(t => t.name), allowedSkillIds: [] });
    const registry = new ToolRegistry(tools);
    let inputs: ReturnType<typeof workspaceInputs> = [];
    await fn(async (name, args) => {
      const value = await registry.materialize(grant, { workspaceInputs: inputs })
        .prepare({ id: "call", name, arguments: args }).execute({ grant });
      if (name === "computer_read_file") inputs = workspaceInputs([{ toolName: name, toolCallId: "call", isError: false,
        invocationStatus: "completed", operationStatus: "succeeded", result: JSON.stringify(value) }], grant, n => registry.getTool(n));
      if (name === "computer_read_file" && inputs.length) {
        const schema = registry.materialize(grant, { workspaceInputs: inputs }).definitions.find(t => t.name === "computer_compute_table")?.inputSchema as any;
        return { ...value as object, choices: schema?.properties.tableIds?.items.enum };
      }
      return value;
    }, root);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}
const inspect = (run: (n: string, a: unknown) => Promise<any>, extra = {}) =>
  run("computer_read_file", { path: "input.json", select: { kind: "tables", ...extra } });
const compute = (run: (n: string, a: unknown) => Promise<any>, p: any, indexes: number[], queries: unknown[]) =>
  run("computer_compute_table", { ...(p.tableCount === 1 ? {} : { tableIds: indexes.map(i => p.choices[i]) }), queries });
const column = { schema: "agentloop.tableData/v1", tables: [
  { name: "A", columns: ["x", "g"], records: [{ x: 2, g: "a" }, { x: 4, g: "b" }] },
  { name: "B", columns: ["x", "g"], records: [{ x: 100, g: "a" }] },
] };

test("inspection returns neutral references and samples without aggregate statistics; compute never selects tables implicitly", async () => {
  await fixture(column, async run => {
    const p = await inspect(run);
    assert.equal(p.tableCount, 2);
    assert.deepEqual(p.tables[0].fields, [{ name: "x", types: ["number"] }, { name: "g", types: ["string"] }]);
    assert.deepEqual(p.tables[0].sampleRecords[0].value, { x: 2, g: "a" });
    for (const t of p.tables) for (const key of ["sum", "mean", "numericFields", "textSamples"]) assert.equal(t[key], undefined);
    await assert.rejects(() => run("computer_compute_table", { queries: [{ operation: "sum", field: "x" }] }), /tableIds/);
    const a = await compute(run, p, [0], [{ operation: "sum", field: "x" }]);
    assert.equal(a.results[0].value, 6);
    const both = await compute(run, p, [0, 1], [{ operation: "sum", field: "x" }]);
    assert.equal(both.results[0].value, 106, "combination is authorized only by the explicit selected arrays");
    assert.equal(both.coverage.input.tables.length, 2);
    assert.equal(both.evidenceReceipt.evidenceKinds.satisfied.includes("structured_extraction_artifact"), false);
  });
});

test("inspection catalog continuation preserves version and does not attest omitted tables", async () => {
  await fixture(column, async (run, root) => {
    const first = await inspect(run, { tableCount: 1 });
    assert.equal(first.coverage.input.complete, true);
    assert.equal(first.coverage.returned.complete, false);
    assert.equal(first.evidenceReceipt.evidenceKinds.satisfied.includes("table_coverage"), false);
    const next = first.nextRead;
    assert.equal(next.arguments.expectedSha256, first.source.sha256);
    const second = await run(next.name, next.arguments);
    assert.equal(second.tables[0].name, "B");
    assert.equal(second.nextRead, null);
    assert.equal(second.coverage.returned.complete, false, "the last page alone is not the complete catalog");
    await fs.writeFile(join(root, "input.json"), "[]");
    await assert.rejects(() => run(next.name, next.arguments), /version changed/);
  });
});

test("generic nested arrays and wrapped records share exact source selectors and escaped JSON keys", async () => {
  await fixture({ "data/items": { records: [{ payload: { "x ": 7 } }, { payload: { "x ": 9 } }] } }, async run => {
    await assert.rejects(() => inspect(run), /Supply tables/);
    const p = await inspect(run, { tables: [{ pointer: "/data~1items/records", valuePointer: "/payload", itemOffset: 1, itemCount: 1 }] });
    assert.equal(p.tables[0].selectedRecordCount, 1);
    const r = await compute(run, p, [0], [{ operation: "sum", field: "x " }]);
    assert.equal(r.results[0].value, 9);
    assert.equal(r.coverage.input.tables[0].itemOffset, 1);
    await assert.rejects(() => compute(run, p, [0], [{ operation: "sum", field: "x" }]), /absent/);
  });
});

test("numeric exclusions, null, missing, zero and empty input keep distinct calculation semantics", async () => {
  await fixture([{ x: 0, g: null }, { x: null, g: "" }, { x: "4" }, { g: false }], async run => {
    const p = await inspect(run);
    const r = await compute(run, p, [0], [
      { operation: "count_rows" }, { operation: "count_non_null", field: "x" }, { operation: "sum", field: "x" },
      { operation: "count_rows", groupBy: "g" }, { operation: "count_rows", where: [{ field: "g", equals: null }] },
    ]);
    assert.deepEqual(r.results.slice(0, 3).map((r: any) => r.value), [4, 2, 0]);
    assert.equal(r.results[2].nullCount, 1); assert.equal(r.results[2].missingCount, 1); assert.equal(r.results[2].nonNumericCount, 1);
    assert.equal(r.results[3].groups.length, 4, "missing, null, empty and false groups all survive");
    assert.equal(r.results[4].value, 1, "null filter does not match missing fields");
    assert.match(r.caveats.join(" "), /non-numeric/);
  });
  await fixture({ schema: "agentloop.tableData/v1", tables: [{ columns: ["x"], records: [] }] }, async run => {
    const p = await inspect(run), r = await compute(run, p, [0], [{ operation: "sum", field: "x" }, { operation: "count_rows" }]);
    assert.equal(r.results[0].value, null); assert.equal(r.results[1].value, 0);
  });
});

test("row count and distinct scalar count have explicit units including zero, false and repeated values", async () => {
  await fixture([{ id: 0 }, { id: 0 }, { id: "0" }, { id: false }, { id: null }, {}], async run => {
    const p = await inspect(run);
    const r = await compute(run, p, [0], [{ operation: "count_non_null", field: "id" }, { operation: "count_distinct", field: "id" }]);
    assert.deepEqual(r.results.map((x: any) => [x.value, x.unit, x.distinctNonNullCount, x.recordCount]),
      [[4, "rows_with_non_null_field", 3, 6], [3, "distinct_non_null_values", 3, 6]]);
  });
});

test("grouped distinct counts preserve the overall filtered population and overlapping membership", async () => {
  await fixture([{ id: 0, g: "A" }, { id: 0, g: "B" }, { id: 1, g: "B" }, { id: 1, g: "B" }], async run => {
    const p = await inspect(run);
    const r = await compute(run, p, [0], [{ operation: "count_distinct", field: "id", groupBy: "g", maxGroups: 1 }]);
    assert.equal(r.results[0].acrossAllGroups.value, 2);
    assert.equal(r.results[0].acrossAllGroups.recordCount, 4);
    assert.equal(r.results[0].groups[0].value, 2);
    assert.equal(r.results[0].returnedComplete, false);
    assert.match(r.caveats.join(" "), /overlap/);
    await assert.rejects(() => compute(run, p, [0], [{ operation: "count" }]), /operation/);
    await assert.rejects(() => compute(run, p, [0], [{ operation: "count_rows" },
      { operation: "count_rows", field: "id", groupBy: "g", where: [{ field: "x", equals: 0 }] }]),
      /queries\[1\]\.field: count_rows takes no field.*preserve groupBy and where/);
  });
});

test("grouped means retain the full valid denominator and exclusions independently of displayed groups", async () => {
  await fixture([{ g: "a", x: 0 }, { g: "a", x: null }, { g: "b", x: 6 }, { g: "b", x: 9 }, { g: "c" }, { g: "d", x: "-" }], async run => {
    const p = await inspect(run);
    const r = await compute(run, p, [0], [{ operation: "average", groupBy: "g", field: "x", maxGroups: 1 }]);
    assert.deepEqual(r.results[0].acrossAllGroups, { value: 5, sum: 15, recordCount: 6, numericValueCount: 3, missingCount: 1, nullCount: 1, nonNumericCount: 1 });
  });
});

test("groups absent from a filtered comparison are separate from zero, null and unreturned groups", async () => {
  await fixture([{ g: "A", m: 1, v: 0 }, { g: "B", m: 1, v: null }, { g: "C", m: 2, v: 3 }], async run => {
    const p = await inspect(run);
    const r = await compute(run, p, [0], [{ operation: "average", field: "v", groupBy: "g", where: [{ field: "m", equals: 1 }] }]);
    assert.deepEqual(r.results[0].groups.map((g: any) => g.value), [0, null]);
    assert.deepEqual(r.results[0].groupsWithoutMatchingRows, { count: 1, sample: [{ group: "C", valueState: "present" }], complete: true });
    assert.equal(r.results[0].returnedComplete, true);
    assert.equal(r.results[0].matchedRecordCount, 2);
  });
});

test("all operations support explicit groups without rounding or losing null groups", async () => {
  await fixture([{ x: 0.00000012, g: "a" }, { x: 0.00000023, g: "a" }, { x: null, g: "b" }], async run => {
    const p = await inspect(run);
    const r = await compute(run, p, [0], ["sum", "average", "min", "max"].map(operation => ({ operation, field: "x", groupBy: "g" })));
    assert.equal(r.results[0].groups[0].value, 0.00000012 + 0.00000023);
    assert.equal(r.results[1].groups[0].value, (0.00000012 + 0.00000023) / 2);
    assert.equal(r.results[2].groups[0].value, 0.00000012);
    assert.equal(r.results[3].groups[0].value, 0.00000023);
    assert.ok(r.results.every((v: any) => v.groups[1].value === null));
  });
});

test("partial inputs and partial returned groups cannot be confused with processing completion", async () => {
  await fixture({ schema: "agentloop.tableData/v1", truncated: true, tables: [{ columns: ["g"], records: [{ g: "a" }, { g: "b" }, { g: "c" }] }] }, async (run, root) => {
    const p = await inspect(run), r = await compute(run, p, [0], [{ operation: "count_rows", groupBy: "g", maxGroups: 1 }]);
    assert.equal(r.coverage.input.complete, false); assert.equal(r.coverage.processing.complete, true); assert.equal(r.coverage.returned.complete, false);
    assert.equal(r.evidenceReceipt.evidenceKinds.satisfied.includes("table_coverage"), false);
    const text = await fs.readFile(join(root, r.resultArtifact.path), "utf8");
    assert.equal(createHash("sha256").update(text).digest("hex"), r.resultArtifact.sha256);
    const full = JSON.parse(text);
    assert.equal(full.results[0].groups.length, 3); assert.equal(full.coverage.returned.complete, true);
    assert.equal(full.coverage.input.complete, false); assert.doesNotMatch(full.caveats.join(" "), /Only 1|increase maxGroups/);
    assert.equal(r.resultRef, undefined, "file reference cannot shadow Runtime ResultRef");
  });
});

test("parameter, version and scope errors fail before producing computation output", async () => {
  const tools = createComputerTools(new ComputerExecutor(tmpdir())), reader = tools.find(t => t.name === "computer_read_file")!, calc = tools.find(t => t.name === "computer_compute_table")!;
  assert.equal(tools.some(t => ["computer_inspect_table", "computer_summarize_table_artifact", "computer_aggregate_table_artifact"].includes(t.name)), false);
  const source = { path: "input.json", sha256: "a".repeat(64) }, tables = [{ pointer: "" }];
  assert.throws(() => calc.parse({ source, tables, queries: [{ operation: "count_rows" }] }), /committed table/);
  for (const invalid of [[{ pointer: "" }, { pointer: "", itemOffset: 1, itemCount: 2 }], [{ pointer: "/bad~2key" }]])
    assert.throws(() => reader.parse({ path: source.path, select: { kind: "tables", tables: invalid } }));
  assert.throws(() => reader.parse({ path: source.path, select: { kind: "tables", queries: [] } }), /not allowed/);
  await fixture(column, async (run, root) => {
    await assert.rejects(() => run("computer_read_file", { path: "../outside.json", select: { kind: "tables" } }), /escape|outside|relative/);
    await assert.rejects(() => inspect(run, { tables: [{ pointer: "/tables/0/records", itemOffset: 99 }] }), /exceeds/);
    const p = await inspect(run);
    for (const invalid of [{ operation: "sum" }, { operation: "count_rows", order: "asc" }, { operation: "count_rows", unused: true }])
      await assert.rejects(() => compute(run, p, [0], [invalid]));
    await assert.rejects(() => run("computer_compute_table", { source, tables, queries: [{ operation: "count_rows" }] }), /not allowed/);
    await fs.writeFile(join(root, "input.json"), "[]");
    await assert.rejects(() => compute(run, p, [0], [{ operation: "count_rows" }]), /version changed/);
  });
});

test("new observations preserve scope, exact small values, Runtime identity and resultArtifact through projection", async () => {
  await fixture(column, async run => {
    const p = await inspect(run), r = await compute(run, p, [0], [{ operation: "sum", field: "x" }]);
    const runtime = createRuntimeResult({ kind: "tool", producer: { runId: "tables", toolName: "computer_compute_table" }, value: r, publication: { status: "committed" } });
    const context = new ContextAssembler({ runId: "tables", systemPrompt: "Use exact observations", runtimeContext: { phase: "execution", content: "state" },
      model: { limits: { contextWindowTokens: 64000, maxOutputTokens: 4096 }, complete: async () => { throw Error("No compaction expected"); } } });
    context.setPromptProjectionPolicy({ schema: "agentloop.promptProjectionPolicy/v1", policyId: "table", mode: "custom", instruction: "bound", adaptive: false, largeToolResultProjectionCharacters: 128, largeToolResultPreviewCharacters: 32 });
    const content = JSON.stringify({ ...r, resultRef: runtime.ref });
    const assembly = await context.assemble([
      { role: "assistant", content: "", toolCalls: [{ id: "compute", name: "computer_compute_table", arguments: {} }] },
      { role: "tool", toolCallId: "compute", name: "computer_compute_table", content, isError: false },
      { role: "assistant", content: "Read other metadata", toolCalls: [{ id: "other", name: "inspect", arguments: {} }] },
      { role: "tool", toolCallId: "other", name: "inspect", content: "ok", isError: false },
    ], []);
    const projected = JSON.parse(assembly.messages.find(m => m.role === "tool" && m.toolCallId === "compute")!.content.split("\n\n")[0]);
    assert.deepEqual(projected.resultRef, runtime.ref); assert.deepEqual(projected.resultArtifact, r.resultArtifact);
    assert.equal(projected.results[0].value, 6); assert.deepEqual(projected.coverage, r.coverage);
  });
});

test("admitted capability and receipts establish coverage independently of former tool names and output schemas", async () => {
  const names = ["computer_compute_table"], capabilities = planningCapabilitiesFromTools(registeredTestTools(names));
  const binding = createStepExecutionBinding({ step: { requiredCapabilities: ["workspace_table_computation"], skillIds: [] } as any,
    availableToolNames: new Set(names), availableTools: registeredTestTools(new Set(names)), availableCapabilities: capabilities, evidenceContract: { requiredKinds: ["table_coverage"], caveatPolicy: "none" } });
  assert.deepEqual(binding.resolvedToolNames, names); assert.equal(binding.sideEffect, "workspace_write"); assert.ok(binding.sourceKinds.includes("workspace_file"));
  await fixture(column, async run => {
    const p = await inspect(run), r = await compute(run, p, [0], [{ operation: "count_rows" }]);
    const policy = runtimeStepToolProgressPolicy(["table_coverage"], { evidenceProducers: binding.evidenceProducers });
    const kinds = admittedEvidenceKindsForCommittedResult({ policy, evidence: { toolCallId: "c", toolName: names[0], result: JSON.stringify(r), isError: false } });
    assert.ok(kinds.includes("table_coverage"));
  });
});

test("omitted computation groups continue by copied file call, preserving complete materialized evidence", async () => {
  await fixture([{ g: "a" }, { g: "b" }, { g: "c" }], async run => {
    const p = await inspect(run), r = await compute(run, p, [0], [{ operation: "count_rows", groupBy: "g", maxGroups: 1 }]);
    assert.equal(r.coverage.processing.complete, true); assert.equal(r.coverage.returned.complete, false);
    const next = r.results[0].nextRead;
    const remaining = await run(next.name, next.arguments);
    assert.deepEqual([...r.results[0].groups, ...remaining.queries[0].value].map((v: any) => v.group), ["a", "b", "c"]);
    assert.equal(remaining.queries[0].nextRead, null);
    assert.ok(r.evidenceReceipt.evidenceKinds.satisfied.includes("table_coverage"));
  });
});

test("wide field keys are kept exact or explicitly omitted and oversized values remain recoverable", async () => {
  const row = Object.fromEntries(Array.from({ length: 90 }, (_, n) => ["field_" + n + "x".repeat(512), "v".repeat(4000)]));
  await fixture([row], async run => {
    const p = await inspect(run);
    assert.equal(p.tables[0].fieldCount, 90); assert.equal(p.tables[0].fieldsComplete, false);
    assert.ok(p.tables[0].fields.every((f: any) => Object.hasOwn(row, f.name)));
    assert.ok(JSON.stringify(p.tables).length < 12500);
    assert.equal(p.nextRead, null);
    assert.equal(p.tables[0].sampleRecords[0]?.complete ?? false, false);
  });
});

test("explicit extraction records use the same business row as discovery, including sparse and empty fields", async () => {
  const pointer = "/files/0/sheets/0/records";
  await fixture({ schema: "agentloop.visibleTableExtraction/v1", files: [{ sheets: [{
    columns: ["team", "score", "empty"], records: [
      { row: 2, values: { team: "A", score: 0 } }, { row: 3, values: { team: "B", score: 80 } },
      { row: 4, values: { team: "A", score: null } }, { row: 5, values: { team: "A" } },
    ],
  }] }] }, async run => {
    const found = await inspect(run), selected = await inspect(run, { tables: [{ pointer }] });
    assert.deepEqual(selected.tables, found.tables);
    assert.deepEqual(selected.tables[0].fields.map((f: any) => f.name), ["team", "score", "empty"]);
    const result = await compute(run, selected, [0], [
      { operation: "average", field: "score", groupBy: "team" }, { operation: "average", field: "empty" },
    ]);
    assert.deepEqual(result.results[0].groups.map((x: any) => [x.group, x.value, x.nullCount, x.missingCount]),
      [["B", 80, 0, 0], ["A", 0, 1, 1]]);
    assert.equal(result.results[1].missingCount, 4);
    await assert.rejects(() => inspect(run, { tables: [{ pointer, valuePointer: "/value/values" }] }), /valuePointer/);
  });
});

test("extraction adapter preserves root, file and sheet truncation without assuming a generic dataset format", async () => {
  await fixture({ schema: "agentloop.visibleTableExtraction/v1", truncated: false, files: [{ path: "x.csv", truncated: true, sheets: [
    { name: "x", recordCount: 2, columns: [{ name: "x" }], records: [{ values: { x: 1 } }] },
  ] }] }, async run => {
    const p = await inspect(run);
    assert.equal(p.tables[0].inputComplete, false);
    const r = await compute(run, p, [0], [{ operation: "sum", field: "x" }]);
    assert.equal(r.results[0].value, 1); assert.equal(r.coverage.input.complete, false);
    assert.equal(r.evidenceReceipt.evidenceKinds.satisfied.includes("table_coverage"), false);
  });
});

test("ordinary execution consumes inspection, performs selected computation and receives exact values at the next turn", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-table-loop-"));
  try {
    await fs.writeFile(join(root, "input.json"), JSON.stringify(column));
    const tools = createComputerTools(new ComputerExecutor(root)), toolNames = tools.map(t => t.name);
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "table-loop", planId: "p", stepId: "s", depth: 0, workspaceRoot: root,
      allowedToolNames: toolNames, allowedSkillIds: [] });
    let turns = 0;
    const result = await runAgentLoop({ runId: grant.runId, input: "Calculate x in the first table", systemPrompt: "Use exact observations", grant,
      tools: new ToolRegistry(tools), maxSteps: 5,
      model: { limits: { contextWindowTokens: 64000, maxOutputTokens: 4096 }, complete: async request => {
        turns++;
        const observed = (name: string): any => {
          const message = request.messages.find(m => m.role === "tool" && m.name === name);
          assert.ok(message); return JSON.parse(message.content.split("\n\n")[0]);
        };
        if (turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "inspect-table", name: "computer_read_file", arguments: { path: "input.json", select: { kind: "tables" } } }] };
        if (turns === 2) {
          const p = observed("computer_read_file");
          assert.equal(p.tables[0].numericFields, undefined);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "compute-table", name: "computer_compute_table", arguments: {
            tableIds: [(request.tools.find(t => t.name === "computer_compute_table")!.inputSchema as any).properties.tableIds.items.enum[0]], queries: [{ operation: "sum", field: "x" }],
          } }] };
        }
        const r = observed("computer_compute_table");
        assert.equal(r.results[0].value, 6); assert.equal(r.coverage.processing.processedRecords, 2);
        assert.ok(r.resultArtifact.path); assert.equal(r.coverage.input.tables.length, 1);
        return { content: "First table x sum: 6", finishReason: "stop", toolCalls: [] };
      } },
    });
    assert.equal(result.output, "First table x sum: 6"); assert.equal(turns, 3);
    assert.equal(result.toolEvidence.filter((e: any) => !e.isError).length, 2);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("table operations observe exact source/output file versions without asserting delivery or acceptance", async () => {
  await fixture(column, async run => {
    const p = await inspect(run), r = await compute(run, p, [0], [{ operation: "count_rows" }]);
    const state = deriveWorkProductObservations({ runId: "tables", workspaceId: "workspace", events: [{ runId: "tables", workspaceId: "workspace", seq: 1,
      evidence: { toolCallId: "compute", toolName: "computer_compute_table", result: JSON.stringify(r), isError: false } }] });
    assert.equal(state.objects.length, 2);
    assert.equal(state.objects.find(o => o.path === "input.json")?.versions[0].sha256, p.source.sha256);
    assert.equal(state.objects.find(o => o.path === r.resultArtifact.path)?.versions[0].sha256, r.resultArtifact.sha256);
    assert.ok(state.objects.every(o => o.checks.length === 0));
    const untrusted = deriveWorkProductObservations({ runId: "tables", workspaceId: "workspace", events: [{ runId: "tables", workspaceId: "workspace", seq: 1,
      evidence: { toolCallId: "other", toolName: "unrelated", result: JSON.stringify(r), isError: false } }] });
    assert.equal(untrusted.objects.length, 0);
  });
});

test("arbitrary JSON business fields never become upstream completeness or schema declarations", async () => {
  await fixture({ complete: false, truncated: true, caveats: ["business text"], columns: ["invented"], recordCount: 999,
    rows: [{ x: 1 }] }, async run => {
    const p = await inspect(run, { tables: [{ pointer: "/rows" }] });
    assert.deepEqual(p.tables[0].fields.map((f: any) => f.name), ["x"]);
    assert.equal(p.coverage.input.complete, true, "completeness means the explicit stored array only");
    assert.deepEqual(p.caveats, []);
    const r = await compute(run, p, [0], [{ operation: "sum", field: "x" }]);
    assert.equal(r.results[0].value, 1);
    await assert.rejects(() => compute(run, p, [0], [{ operation: "count_non_null", field: "invented" }]), /absent/);
  });
});

test("bound computations distinguish a changed filter, selection and source version from a repeated observation", async () => {
  await fixture([{ x: 1 }, { x: 2 }], async (run, root) => {
    const observe = async (equals: number, offset = 0) => {
      const p = await inspect(run, { tables: [{ pointer: "", itemOffset: offset }] });
      const result = await compute(run, p, [0], [{ operation: "count_rows", where: [{ field: "x", equals }] }]);
      assert.equal(result.runtimeObservation.integrity, "verified");
      return result.runtimeObservation;
    };
    const prior = await observe(1);
    assert.equal((await observe(1)).signature, prior.signature);
    assert.notEqual((await observe(2)).requestKey, prior.requestKey);
    assert.notEqual((await observe(1, 1)).requestKey, prior.requestKey);
    await fs.writeFile(join(root, "input.json"), JSON.stringify([{ x: 1 }, { x: 3 }]));
    assert.notEqual((await observe(1)).requestKey, prior.requestKey);
  });
});

test("a verified repeat requests synthesis while a new selection stays admitted on the same bound source", async () => {
  await fixture([{ x: 2 }, { x: 3 }], async (_, root) => {
    const tools = createComputerTools(new ComputerExecutor(root));
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "repeat", planId: "p", stepId: "s", depth: 0, workspaceRoot: root,
      allowedToolNames: ["computer_read_file", "computer_compute_table"], allowedSkillIds: [] });
    const synthesis: unknown[] = [];
    let turn = 0;
    const result = await runAgentLoop({ runId: grant.runId, grant, input: "Sum then filter", systemPrompt: "Use exact results",
      tools: new ToolRegistry(tools), maxSteps: 8,
      deliveryTargets: [{ targetId: "answer", purpose: "audit", surface: "conversation", kind: "text",
        expectedCount: 1, terminalRequired: true, status: "open", ownerStepIds: ["s"] }],
      actionTracker: { executeToolCall: async (_input, operation) => ({ value: await operation(),
        resultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_0000000" + turn + "-1111-4111-8111-111111111111" } }) },
      emit(event) {
        if (event.type === "runtime.observation_synthesis_requested") synthesis.push(event.data.basis);
      },
      model: { limits: { contextWindowTokens: 64000, maxOutputTokens: 4096 }, complete: async request => {
        turn++;
        if (turn === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
          { id: "inspect", name: "computer_read_file", arguments: { path: "input.json", select: { kind: "tables" } } }] };
        if (turn >= 5) return { content: "Total 5, filtered 2", finishReason: "stop", toolCalls: [] };
        assert.ok(request.tools.some(t => t.name === "computer_compute_table"));
        const query = { operation: "sum", field: "x", ...(turn === 4 ? { where: [{ field: "x", equals: 2 }] } : {}) };
        return { content: "", finishReason: "tool_calls", toolCalls: [
          { id: "query-" + turn, name: "computer_compute_table", arguments: { queries: [query] } }] };
      } },
    });
    assert.deepEqual(synthesis, ["verified_observation"]);
    assert.deepEqual(result.toolEvidence.filter(e => e.toolName === "computer_compute_table").map(e =>
      JSON.parse(e.result).results[0].value), [5, 5, 2]);
    assert.equal(result.toolEvidence.some(e => e.isError), false);
  });
});

test("sparse multi-field groups preserve observed scope and report empty numeric populations without division or min errors", async () => {
  await fixture({ schema: "agentloop.tableData/v1", tables: [{ records: [
    { team: "A", month: 7, score: 80, grade: "high" }, { team: "A", month: 7, score: 90, grade: "high" },
    { team: "A", month: 8, score: null, grade: "low" }, { team: "B", month: 9, grade: "low" },
    { team: "B", month: 10, score: 85, grade: "low" },
  ] }] }, async run => {
    const p = await inspect(run);
    const result = await compute(run, p, [0], ["count_rows", "average", "min"].map(operation => ({ operation,
      ...(operation === "count_rows" ? {} : { field: "score" }), groupBy: ["team", "month"] })));
    for (const query of result.results) {
      assert.equal(query.groupCount, 4, "do not create empty Cartesian team/month pairs");
      assert.equal(query.groups.some((group: any) => group.group[0] === "B" && group.group[1] === 7), false);
    }
    const average = result.results[1].groups;
    assert.equal(average.find((group: any) => group.group[0] === "A" && group.group[1] === 7).value, 85);
    assert.equal(average.find((group: any) => group.group[1] === 8).value, null);
    assert.equal(average.find((group: any) => group.group[1] === 9).missingCount, 1);
    const empty = await compute(run, p, [0], [{ operation: "min", field: "score", groupBy: ["team", "month"], where: [{ field: "grade", equals: "absent" }] }]);
    assert.deepEqual(empty.results[0].groups, []);
    assert.equal(empty.results[0].groupsWithoutMatchingRows.count, 4);
    for (const groupBy of [[], ["team", "team"], Array(21).fill("team")])
      await assert.rejects(() => compute(run, p, [0], [{ operation: "count_rows", groupBy }]), /distinct fields/);
  });
});

test("multi-field group identity preserves missing, null, false, zero, types and separator collisions", async () => {
  await fixture([{ a: null, b: 0 }, { b: 0 }, { a: false, b: 0 }, { a: 0, b: 0 }, { a: "0", b: 0 },
    { a: "x:y", b: "z" }, { a: "x", b: "y:z" }], async run => {
    const p = await inspect(run);
    const result = await compute(run, p, [0], [{ operation: "count_rows", groupBy: ["a", "b"] }]);
    assert.equal(result.results[0].groupCount, 7);
    const nullGroups = result.results[0].groups.filter((group: any) => group.group[0] === null);
    assert.deepEqual(nullGroups.map((group: any) => group.valueState[0]).sort(), ["missing", "present"]);
    assert.ok(result.results[0].groups.every((group: any) => group.value === 1));
  });
});

test("f737f253 and 969a1625: recorded 175-row source keeps sparse group/month denominators and missing-score months exact", async () => {
  const document = JSON.parse(await fs.readFile(new URL("./fixtures/calculation-recovery-table.json", import.meta.url), "utf8"));
  await fixture(document, async run => {
    const p = await inspect(run);
    const result = await compute(run, p, [0], [
      { operation: "count_rows" }, { operation: "count_non_null", field: "score" },
      { operation: "average", field: "score", groupBy: ["team", "month"] },
      { operation: "min", field: "score", groupBy: "team", where: [{ field: "grade", equals: "other" }] },
      { operation: "count_rows", groupBy: "month" }, { operation: "count_non_null", field: "score", groupBy: "month" },
    ]);
    assert.equal(result.results[0].value, 175);
    assert.equal(result.results[1].value, 172);
    assert.equal(result.results[2].groupCount, document.expected.teamMonthlyGroups);
    const emptyOtherTeams = Object.entries(document.expected.teamOtherCounts).filter(([, count]) => count === 0).map(([team]) => team);
    assert.equal(emptyOtherTeams.length, 1, "the second failure's min([]) came from a team with no other-grade records");
    const minOther = result.results[3];
    assert.equal(minOther.groupsWithoutMatchingRows.count, 1);
    assert.deepEqual(minOther.groupsWithoutMatchingRows.sample.map((group: any) => group.group), emptyOtherTeams);
    assert.ok(minOther.groups.every((group: any) => Number.isFinite(group.value)));
    const monthMissing: Record<string, number> = {};
    for (const group of result.results[4].groups) {
      const valid = result.results[5].groups.find((valid: any) => valid.group === group.group);
      monthMissing[String(group.group)] = group.value - valid.value;
    }
    assert.deepEqual(monthMissing, { "7": 0, "8": 0, "9": 0, "10": 2, "11": 1 });
    assert.deepEqual(monthMissing, document.expected.missingByMonth);
  });
});
