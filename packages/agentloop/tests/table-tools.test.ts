import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { deriveWorkProductObservations } from "../src/runtime/work-product-observations.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { createStepExecutionBinding, planningCapabilitiesFromToolNames } from "../src/planning/step-execution-binding.ts";
import { admittedEvidenceKindsForCommittedResult, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";

async function fixture(document: unknown, fn: (read: (name: string, args: unknown) => Promise<any>, root: string) => Promise<void>) {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-neutral-tables-"));
  try {
    await fs.writeFile(join(root, "input.json"), JSON.stringify(document));
    const tools = createComputerTools(new ComputerExecutor(root));
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "tables", planId: "p", stepId: "s", depth: 0, workspaceRoot: root,
      allowedToolNames: tools.map(t => t.name), allowedSkillIds: [] });
    const registry = new ToolRegistry(tools).materialize(grant);
    await fn(async (name, args) => registry.prepare({ id: "call", name, arguments: args }).execute({ grant }), root);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}
const inspect = (run: (n: string, a: unknown) => Promise<any>, extra = {}) => run("computer_inspect_table", { source: { path: "input.json" }, ...extra });
const compute = (run: (n: string, a: unknown) => Promise<any>, source: unknown, tables: unknown[], queries: unknown[]) => run("computer_compute_table", { source, tables, queries });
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
    await assert.rejects(() => run("computer_compute_table", { source: p.source, queries: [{ operation: "sum", field: "x" }] }), /tables is required/);
    const a = await compute(run, p.source, [p.tables[0].selection], [{ operation: "sum", field: "x" }]);
    assert.equal(a.results[0].value, 6);
    const both = await compute(run, p.source, p.tables.map((t: any) => t.selection), [{ operation: "sum", field: "x" }]);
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
    assert.equal(next.arguments.source.sha256, first.source.sha256);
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
    const r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "sum", field: "x " }]);
    assert.equal(r.results[0].value, 9);
    assert.equal(r.coverage.input.tables[0].itemOffset, 1);
    await assert.rejects(() => compute(run, p.source, [p.tables[0].selection], [{ operation: "sum", field: "x" }]), /absent/);
  });
});

test("numeric exclusions, null, missing, zero and empty input keep distinct calculation semantics", async () => {
  await fixture([{ x: 0, g: null }, { x: null, g: "" }, { x: "4" }, { g: false }], async run => {
    const p = await inspect(run);
    const r = await compute(run, p.source, [p.tables[0].selection], [
      { operation: "count" }, { operation: "count", field: "x" }, { operation: "sum", field: "x" },
      { operation: "count", groupBy: "g" }, { operation: "count", where: [{ field: "g", equals: null }] },
    ]);
    assert.deepEqual(r.results.slice(0, 3).map((r: any) => r.value), [4, 2, 0]);
    assert.equal(r.results[2].nullCount, 1); assert.equal(r.results[2].missingCount, 1); assert.equal(r.results[2].nonNumericCount, 1);
    assert.equal(r.results[3].groups.length, 4, "missing, null, empty and false groups all survive");
    assert.equal(r.results[4].value, 1, "null filter does not match missing fields");
    assert.match(r.caveats.join(" "), /non-numeric/);
  });
  await fixture({ schema: "agentloop.tableData/v1", tables: [{ columns: ["x"], records: [] }] }, async run => {
    const p = await inspect(run), r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "sum", field: "x" }, { operation: "count" }]);
    assert.equal(r.results[0].value, null); assert.equal(r.results[1].value, 0);
  });
});

test("all operations support explicit groups without rounding or losing null groups", async () => {
  await fixture([{ x: 0.00000012, g: "a" }, { x: 0.00000023, g: "a" }, { x: null, g: "b" }], async run => {
    const p = await inspect(run);
    const r = await compute(run, p.source, [p.tables[0].selection], ["sum", "average", "min", "max"].map(operation => ({ operation, field: "x", groupBy: "g" })));
    assert.equal(r.results[0].groups[0].value, 0.00000012 + 0.00000023);
    assert.equal(r.results[1].groups[0].value, (0.00000012 + 0.00000023) / 2);
    assert.equal(r.results[2].groups[0].value, 0.00000012);
    assert.equal(r.results[3].groups[0].value, 0.00000023);
    assert.ok(r.results.every((v: any) => v.groups[1].value === null));
  });
});

test("partial inputs and partial returned groups cannot be confused with processing completion", async () => {
  await fixture({ schema: "agentloop.tableData/v1", truncated: true, tables: [{ columns: ["g"], records: [{ g: "a" }, { g: "b" }, { g: "c" }] }] }, async (run, root) => {
    const p = await inspect(run), r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "count", groupBy: "g", maxGroups: 1 }]);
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
  const tools = createComputerTools(new ComputerExecutor(tmpdir())), reader = tools.find(t => t.name === "computer_inspect_table")!, calc = tools.find(t => t.name === "computer_compute_table")!;
  assert.equal(tools.some(t => ["computer_summarize_table_artifact", "computer_aggregate_table_artifact"].includes(t.name)), false);
  const source = { path: "input.json", sha256: "a".repeat(64) }, tables = [{ pointer: "" }];
  for (const args of [
    { source: { path: "input.json" }, tables, queries: [{ operation: "count" }] },
    { source, tables, queries: [{ operation: "sum" }] },
    { source, tables, queries: [{ operation: "count", order: "asc" }] },
    { source, tables, queries: [{ operation: "count", field: "x", unused: true }] },
    { source, tables: [{ pointer: "" }, { pointer: "", itemOffset: 1, itemCount: 2 }], queries: [{ operation: "count" }] },
    { source, tables: [{ pointer: "/bad~2key" }], queries: [{ operation: "count" }] },
  ]) assert.throws(() => calc.parse(args));
  assert.throws(() => reader.parse({ source, queries: [{ operation: "sum" }] }), /not allowed/);
  await fixture(column, async run => {
    await assert.rejects(() => compute(run, source, [{ pointer: "/tables/0/records" }], [{ operation: "count" }]), /version changed/);
    await assert.rejects(() => inspect(run, { source: { path: "../outside.json" } }), /escape|outside|relative/);
    const p = await inspect(run);
    await assert.rejects(() => compute(run, p.source, [{ pointer: "/tables/0/records", itemOffset: 99 }], [{ operation: "count" }]), /exceeds/);
  });
});

test("new observations preserve scope, exact small values, Runtime identity and resultArtifact through projection", async () => {
  await fixture(column, async run => {
    const p = await inspect(run), r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "sum", field: "x" }]);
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
  const names = ["computer_compute_table"], capabilities = planningCapabilitiesFromToolNames(names);
  const binding = createStepExecutionBinding({ step: { requiredCapabilities: ["workspace_table_computation"], skillIds: [] } as any,
    availableToolNames: new Set(names), availableCapabilities: capabilities, evidenceContract: { requiredKinds: ["table_coverage"], caveatPolicy: "none" } });
  assert.deepEqual(binding.resolvedToolNames, names); assert.equal(binding.sideEffect, "workspace_write"); assert.ok(binding.sourceKinds.includes("workspace_file"));
  await fixture(column, async run => {
    const p = await inspect(run), r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "count" }]);
    const policy = runtimeStepToolProgressPolicy(["table_coverage"], { evidenceProducers: binding.evidenceProducers });
    const kinds = admittedEvidenceKindsForCommittedResult({ policy, evidence: { toolCallId: "c", toolName: names[0], result: JSON.stringify(r), isError: false } });
    assert.ok(kinds.includes("table_coverage"));
  });
});

test("omitted computation groups continue by copied file call, preserving complete materialized evidence", async () => {
  await fixture([{ g: "a" }, { g: "b" }, { g: "c" }], async run => {
    const p = await inspect(run), r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "count", groupBy: "g", maxGroups: 1 }]);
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

test("extraction adapter preserves root, file and sheet truncation without assuming a generic dataset format", async () => {
  await fixture({ schema: "agentloop.visibleTableExtraction/v1", truncated: false, files: [{ path: "x.csv", truncated: true, sheets: [
    { name: "x", recordCount: 2, columns: [{ name: "x" }], records: [{ values: { x: 1 } }] },
  ] }] }, async run => {
    const p = await inspect(run);
    assert.equal(p.tables[0].inputComplete, false);
    const r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "sum", field: "x" }]);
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
        if (turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "inspect-table", name: "computer_inspect_table", arguments: { source: { path: "input.json" } } }] };
        if (turns === 2) {
          const p = observed("computer_inspect_table");
          assert.equal(p.tables[0].numericFields, undefined);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "compute-table", name: "computer_compute_table", arguments: {
            source: p.source, tables: [p.tables[0].selection], queries: [{ operation: "sum", field: "x" }],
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
    const p = await inspect(run), r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "count" }]);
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
    const r = await compute(run, p.source, [p.tables[0].selection], [{ operation: "sum", field: "x" }]);
    assert.equal(r.results[0].value, 1);
    await assert.rejects(() => compute(run, p.source, [p.tables[0].selection], [{ operation: "count", field: "invented" }]), /absent/);
  });
});
