import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ContextAssembler, estimateTextTokens } from "../src/runtime/context-assembler.ts";
import type { ModelAdapter, ModelInvocation, ModelMessage, ModelResponse, RuntimeEvent } from "../src/runtime/contracts.ts";
import { ToolRegistry, type RuntimeTool } from "../src/tools/tool-registry.ts";

test("a verified value remains visible alongside its receipt for any producer", async () => {
  const { createRuntimeObservation } = await import("../src/runtime/observation-identity.ts");
  const result = { values: [0, false, null, "exact-value"], evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
    sourceRefs: [{url: "https://example.test", observedAt: "2026-12-30T00:00:00Z"}], facts: [{contentPointer: "/values"}] } };
  const runtimeObservation = createRuntimeObservation({capability:"example",recipeVersion:"1",implementationVersion:"1",
    arguments:{}, dependencies:[],sourceScope:"fixture"},result,[{role:"value",pointer:"/values"}]);
  const assembler = new ContextAssembler({runId:"exact",systemPrompt:"system",runtimeContext:{phase:"execution",content:"state"},
    model:{limits:{contextWindowTokens:32000,maxOutputTokens:4096}, complete:async()=>assert.fail("unused")},emit:async()=>{}});
  const assembled = await assembler.assemble([
    {role:"assistant",content:"",toolCalls:[{id:"sample",name:"instrument",arguments:{}}]},
    {role:"tool",toolCallId:"sample",name:"instrument",isError:false,runtimeObservation,content:JSON.stringify(result)}
  ],[]);
  const projected = assembled.messages.find(message=>message.role==="tool")!.content;
  assert.match(projected, /\[0,false,null,"exact-value"\]/);
  assert.match(projected, /2026-12-30T00:00:00Z/);
});

test("ContextAssembler rejects an unclosed ToolCall instead of cutting an invalid provider transcript", async () => {
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 32_000, maxOutputTokens: 2_048 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-unclosed",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });
  await assert.rejects(
    () => assembler.assemble([{
      role: "assistant",
      content: "",
      toolCalls: [{ id: "missing-result", name: "read", arguments: {} }],
    }], []),
    /ToolCalls without results/,
  );
});

test("ContextAssembler projects structured Tool evidence instead of raw read content", async () => {
  const events: RuntimeEvent[] = [];
  const rawContent = "raw knowledge body ".repeat(4_000);
  const toolResult = JSON.stringify({
    schema: "agentloop.visibleReadFiles/v1",
    files: [{ path: "kb.md", content: rawContent, sha256: "content-hash", bytes: rawContent.length, characters: rawContent.length, truncated: false }],
    requested: 1,
    returned: 1,
    truncated: false,
    maxTotalCharacters: 200_000,
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "visible_files",
      receiptId: "receipt-1",
      sourceRefs: [{ path: "kb.md", sha256: "content-hash", bytes: rawContent.length, characters: rawContent.length, truncated: false }],
      facts: [{ path: "kb.md", title: "Travel", outline: [{ line: 1, text: "# Travel" }], fields: [], sections: [], excerpt: "structured travel fact", truncated: false }],
      caveats: ["canonical event retained"],
      evidenceKinds: { satisfied: ["source_read"], caveated: [], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-structured-evidence",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
    emit: async (event) => { events.push(event); },
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "visible_read_files", arguments: { rootId: "visible_dir_1", files: [{ path: "kb.md" }] } }] },
    { role: "tool", toolCallId: "call-1", name: "visible_read_files", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";

  assert.match(projected, /agentloop\.contextEvidenceProjection\/v1/);
  assert.match(projected, /excerptSha256/);
  assert.match(projected, /excerptCharacters/);
  assert.match(projected, /receipt-1/);
  assert.doesNotMatch(projected, /structured travel fact/);
  assert.doesNotMatch(projected, /raw knowledge body raw knowledge body raw knowledge body/);
  assert.equal(events.some((event) => event.type === "context.tool_outputs_projected" && event.data.reason === "structured_evidence"), true);
});

test("ContextAssembler retains bounded JSON and Result reads across complementary tool calls", async () => {
  for (const toolName of ["computer_read_file", "computer_read_json", "read_result"]) {
    const ref = { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" };
    const rows = [{ label: "observed-empty", rows: [] }, { label: "observed-zero", amount: 0 }];
    const content = JSON.stringify(toolName !== "read_result"
      ? { schema: "agentloop.jsonRead/v1", resultRef: ref, queries: [{ sourcePointer: "/records", resultPointer: "/queries/0/value", value: rows }] }
      : { schema: "agentloop.resultRead/v1", sourceResultRef: ref, pointer: "/records", value: rows });
    const assembler = new ContextAssembler({
      runId: "recent-bounded-reads", systemPrompt: "system", runtimeContext: { phase: "execution", content: "state" },
      model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
        complete: async () => { throw new Error("no compaction needed"); } },
    });
    assembler.setPromptProjectionPolicy({ schema: "agentloop.promptProjectionPolicy/v1", policyId: "bounded-reads",
      mode: "custom", instruction: "Bound older outputs.", adaptive: false,
      largeToolResultProjectionCharacters: 128, largeToolResultPreviewCharacters: 32 });
    const messages: ModelMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "values", name: toolName, arguments: {} }] },
      { role: "tool", name: toolName, toolCallId: "values", isError: false, content },
    ];
    await assembler.assemble(messages, []);
    messages.push(
      { role: "assistant", content: "Check the definition before answering.", toolCalls: [{ id: "definition", name: "inspect_definition", arguments: {} }] },
      { role: "tool", name: "inspect_definition", toolCallId: "definition", isError: false, content: "Definition verified." },
    );
    const assembly = await assembler.assemble(messages, []);
    assert.equal(assembly.messages.find(message => message.role === "tool" && message.toolCallId === "values")?.content, content);
    assert.equal(messages[1]?.content, content, "the canonical Result exchange stays unchanged");
  }
});

test("large JSON projections retain complete small query values within one shared budget", async () => {
  for (const { values, expectOmitted, expectedRetained } of [
    { values: ["large-source ".repeat(2_000), { unit: "元", project: { field: "item", value: "cash_flow" } }, 0, false, null, []],
      expectOmitted: true, expectedRetained: 5 },
    { values: ["a".repeat(6_500), "b".repeat(6_500), { total: 0 }], expectOmitted: true, expectedRetained: 2 },
    { values: ["a".repeat(4_500), "b".repeat(4_500), { total: 0 }], expectOmitted: false, expectedRetained: 3 },
  ]) {
    const resultRef = { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" };
    const queries = values.map((value, index) => ({ sourcePointer: `/sections/${index}`,
      resultPointer: `/queries/${index}/value`, value,
      offset: 0, returned: 1, totalItems: 1, nextOffset: null }));
    const content = JSON.stringify({ schema: "agentloop.jsonRead/v1", resultRef, queries,
      root: { summary: "field metadata ".repeat(300) } });
    const messages: ModelMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "sections", name: "computer_read_file", arguments: {} }] },
      { role: "tool", name: "computer_read_file", toolCallId: "sections", isError: false, content },
      { role: "assistant", content: "Check a complementary definition.", toolCalls: [{ id: "definition", name: "inspect_definition", arguments: {} }] },
      { role: "tool", name: "inspect_definition", toolCallId: "definition", isError: false, content: "Verified." },
    ];
    const assembler = new ContextAssembler({ runId: "large-json", systemPrompt: "system",
      runtimeContext: { phase: "execution", content: "state" },
      model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
        complete: async () => { throw new Error("no compaction needed"); } } });
    const assembly = await assembler.assemble(messages, []);
    const projected = assembly.messages.find(message => message.role === "tool" && message.toolCallId === "sections")!;
    const projection = JSON.parse(projected.content.split("\n\n")[0]);
    assert.equal(projection.schema, "agentloop.contextJsonRead/v1");
    assert.deepEqual(projection.resultRef, resultRef);
    assert.equal(projection.valuesOmitted, expectOmitted);
    let retainedCharacters = 0;
    for (const [index, query] of projection.queries.entries()) {
      const { value, ...navigation } = queries[index]!;
      assert.equal(query.sourceComplete, false, "legacy source coverage is unknown");
      assert.equal(query.complete, query.valueOmitted ? false : undefined, "retained values do not invent an overall source-completeness claim");
      assert.deepEqual({ ...query, sourceComplete: undefined, complete: undefined, readState: undefined, value: undefined, valueOmitted: undefined },
        { ...navigation, sourceComplete: undefined, complete: undefined, readState: undefined, value: undefined, valueOmitted: undefined });
      assert.equal(query.readState.valuesComplete, queries[index]!.found !== false && !query.valueOmitted);
      if (query.valueOmitted) assert.equal(Object.hasOwn(query, "value"), false, "no partial values masquerade as complete");
      else {
        assert.deepEqual(query.value, value);
        retainedCharacters += JSON.stringify({ value: query.value }).length;
      }
    }
    assert.ok(retainedCharacters <= 12_000);
    assert.equal(projection.queries.at(-1).valueOmitted, false, "a large earlier query cannot evict a small later fact");
    if (values.length === 6) {
      assert.equal(projection.queries[0].valueOmitted, true);
      assert.ok(projection.queries.slice(1).every((query: { valueOmitted: boolean }) => !query.valueOmitted));
    }
    assert.equal(projection.queries.filter((query: { valueOmitted: boolean }) => !query.valueOmitted).length, expectedRetained);
    assert.equal(messages[1]?.content, content, "canonical Tool Result remains complete and unchanged");
  }
});

test("ContextAssembler keeps the latest bounded read_result window exact for completion preparation", async () => {
  const exactContent = "distribution-row ".repeat(650);
  const toolResult = JSON.stringify({
    schema: "agentloop.resultRead/v1",
    sourceResultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" },
    characterOffset: 0,
    returnedCharacters: exactContent.length,
    nextCharacterOffset: null,
    content: exactContent,
  });
  const assembler = new ContextAssembler({
    runId: "run-current-result-read",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model: {
      limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
      complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
    },
  });
  assembler.setPromptProjectionPolicy({
    schema: "agentloop.promptProjectionPolicy/v1",
    policyId: "test.completionRead/v1",
    mode: "custom",
    instruction: "Keep only bounded current reads exact.",
    adaptive: false,
    largeToolResultProjectionCharacters: 1_024,
    largeToolResultPreviewCharacters: 128,
  });
  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "read-result", name: "read_result", arguments: { resultId: "rr_11111111-1111-4111-8111-111111111111" } }] },
    { role: "tool", toolCallId: "read-result", name: "read_result", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content;

  assert.equal(projected, toolResult);
  assert.match(projected ?? "", /distribution-row distribution-row/);
});

test("ContextAssembler carries bounded tool-provided delivery facts with the durable content reference", async () => {
  const toolResult = JSON.stringify({
    schema: "example.computedResult/v1",
    contentLocation: {
      kind: "content_addressed",
      path: ".agentloop/tool-results/example.json",
      sha256: "a".repeat(64),
      characters: 12_000,
    },
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "computed_analysis",
      receiptId: "computed-receipt",
      sourceRefs: [],
      facts: [{ kind: "computed_summary", totalRecords: 70 }],
      deliveryFacts: {
        schema: "example.deliveryFacts/v1",
        summary: { first: 10, last: 14, absoluteChange: 4 },
        observations: Array.from({ length: 24 }, (_, index) => ({ index, value: index + 10 })),
      },
      caveats: [],
      evidenceKinds: { satisfied: ["table_coverage"], caveated: [], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-delivery-facts-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "compute", name: "computer_run_command", arguments: {} }] },
    { role: "tool", toolCallId: "compute", name: "computer_run_command", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    contentLocation?: { path?: string };
    evidenceReceipt?: {
      deliveryFacts?: {
        schema?: string;
        sourceSchema?: string;
        truncated?: boolean;
        facts?: { summary?: { absoluteChange?: number }; observations?: unknown[] };
      };
    };
  };
  const deliveryFacts = projection.evidenceReceipt?.deliveryFacts;

  assert.equal(projection.contentLocation?.path, ".agentloop/tool-results/example.json");
  assert.equal(deliveryFacts?.schema, "agentloop.contextDeliveryFacts/v1");
  assert.equal(deliveryFacts?.sourceSchema, "example.deliveryFacts/v1");
  assert.equal(deliveryFacts?.facts?.summary?.absoluteChange, 4);
  assert.equal(deliveryFacts?.truncated, false);
  assert.equal(deliveryFacts?.facts?.observations?.length, 24);
});

test("ContextAssembler carries existing Result selectors for file continuation without creating a second identity", async () => {
  const readResultId = "rr_11111111-1111-4111-8111-111111111111";
  const writeResultId = "rr_22222222-2222-4222-8222-222222222222";
  const contentReference = {
    schema: "agentloop.contentReferenceRead/v1",
    resultRef: { schema: "agentloop.resultRef/v1", resultId: readResultId },
    contentLocation: {
      kind: "content_addressed",
      path: "scripts/build.py",
      sha256: "a".repeat(64),
      bytes: 9_584,
      characters: 9_584,
    },
    characterOffset: 3_600,
    returnedCharacters: 3_800,
    nextCharacterOffset: 7_400,
    complete: false,
    content: "source window",
  };
  const writeReceipt = {
    schema: "agentloop.artifactReceipt/v1",
    receiptId: "receipt-write-1",
    sourceTool: "computer_write_file",
    artifact: {
      path: "scripts/build.py",
      bytes: 9_584,
      characters: 9_584,
      sha256: "b".repeat(64),
    },
  };
  const assembler = new ContextAssembler({
    runId: "run-result-selectors",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model: {
      limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
      complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
    },
  });
  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "read", name: "computer_read_file", arguments: { path: "scripts/build.py", characterOffset: 3_600, characterLimit: 3_800 } }] },
    { role: "tool", toolCallId: "read", name: "computer_read_file", content: JSON.stringify(contentReference), isError: false },
    { role: "assistant", content: "", toolCalls: [{ id: "write", name: "computer_write_file", arguments: { path: "scripts/build.py", mode: "append" } }] },
    { role: "tool", toolCallId: "write", name: "computer_write_file", content: JSON.stringify({
      resultRef: { schema: "agentloop.resultRef/v1", resultId: writeResultId },
      path: "scripts/build.py",
      revisionId: "rev_33333333333333333333333333333333",
      artifactReceipt: writeReceipt,
    }), isError: false },
  ], []);
  const runtimeContext = assembly.runtimeContext.content;
  const contextMatch = runtimeContext.match(/<runtime_result_context source="server">\n([\s\S]+?)\n<\/runtime_result_context>/);
  assert.ok(contextMatch);
  const context = JSON.parse(contextMatch[1]) as {
    schema: string;
    results: Array<{ result: { resultId: string }; selectors?: Array<Record<string, unknown>> }>;
    readProtocol: string;
  };
  assert.equal(context.schema, "agentloop.resultContext/v1");
  assert.match(context.readProtocol, /original Result identity/);
  assert.match(context.readProtocol, /nextRead/);
  const readEntry = context.results.find((entry) => entry.result.resultId === readResultId);
  assert.deepEqual(readEntry?.selectors, [{
    path: "scripts/build.py",
    sha256: "a".repeat(64),
    characterOffset: 3_600,
    returnedCharacters: 3_800,
    nextCharacterOffset: 7_400,
    complete: false,
  }]);
  const writeEntry = context.results.find((entry) => entry.result.resultId === writeResultId);
  assert.deepEqual(writeEntry?.selectors, [{
    path: "scripts/build.py",
    revisionId: "rev_33333333333333333333333333333333",
    sha256: "b".repeat(64),
    bytes: 9_584,
    characters: 9_584,
  }]);
});

test("ContextAssembler preserves the existing file Result navigation after compaction", async () => {
  const resultId = "rr_33333333-3333-4333-8333-333333333333";
  const readResult = JSON.stringify({
    schema: "agentloop.contentReferenceRead/v1",
    resultRef: { schema: "agentloop.resultRef/v1", resultId },
    contentLocation: {
      kind: "content_addressed",
      path: "src/song.py",
      sha256: "c".repeat(64),
      bytes: 18_000,
      characters: 18_000,
    },
    characterOffset: 6_000,
    returnedCharacters: 6_000,
    nextCharacterOffset: 12_000,
    complete: false,
    content: "window",
  });
  const messages: ModelMessage[] = [
    { role: "user", content: "Inspect the existing source file." },
    { role: "assistant", content: "Prior inspection established the source location. ".repeat(100) },
    { role: "assistant", content: "", toolCalls: [{ id: "read-source", name: "computer_read_file", arguments: { path: "src/song.py", characterOffset: 6_000, characterLimit: 6_000 } }] },
    { role: "tool", toolCallId: "read-source", name: "computer_read_file", content: readResult, isError: false },
  ];
  for (let index = 0; index < 8; index += 1) {
    messages.push(
      { role: "assistant", content: `inspection ${index}`, toolCalls: [{ id: `inspect-${index}`, name: "inspect", arguments: { index } }] },
      { role: "tool", toolCallId: `inspect-${index}`, name: "inspect", content: "inspection output ".repeat(500), isError: false },
    );
  }
  const events: RuntimeEvent[] = [];
  const assembler = new ContextAssembler({
    runId: "run-result-selector-compaction",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model: {
      limits: { contextWindowTokens: 8_000, maxOutputTokens: 2_048 },
      complete: async (request) => {
        assert.equal(request.phase, "compaction");
        return {
          content: [
            "## Goal\nContinue the admitted step.",
            "## Constraints & Preferences\n- Preserve the source revision and continue without overlap.",
            "## Progress\n### Done\n- Source window read.",
            "## Evidence\n- Canonical ToolResult remains persisted.",
            "## Next Steps\n1. Continue from the next character offset.",
            "## Critical Context\n- src/song.py has more content at offset 12000.",
          ].join("\n"),
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 200, outputTokens: 80 },
        };
      },
    },
    policy: {
      outputReserveTokens: 2_000,
      safetyMarginTokens: 500,
      proactiveCompactionTokens: 2_500,
      preserveRecentTokens: 1_000,
      pruneProtectTokens: 1_000,
      largeToolResultProjectionCharacters: 100_000,
      largeToolResultPreviewCharacters: 2_000,
    },
    emit: async (event) => { events.push(event); },
  });

  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  const firstAssembly = await assembler.assemble(messages, []);
  assert.ok(events.some((event) => event.type === "context.compacted"));
  assert.ok(firstAssembly.contextEpoch > 0);

  const secondAssembly = await assembler.assemble(messages, []);
  const match = secondAssembly.runtimeContext.content.match(/<runtime_result_context source="server">\n([\s\S]+?)\n<\/runtime_result_context>/);
  assert.ok(match);
  const context = JSON.parse(match[1]) as {
    schema: string;
    results: Array<{ result: { resultId: string }; selectors?: Array<Record<string, unknown>> }>;
  };
  assert.equal(context.schema, "agentloop.resultContext/v1");
  const entries = context.results.filter((entry) => entry.result.resultId === resultId);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0]?.selectors, [{
    path: "src/song.py",
    sha256: "c".repeat(64),
    characterOffset: 6_000,
    returnedCharacters: 6_000,
    nextCharacterOffset: 12_000,
    complete: false,
  }]);
});

test("ContextAssembler bounds oversized tool-provided delivery facts", async () => {
  const toolResult = JSON.stringify({
    schema: "example.computedResult/v1",
    contentLocation: { kind: "content_addressed", path: ".agentloop/tool-results/oversized.json", sha256: "b".repeat(64) },
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "computed_analysis",
      receiptId: "oversized-computed-receipt",
      sourceRefs: [],
      facts: [],
      deliveryFacts: { schema: "example.deliveryFacts/v1", raw: "x".repeat(9_000) },
      caveats: [],
      evidenceKinds: { satisfied: ["table_coverage"], caveated: [], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-oversized-delivery-facts-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });
  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "compute", name: "computer_run_command", arguments: {} }] },
    { role: "tool", toolCallId: "compute", name: "computer_run_command", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    contentLocation?: { path?: string };
    evidenceReceipt?: { deliveryFacts?: { truncated?: boolean; facts?: unknown; preview?: string } };
  };

  assert.equal(projection.contentLocation?.path, ".agentloop/tool-results/oversized.json");
  assert.equal(projection.evidenceReceipt?.deliveryFacts?.truncated, true);
  assert.equal(projection.evidenceReceipt?.deliveryFacts?.facts, undefined);
  assert.ok((projection.evidenceReceipt?.deliveryFacts?.preview?.length ?? 0) <= 2_200);
  assert.doesNotMatch(projected, /x{3000}/);
});

test("ContextAssembler exposes a durable aggregation result reference without inlining groups", async () => {
  const toolResult = JSON.stringify({
    schema: "agentloop.tableArtifactAggregation/v1",
    resultRef: {
      schema: "agentloop.tableAggregationResultRef/v1",
      path: ".agentloop/table-aggregations/aa/result.json",
      sha256: "a".repeat(64),
      coverage: { complete: true, totalTables: 1, totalRecords: 18, truncated: false },
      results: [{
        queryIndex: 0,
        operation: "count",
        groupBy: "责任人",
        groupCount: 18,
        returnedGroupCount: 18,
        resultPointer: "/results/0",
        groupsPointer: "/results/0/groups",
        complete: true,
      }],
      instruction: "Use computer_read_json with this path and a resultPointer or groupsPointer.",
    },
    results: [{ groups: [{ value: "不应进入上下文", count: 18 }] }],
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "table_artifact_aggregation",
      receiptId: "aggregation-receipt",
      sourceRefs: [],
      facts: [{ kind: "table_artifact_aggregation", totalRecords: 18 }],
      caveats: [],
      evidenceKinds: { satisfied: ["table_coverage"], caveated: [], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-aggregation-result-ref",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "aggregate", name: "computer_aggregate_table_artifact", arguments: {} }] },
    { role: "tool", toolCallId: "aggregate", name: "computer_aggregate_table_artifact", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";

  assert.match(projected, /agentloop\.tableAggregationResultRef\/v1/);
  assert.match(projected, /\.agentloop\/table-aggregations\/aa\/result\.json/);
  assert.match(projected, /\/results\/0\/groups/);
  assert.match(projected, /computer_read_json/);
  assert.doesNotMatch(projected, /不应进入上下文/);
});

test("ContextAssembler preserves a bounded web-page preview in structured evidence", async () => {
  const textPreview = "The source describes measurable process controls and evidence requirements. ".repeat(40);
  const toolResult = JSON.stringify({
    schema: "agentloop.webFetch/v1",
    url: "https://example.test/dcmm",
    title: "DCMM guidance",
    content: "full page body omitted from the model context",
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "web_page",
      receiptId: "web-receipt-1",
      sourceRefs: [{ sourceRefId: "web:dcmm", url: "https://example.test/dcmm", path: "https://example.test/dcmm" }],
      facts: [{
        kind: "source_summary",
        url: "https://example.test/dcmm",
        title: "DCMM guidance",
        characters: 9_000,
        textPreview,
      }],
      caveats: ["The full source remains in canonical events."],
      evidenceKinds: { satisfied: ["source_read", "source_summary"], caveated: ["explicit_caveats"], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-web-preview-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "fetch-web", name: "webfetch", arguments: { url: "https://example.test/dcmm" } }] },
    { role: "tool", toolCallId: "fetch-web", name: "webfetch", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    evidenceReceipt: { facts: Array<{ url?: string; textPreview?: string; textPreviewCharacters?: number; textPreviewSha256?: string }> };
  };
  const fact = projection.evidenceReceipt.facts[0];

  assert.equal(fact?.url, "https://example.test/dcmm");
  assert.equal(fact?.textPreviewCharacters, textPreview.length);
  assert.ok(fact?.textPreviewSha256);
  assert.match(fact?.textPreview ?? "", /measurable process controls/);
  assert.ok((fact?.textPreview?.length ?? 0) <= 1_500);
});

for (const length of [2_000, 15_000]) {
  test(`web source text beyond navigation reaches execution and assessment with truthful completeness (${length})`, async () => {
    const text = ("网站导航 ".repeat(250) + "董事会决议：董事长为甲，总裁为乙。" + "补充正文 ".repeat(4_000)).slice(0, length);
    const decoding = { encoding: "gbk", source: "http_header", lossy: false, replacementCharacters: 0 };
    const result = JSON.stringify({
      schema: "agentloop.webFetch/v1", url: "https://example.test/announcement", content: text,
      truncated: false, decoding,
      evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", sourceType: "web_page",
        sourceRefs: [{ url: "https://example.test/announcement", decoding }],
        facts: [{ textPreview: text.slice(0, 800) }], evidenceKinds: { satisfied: ["source_read", "source_summary"], caveated: [], failed: [] } },
    });
    const projected: string[] = [];
    await runAgentLoop({
      runId: `web-source-${length}`, systemPrompt: "依据来源回答", input: "查询公告中的人事信息", maxSteps: 3,
      grant: createCapabilityGrant({ runId: `web-source-${length}`, actorUserId: "user", depth: 0, allowedToolNames: ["webfetch"], allowedSkillIds: [] }),
      tools: new ToolRegistry([{ capabilities: builtinToolCapabilities("web_research"),  name: "webfetch", description: "Fetch", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true,
        parse: (value) => value, execute: async () => JSON.parse(result) }]),
      model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 }, complete: async (request) => {
        const source = request.messages.find((message) => message.role === "tool");
        if (!source) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "fetch", name: "webfetch", arguments: {} }] };
        projected.push(source.content);
        return { content: "董事长为甲，总裁为乙。", finishReason: "stop", toolCalls: [] };
      } },
      evaluateCandidate: async (candidate) => {
        projected.push(candidate.projectedToolEvidence[0]!.result);
        return { approved: true, feedback: "" };
      },
    });
    assert.equal(projected.length, 2);
    {
      const projection = JSON.parse(projected[0]!.split("\n\n")[0]);
      assert.match(projection.sourceContent.text, /董事长为甲，总裁为乙/);
      assert.equal(projection.sourceContent.text, text.slice(0, 12_000));
      assert.equal(projection.sourceContent.complete, length <= 12_000);
      assert.equal(projection.sourceContent.totalCharacters, length);
      assert.deepEqual(projection.sourceContent.decoding, decoding);
      assert.deepEqual(projection.evidenceReceipt.sourceRefs[0].decoding, decoding);
    }
    // Assessment selection is independent of execution pruning. Known source
    // content is supplied directly and exactly, avoiding a needless read turn.
    const assessed = JSON.parse(projected[1]!);
    assert.equal(assessed.content, text);
    assert.equal(assessed.truncated, false);
    assert.deepEqual(assessed.decoding, decoding);

  });
}

test("ContextAssembler preserves structured MCP route facts in projected evidence", async () => {
  const routeFacts = [
    { name: "origin", value: "116.397463,39.909187" },
    { name: "destination", value: "121.144625,28.859042" },
    { name: "pathsCount", value: "1" },
    { name: "paths[0].distance", value: "1455377" },
    { name: "paths[0].duration", value: "54633" },
  ];
  const toolResult = JSON.stringify({
    schema: "agentloop.mcpToolResult/v1",
    serverKey: "amap-maps",
    toolName: "maps_direction_driving",
    text: JSON.stringify({
      origin: "116.397463,39.909187",
      destination: "121.144625,28.859042",
      paths: [{ distance: "1455377", duration: "54633", steps: [{ instruction: "向北行驶396米右转" }] }],
    }),
    content: [{ type: "text", text: JSON.stringify({ origin: "116.397463,39.909187" }) }],
    isError: false,
    raw: { content: [{ type: "text", text: "unused" }], isError: false },
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "mcp",
      receiptId: "mcp-route-receipt-1",
      sourceRefs: [{ serverKey: "amap-maps", toolName: "maps_direction_driving", transport: "http", url: "https://mcp.amap.com/mcp" }],
      facts: [{
        kind: "source_summary",
        toolName: "maps_direction_driving",
        textPreview: "origin=116.397463,39.909187; destination=121.144625,28.859042; paths[0].distance=1455377; paths[0].duration=54633",
        fields: routeFacts,
      }],
      caveats: [],
      evidenceKinds: { satisfied: ["mcp_tool_call", "source_summary"], caveated: [], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-mcp-route-facts",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "route-call", name: "mcp_amap_maps_maps_direction_driving", arguments: { origin: "116.397463,39.909187", destination: "121.144625,28.859042" } }] },
    { role: "tool", toolCallId: "route-call", name: "mcp_amap_maps_maps_direction_driving", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    evidenceReceipt: {
      facts: Array<{
        fields?: Array<{ name?: string; value?: string }>;
        textPreview?: string;
      }>;
    };
  };

  assert.ok(projection.evidenceReceipt.facts[0]?.fields?.some((field) => field.name === "paths[0].distance" && field.value === "1455377"));
  assert.ok(projection.evidenceReceipt.facts[0]?.fields?.some((field) => field.name === "paths[0].duration" && field.value === "54633"));
  assert.match(projection.evidenceReceipt.facts[0]?.textPreview ?? "", /paths\[0\]\.distance=1455377/);
});

test("ContextAssembler preserves uploaded source chunk content and read_source semantics", async () => {
  const uploadedContent = [
    "Sheet: 工作表1",
    "0,任务名称,责任人,月度目标",
    "1,风险分析,王明杰,完成全部任务拆解",
    "2,场景建设,代仲宇,完成场景开发",
  ].join("\n");
  const toolResult = JSON.stringify({
    schema: "agentloop.uploadedSourceRead/v1",
    sourceId: "src_11111111111111111111111111111111",
    originalName: "7月产品组推进计划.xlsx",
    totalChunks: 1,
    selectedChunks: 1,
    returnedChunks: 1,
    truncated: false,
    chunks: [{
      chunkIndex: 0,
      kind: "text",
      locator: "chars=1-96",
      sha256: "chunk-hash",
      content: uploadedContent,
    }],
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "uploaded_source",
      receiptId: "uploaded-receipt",
      sourceRefs: [{ sourceId: "src_11111111111111111111111111111111", chunkIndex: 0, locator: "chars=1-96", sha256: "chunk-hash" }],
      facts: [{ kind: "source_chunks", sourceId: "src_11111111111111111111111111111111", totalChunkCount: 1, returnedChunkIndexes: [0] }],
      caveats: [],
      evidenceKinds: { satisfied: ["source_summary", "explicit_caveats"], caveated: [], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-uploaded-source-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "read-upload", name: "read_source", arguments: { sourceId: "src_11111111111111111111111111111111", chunkIndex: 0 } }] },
    { role: "tool", toolCallId: "read-upload", name: "read_source", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    sourceId: string;
    totalChunks: number;
    returnedChunks: number;
    chunks: Array<{ chunkIndex: number; content: string; sha256: string }>;
    evidenceReceipt: { evidenceKinds: { satisfied: string[] } };
  };

  assert.equal(projection.sourceId, "src_11111111111111111111111111111111");
  assert.equal(projection.totalChunks, 1);
  assert.equal(projection.returnedChunks, 1);
  assert.equal(projection.chunks[0]?.chunkIndex, 0);
  assert.equal(projection.chunks[0]?.content, uploadedContent);
  assert.equal(projection.chunks[0]?.sha256, "chunk-hash");
  assert.ok(projection.evidenceReceipt.evidenceKinds.satisfied.includes("explicit_caveats"));

  const mixed = JSON.parse(toolResult);
  mixed.chunks = [11999, 501, 601].map((n, chunkIndex) => ({ chunkIndex, kind: "text", content: "t".repeat(n) }));
  mixed.totalChunks = mixed.selectedChunks = mixed.returnedChunks = 3;
  const varied = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "mixed-upload", name: "read_source", arguments: { sourceId: mixed.sourceId } }] },
    { role: "tool", toolCallId: "mixed-upload", name: "read_source", content: JSON.stringify(mixed), isError: false },
  ], []);
  const chunks = JSON.parse(varied.messages.find(m => m.role === "tool")!.content.split("\n\n")[0]).chunks;
  assert.deepEqual(chunks, mixed.chunks, "preserve each admitted chunk at its exact Result pointer");
  assert.doesNotMatch(projected, /workspace\/uploads/);
});

test("ContextAssembler keeps search evidence groups and limits source ref samples", async () => {
  const sourceRefs = Array.from({ length: 16 }, (_, index) => ({
    sourceRefId: `ref-${index}`,
    rootId: "visible_dir_1",
    path: `reports/category-${index}/source-${index}.md`,
    lines: [index + 1],
  }));
  const toolResult = JSON.stringify({
    schema: "agentloop.visibleSearchSummary/v1",
    rootId: "visible_dir_1",
    query: "预算",
    returnedMatches: 240,
    truncated: true,
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "visible_search_text",
      receiptId: "receipt-search",
      sourceRefs,
      facts: [{
        kind: "text_search",
        rootId: "visible_dir_1",
        query: "预算",
        returnedMatches: 240,
        truncated: true,
        matchesRef: "visible-search:hash",
        textGroups: [
          { text: "预算执行情况良好 ".repeat(80), count: 180, samplePaths: ["reports/a.md", "reports/b.md", "reports/c.md"] },
          { text: "预算风险需要复核", count: 60, samplePaths: ["reports/d.md"] },
        ],
        pathGroups: [
          { prefix: "reports/finance", count: 120 },
          { prefix: "reports/risk", count: 80 },
        ],
        sampleMatches: Array.from({ length: 20 }, (_, index) => ({
          path: `reports/raw-${index}.md`,
          line: index + 1,
          text: `预算明细 ${index} ${"raw ".repeat(80)}`,
        })),
      }],
      caveats: ["Search stopped at maxMatches; additional matches may exist."],
      evidenceKinds: { satisfied: ["source_search", "source_refs"], caveated: ["explicit_caveats"], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-search-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "search", name: "visible_search_text", arguments: { rootId: "visible_dir_1", query: "预算" } }] },
    { role: "tool", toolCallId: "search", name: "visible_search_text", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    evidenceReceipt: {
      sourceRefCount: number;
      sourceRefs?: unknown[];
      facts: Array<{ matchesRef?: string; textGroups?: unknown[]; pathGroups?: unknown[] }>;
    };
  };

  assert.equal(projection.evidenceReceipt.sourceRefCount, 16);
  assert.equal(projection.evidenceReceipt.sourceRefs?.length, 4);
  assert.equal(projection.evidenceReceipt.facts[0]?.matchesRef, "visible-search:hash");
  assert.ok((projection.evidenceReceipt.facts[0]?.textGroups?.length ?? 0) > 0);
  assert.ok((projection.evidenceReceipt.facts[0]?.pathGroups?.length ?? 0) > 0);
  assert.doesNotMatch(projected, /source-15\.md/);
  assert.doesNotMatch(projected, /raw raw raw raw raw raw raw raw raw raw/);
});

test("ContextAssembler projects large directory listings as structured counts", async () => {
  const entries = Array.from({ length: 350 }, (_, index) => ({
    name: `very-long-directory-entry-${String(index).padStart(3, "0")}-${"segment-".repeat(10)}.md`,
    type: index % 5 === 0 ? "directory" : "file",
    bytes: index * 17,
  }));
  const toolResult = JSON.stringify({ rootId: "visible_dir_1", entries });
  assert.ok(toolResult.length > 16_000);
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-directory-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "list", name: "visible_list_directory", arguments: { rootId: "visible_dir_1" } }] },
    { role: "tool", toolCallId: "list", name: "visible_list_directory", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    schema: string;
    entryCount: number;
    typeCounts: Record<string, number>;
    nameSamples: string[];
  };

  assert.equal(projection.schema, "agentloop.contextDirectoryListingProjection/v1");
  assert.equal(projection.entryCount, 350);
  assert.equal(projection.typeCounts.file, 280);
  assert.equal(projection.typeCounts.directory, 70);
  assert.equal(projection.nameSamples.length, 8);
  assert.match(projected, /structured projection/);
  assert.doesNotMatch(projected, /Large tool result projected/);
  assert.doesNotMatch(projected, /very-long-directory-entry-349/);
});

test("ContextAssembler projects generic written artifact receipts before raw inspection enters context", async () => {
  const events: RuntimeEvent[] = [];
  const rawHtmlSample = "<!doctype html>\n" + "<section>raw generated html sample</section>\n".repeat(80);
  const toolResult = JSON.stringify({
    path: "dcmm4-training.html",
    bytes: 26_318,
    sha256: "artifact-hash",
    characters: 19_357,
    totalLines: 358,
    inspection: {
      sha256: "artifact-hash",
      characters: 19_357,
      totalLines: 358,
      outline: [],
      outlineTruncated: false,
      sampleRanges: [{ startLine: 1, endLine: 90, content: rawHtmlSample }],
    },
    artifactReceipt: {
      schema: "agentloop.artifactReceipt/v1",
      receiptId: "artifact:written",
      sourceTool: "computer_write_file",
      artifact: {
        path: "dcmm4-training.html",
        bytes: 26_318,
        characters: 19_357,
        totalLines: 358,
        sha256: "artifact-hash",
      },
      inspection: {
        sha256: "artifact-hash",
        characters: 19_357,
        totalLines: 358,
        outline: [],
        outlineTruncated: false,
        sampleRangeCount: 1,
      },
      evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "artifact_integrity"], caveated: [], failed: [] },
      canonicalEvidence: { fullInspectionInToolResult: true },
    },
  });
  assert.ok(toolResult.length < 16_000);
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-artifact-receipt-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
    emit: (event) => { events.push(event); },
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "write", name: "computer_write_file", arguments: { path: "dcmm4-training.html" } }] },
    { role: "tool", toolCallId: "write", name: "computer_write_file", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find(message => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    schema: string;
    artifactReceipt: { sourceTool: string; artifact: { path: string; sha256: string } };
  };

  assert.equal(projection.schema, "agentloop.contextArtifactProjection/v1");
  assert.equal(projection.artifactReceipt.sourceTool, "computer_write_file");
  assert.equal(projection.artifactReceipt.artifact.path, "dcmm4-training.html");
  assert.equal(projection.artifactReceipt.artifact.sha256, "artifact-hash");
  assert.equal(assembly.messages[0]?.role, "assistant");
  assert.doesNotMatch(projected, /raw generated html sample/);
  assert.equal(events.some((event) => event.type === "context.tool_outputs_projected" && event.data.reason === "structured_tool_result"), true);
});

test("ContextAssembler projects generic written artifact receipts before file samples enter context", async () => {
  const rawFileSample = "raw written file sample ".repeat(120);
  const toolResult = JSON.stringify({
    path: "deliverables/report.md",
    bytes: 8_192,
    sha256: "written-artifact-hash",
    characters: 8_192,
    totalLines: 120,
    inspection: {
      sha256: "written-artifact-hash",
      characters: 8_192,
      totalLines: 120,
      outline: [{ line: 1, text: "# Report" }],
      outlineTruncated: false,
      sampleRanges: [{ startLine: 1, endLine: 40, content: rawFileSample }],
    },
    artifactReceipt: {
      schema: "agentloop.artifactReceipt/v1",
      receiptId: "artifact:written",
      sourceTool: "computer_write_file",
      artifact: {
        path: "deliverables/report.md",
        bytes: 8_192,
        characters: 8_192,
        totalLines: 120,
        sha256: "written-artifact-hash",
      },
      inspection: {
        sha256: "written-artifact-hash",
        characters: 8_192,
        totalLines: 120,
        outline: [{ line: 1, text: "# Report" }],
        outlineTruncated: false,
        sampleRangeCount: 1,
      },
      evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "artifact_integrity"], caveated: [], failed: [] },
      canonicalEvidence: { fullInspectionInToolResult: true },
    },
  });
  assert.ok(toolResult.length < 16_000);
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-written-artifact-receipt-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "write", name: "computer_write_file", arguments: { path: "deliverables/report.md" } }] },
    { role: "tool", toolCallId: "write", name: "computer_write_file", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find(message => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    schema: string;
    artifactReceipt: { sourceTool: string; artifact: { path: string; sha256: string } };
    actionContinuity: { state: string; contentState: string };
  };

  assert.equal(projection.schema, "agentloop.contextArtifactProjection/v1");
  assert.equal(projection.artifactReceipt.sourceTool, "computer_write_file");
  assert.equal(projection.actionContinuity.state, "committed");
  assert.equal(projection.actionContinuity.contentState, "retained_in_matching_tool_call");
  assert.equal(projection.artifactReceipt.artifact.path, "deliverables/report.md");
  assert.equal(projection.artifactReceipt.artifact.sha256, "written-artifact-hash");
  assert.equal(assembly.messages.some((message) => message.role === "tool" && message.toolCallId === "write"), true);
  assert.doesNotMatch(projected, /raw written file sample/);
});

test("ContextAssembler preserves the exact completed write and its native result for the next action", async () => {
  const generatedMarkdown = "# Report\n\n" + "analysis paragraph ".repeat(2_500);
  const toolResult = JSON.stringify({
    path: "deliverables/report.md",
    bytes: 42_000,
    sha256: "written-artifact-hash",
    characters: 42_000,
    totalLines: 180,
    artifactReceipt: {
      schema: "agentloop.artifactReceipt/v1",
      receiptId: "artifact:written",
      sourceTool: "computer_write_file",
      artifact: {
        path: "deliverables/report.md",
        bytes: 42_000,
        characters: 42_000,
        totalLines: 180,
        sha256: "written-artifact-hash",
      },
      inspection: {
        sha256: "written-artifact-hash",
        characters: 42_000,
        totalLines: 180,
        outline: [{ line: 1, text: "# Report" }],
        outlineTruncated: false,
        sampleRangeCount: 1,
      },
      evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "artifact_integrity"], caveated: [], failed: [] },
      canonicalEvidence: { fullInspectionInToolResult: true },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-written-artifact-argument-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });
  const canonical = [
    {
      role: "assistant" as const,
      content: "",
      toolCalls: [{
        id: "write",
        name: "computer_write_file",
        arguments: { path: "deliverables/report.md", content: generatedMarkdown, mode: "create" },
      }],
    },
    { role: "tool" as const, toolCallId: "write", name: "computer_write_file", content: toolResult, isError: false },
  ];

  const assembly = await assembler.assemble(canonical, []);
  assert.deepEqual(assembly.messages[0], canonical[0]);
  const receipt = assembly.messages[1];
  assert.equal(receipt?.role, "tool");
  if (receipt?.role !== "tool") throw new Error("Missing native write result");
  assert.equal(receipt.toolCallId, "write");
  assert.equal(receipt.name, "computer_write_file");
  assert.match(receipt.content, /written-artifact-hash/);
  assert.match(receipt.content, /"state":"committed"/);
  assert.doesNotMatch(assembly.runtimeContext.content, /committed_tool_history|# Report/);
  assert.equal((canonical[0] as unknown as { toolCalls: [{ arguments: { content: string } }] }).toolCalls[0].arguments.content, generatedMarkdown);
});

test("native write exchanges compact as complete exchanges and preserve the latest write", async () => {
  let summaries = 0;
  const canonical: ModelMessage[] = [{ role: "user", content: "Write the staged results, then continue the task." }];
  for (let index = 0; index < 24; index += 1) {
    const id = `write-${index}`;
    const path = `stage-${index}.json`;
    canonical.push({ role: "assistant", content: "", toolCalls: [{ id, name: "computer_write_file", arguments: { path, content: '{"total":42}' } }] },
      { role: "tool", toolCallId: id, name: "computer_write_file", isError: false, content: JSON.stringify({
        path, artifactReceipt: { schema: "agentloop.artifactReceipt/v1", receiptId: `receipt-${index}`, sourceTool: "computer_write_file",
          artifact: { path, bytes: 12, sha256: `hash-${index}` }, evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] } },
      }) });
  }
  const before = JSON.stringify(canonical);
  const assembler = new ContextAssembler({ runId: "receipt-compaction", systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server state" },
    model: { limits: { contextWindowTokens: 4096, maxOutputTokens: 512 }, complete: async () => {
      summaries += 1;
      return { content: structuredSummary("24 stage files were written. Keep their committed hashes and continue the requested work."), finishReason: "stop", toolCalls: [] };
    } }, policy: { outputReserveTokens: 512, safetyMarginTokens: 128, preserveRecentTokens: 512, summaryTargetTokens: 128, summaryMaxOutputTokens: 512 },
  });
  const assembly = await assembler.assemble(canonical, []);
  assert.ok(summaries > 0);
  assert.ok(assembly.estimatedInputTokens <= assembly.usableInputTokens);
  assert.ok(assembler.contextSummary);
  assert.equal(assembly.messages.some(message => message.role === "assistant" && message.content.includes("runtime_evidence_record")), false);
  const lastWrite = assembly.messages.find(message => message.role === "assistant" && message.toolCalls?.some(call => call.id === "write-23"));
  assert.deepEqual(lastWrite, canonical.at(-2));
  assert.equal(assembly.messages.at(-1)?.role, "tool");
  assert.equal(JSON.stringify(canonical), before);
});

test("ContextAssembler defers proactive compaction after artifact evidence while context fits", async () => {
  const requests: ModelInvocation[] = [];
  const events: RuntimeEvent[] = [];
  const generatedMarkdown = "# Report\n\n" + "analysis paragraph ".repeat(2_500);
  const toolResult = JSON.stringify({
    path: "deliverables/report.md",
    bytes: 42_000,
    sha256: "written-artifact-hash",
    characters: 42_000,
    totalLines: 180,
    artifactReceipt: {
      schema: "agentloop.artifactReceipt/v1",
      receiptId: "artifact:written",
      sourceTool: "computer_write_file",
      artifact: {
        path: "deliverables/report.md",
        bytes: 42_000,
        characters: 42_000,
        totalLines: 180,
        sha256: "written-artifact-hash",
      },
      evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "artifact_integrity"], caveated: [], failed: [] },
      canonicalEvidence: { fullInspectionInToolResult: true },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 80_000, maxOutputTokens: 4_096 },
    complete: async (request) => {
      requests.push(request);
      return { content: structuredSummary("should not be used"), toolCalls: [], finishReason: "stop" };
    },
  };
  const assembler = new ContextAssembler({
    runId: "run-defer-artifact-compaction",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
    policy: {
      proactiveCompactionTokens: 1_000,
      preserveRecentTokens: 1_000,
      pruneProtectTokens: 1_000,
      deferProactiveCompactionForArtifactEvidence: true,
    },
    emit: (event) => { events.push(event); },
  });

  const canonical = [
    { role: "assistant" as const, content: "historical source ".repeat(2_500) },
    {
      role: "assistant" as const,
      content: "",
      toolCalls: [{
        id: "write",
        name: "computer_write_file",
        arguments: { path: "deliverables/report.md", content: generatedMarkdown },
      }],
    },
    { role: "tool" as const, toolCallId: "write", name: "computer_write_file", content: toolResult, isError: false },
  ];
  const assembly = await assembler.assemble(canonical, []);

  assert.equal(requests.length, 0);
  assert.equal(assembly.contextEpoch, 0);
  assert.equal(assembly.runtimeContext.content.includes("should not be used"), false);
  assert.ok(assembly.estimatedInputTokens > 1_000);
  assert.ok(assembly.estimatedInputTokens <= assembly.usableInputTokens);
  assert.ok(events.some((event) =>
    event.type === "context.compaction.skipped"
    && event.data.reason === "artifact_evidence_within_usable_window"
  ));
  assert.equal(events.some((event) => event.type === "context.compacted"), false);
});

test("ContextAssembler keeps projected file workflow context below a large model budget", async () => {
  const events: RuntimeEvent[] = [];
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 131_072, maxOutputTokens: 16_384 },
    complete: async () => {
      throw new Error("In-window context must not invoke model-backed compaction");
    },
  };
  const assembler = new ContextAssembler({
    runId: "run-file-workflow-large-window",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
    emit: (event) => { events.push(event); },
  });
  const artifactContent = "slide content ".repeat(2_000);
  const artifactReceipt = JSON.stringify({
    path: "deliverables/training-deck.html",
    bytes: artifactContent.length,
    sha256: "file-workflow-hash",
    artifactReceipt: {
      schema: "agentloop.artifactReceipt/v1",
      sourceTool: "computer_write_file",
      artifact: {
        path: "deliverables/training-deck.html",
        bytes: artifactContent.length,
        sha256: "file-workflow-hash",
      },
      evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty"], caveated: [], failed: [] },
    },
  });

  const assembly = await assembler.assemble([
    { role: "user", content: "prior execution detail ".repeat(7_000) },
    {
      role: "assistant",
      content: "",
      toolCalls: [{
        id: "write-deck",
        name: "computer_write_file",
        arguments: { path: "deliverables/training-deck.html", content: artifactContent },
      }],
    },
    {
      role: "tool",
      toolCallId: "write-deck",
      name: "computer_write_file",
      content: artifactReceipt,
      isError: false,
    },
  ], []);

  assert.ok(assembly.estimatedInputTokens > 24_000);
  assert.ok(assembly.estimatedInputTokens <= assembly.usableInputTokens);
  assert.equal(events.some((event) => event.type === "context.compaction.started"), false);
  assert.equal(events.some((event) => event.type === "context.compacted"), false);
});

test("ContextAssembler projects artifact acceptance receipts without losing caveated evidence kinds", async () => {
  const toolResult = JSON.stringify({
    schema: "agentloop.artifactAcceptance/v1",
    artifact: {
      path: "dcmm4-training.html",
      requestedPath: "dcmm4-training.html",
      bytes: 26_318,
      sha256: "artifact-hash",
      kind: "html_ppt",
      profileId: "html_ppt",
      inspectionTruncated: false,
    },
    verdict: "caveated",
    checks: [
      { id: "artifact_path", status: "passed", evidence: { path: "dcmm4-training.html" } },
      { id: "basic_navigation", status: "skipped_unavailable", evidence: { staticSignals: ["button_controls"], reason: "No browser renderer is configured for this runtime." }, diagnostics: "Browser-rendered navigation was not executed." },
      { id: "rendered_interaction", status: "skipped_unavailable", evidence: { requiredCapability: "browser_or_renderer_driver" }, diagnostics: "Rendered visual and interaction acceptance is unavailable in this runtime." },
    ],
    evidenceKinds: {
      satisfied: ["artifact_acceptance", "artifact_openable", "artifact_path"],
      caveated: ["artifact_acceptance", "basic_navigation", "explicit_caveats"],
      failed: [],
    },
    caveats: [
      "Browser-rendered navigation was not executed.",
      "Rendered visual and interaction acceptance is unavailable in this runtime.",
    ],
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-artifact-acceptance-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "accept", name: "verify_artifact_acceptance", arguments: { artifactPath: "dcmm4-training.html" } }] },
    { role: "tool", toolCallId: "accept", name: "verify_artifact_acceptance", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    schema: string;
    verdict: string;
    evidenceKinds: { caveated: string[]; failed: string[] };
    checks: Array<{ id: string; status: string }>;
  };

  assert.equal(projection.schema, "agentloop.contextArtifactAcceptanceProjection/v1");
  assert.equal(projection.verdict, "caveated");
  assert.deepEqual(projection.evidenceKinds.failed, []);
  assert.ok(projection.evidenceKinds.caveated.includes("basic_navigation"));
  assert.ok(projection.checks.some((check) => check.id === "basic_navigation" && check.status === "skipped_unavailable"));
  assert.match(projected, /structured projection/);
});

test("ContextAssembler projects artifact acceptance JSON emitted on command stdout", async () => {
  const toolResult = JSON.stringify({
    exitCode: 0,
    stdout: JSON.stringify({
      schema: "agentloop.artifactAcceptance/v1",
      artifact: "report.pdf",
      verdict: "pass",
      satisfiedEvidenceKinds: ["artifact_path", "artifact_non_empty", "artifact_acceptance"],
      failedEvidenceKinds: [],
      caveats: [],
    }),
    stderr: "",
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-command-stdout-acceptance-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "verify", name: "computer_run_command", arguments: { command: "python3 verify.py" } }] },
    { role: "tool", toolCallId: "verify", name: "computer_run_command", content: toolResult, isError: false },
  ], []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const projection = JSON.parse(projected.split("\n\n")[0]) as {
    schema: string;
    artifact: { path: string };
    verdict: string;
    evidenceKinds?: { satisfied?: string[] };
  };

  assert.equal(projection.schema, "agentloop.contextArtifactAcceptanceProjection/v1");
  assert.equal(projection.artifact.path, "report.pdf");
  assert.equal(projection.verdict, "pass");
  assert.deepEqual(projection.evidenceKinds?.satisfied, ["artifact_path", "artifact_non_empty", "artifact_acceptance"]);
  assert.match(projected, /structured projection/);
});

test("ContextAssembler summarizes structured evidence as a receipt ledger", async () => {
  const requests: ModelInvocation[] = [];
  const rawContent = "raw source paragraph ".repeat(5_000);
  const longExcerpt = "important extracted fact ".repeat(1_000);
  const toolResult = JSON.stringify({
    schema: "agentloop.visibleReadFiles/v1",
    files: [{ path: "kb.md", content: rawContent, sha256: "content-hash", bytes: rawContent.length, characters: rawContent.length, truncated: false }],
    requested: 1,
    returned: 1,
    truncated: false,
    maxTotalCharacters: 200_000,
    evidenceReceipt: {
      schema: "agentloop.toolEvidenceReceipt/v1",
      sourceType: "visible_files",
      receiptId: "receipt-ledger-1",
      sourceRefs: [{ path: "kb.md", sha256: "content-hash", bytes: rawContent.length, characters: rawContent.length, truncated: false }],
      facts: [{
        kind: "source_read",
        path: "kb.md",
        title: "Travel",
        outline: [{ line: 1, text: "# Travel" }],
        fields: [],
        sections: [],
        excerpt: longExcerpt,
        truncated: false,
      }],
      deliveryFacts: {
        schema: "example.deliveryFacts/v1",
        conclusionInputs: { totalRecords: 18, complete: true },
      },
      caveats: ["canonical event retained"],
      evidenceKinds: { satisfied: ["source_read"], caveated: [], failed: [] },
    },
  });
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 24_000, maxOutputTokens: 4_096 },
    complete: async (request) => {
      requests.push(request);
      assert.equal(request.phase, "compaction");
      const prompt = request.messages[0]?.content ?? "";
      assert.match(prompt, /agentloop\.contextEvidenceLedger\/v1/);
      assert.match(prompt, /receipt-ledger-1/);
      assert.match(prompt, /agentloop\.contextDeliveryFacts\/v1/);
      assert.match(prompt, /"totalRecords":18/);
      assert.doesNotMatch(prompt, /agentloop\.contextEvidenceProjection\/v1/);
      assert.doesNotMatch(prompt, /raw source paragraph raw source paragraph raw source paragraph/);
      assert.doesNotMatch(prompt, /important extracted fact important extracted fact important extracted fact/);
      return { content: structuredSummary("receipt-ledger-1"), toolCalls: [], finishReason: "stop" };
    },
  };
  const assembler = new ContextAssembler({
    runId: "run-structured-evidence-ledger",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
    policy: { proactiveCompactionTokens: 1_000, preserveRecentTokens: 1_000, pruneProtectTokens: 1_000 },
  });

  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "visible_read_files", arguments: { rootId: "visible_dir_1", files: [{ path: "kb.md" }] } }] },
    { role: "tool", toolCallId: "call-1", name: "visible_read_files", content: toolResult, isError: false },
    { role: "assistant", content: "large candidate context ".repeat(4_000) },
  ], []);

  assert.equal(requests.length, 1);
  assert.match(assembly.runtimeContext.content, /receipt-ledger-1/);
});

test("ContextAssembler reduces an overlong persisted summary before treating compaction as successful", async () => {
  const requests: ModelInvocation[] = [];
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 20_000, maxOutputTokens: 16_384 },
    complete: async (request) => {
      requests.push(request);
      if (request.messages[0]?.content.includes("<summary_to_reduce>")) {
        return { content: structuredSummary("kept"), toolCalls: [], finishReason: "stop" };
      }
      return { content: structuredSummary("verbose ".repeat(2_000)), toolCalls: [], finishReason: "stop" };
    },
  };
  const assembler = new ContextAssembler({
    runId: "run-summary-reduction",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });
  const assembly = await assembler.assemble([
    { role: "assistant", content: "source ".repeat(7_000) },
    { role: "assistant", content: "latest action" },
  ], []);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].maxOutputTokens, 2_000);
  assert.match(requests[0].messages[0]?.content ?? "", /at most 1600 estimated tokens/);
  assert.match(requests[1].messages[0]?.content ?? "", /at most 1600 estimated tokens/);
  assert.ok(estimateTextTokens(assembly.runtimeContext.content) < 1_600);
});

test("completion repair keeps the best valid summary above the target when the protected context has room", async () => {
  const events: RuntimeEvent[] = [];
  const requests: ModelInvocation[] = [];
  const original = structuredSummary("verified fact ".repeat(750));
  assert.ok(estimateTextTokens(original) > 2_000);
  const assembler = new ContextAssembler({
    runId: "summary-target-is-not-admission",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "EXACT_AUTHORITY: SELECT only; target=report; acceptance=pending" },
    model: {
      limits: { contextWindowTokens: 128_000, maxOutputTokens: 16_384 },
      complete: async (request) => {
        requests.push(request);
        if (requests.length === 1) return { content: original, toolCalls: [], finishReason: "stop", usage: { outputTokens: 2_500 } };
        if (requests.length === 2) return { content: structuredSummary("longer fact ".repeat(1_000)), toolCalls: [], finishReason: "stop", usage: { outputTokens: 3_000 } };
        assert.match(request.messages[0].content, /verified fact/);
        assert.doesNotMatch(request.messages[0].content, /longer fact/);
        return { content: "", toolCalls: [], finishReason: "stop", usage: { outputTokens: 0 } };
      },
    },
    emit: (event) => { events.push(event); },
  });
  const messages: ModelMessage[] = [{ role: "assistant", content: "canonical evidence ".repeat(6_000) }, { role: "assistant", content: "Continue." }];
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  const assembly = await assembler.assemble(messages, []);
  assert.equal(assembler.contextSummary, original);
  assert.match(assembly.runtimeContext.content, /EXACT_AUTHORITY: SELECT only; target=report; acceptance=pending/);
  assert.ok(assembly.estimatedInputTokens < assembly.usableInputTokens);
  assert.equal(events.find((event) => event.type === "context.compacted")?.data.summaryAdmission, "available_context_budget");
  assert.equal(events.filter((event) => event.type === "context.compaction.summary.rejected").length, 1);
  assert.equal(events.filter((event) => event.type === "context.compaction.model.completed").length, 2);
  assert.equal(events.find((event) => event.type === "context.compacted")?.data.usage.outputTokens, 5_500);
});

test("a malformed reduction preserves an admissible valid summary without repeating the same failed input", async () => {
  let calls = 0;
  const original = structuredSummary("verified fact ".repeat(750));
  const assembler = new ContextAssembler({
    runId: "retry-invalid-reduction",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "authority" },
    model: {
      limits: { contextWindowTokens: 128_000, maxOutputTokens: 16_384 },
      complete: async (request) => {
        calls += 1;
        if (calls === 1) return { content: original, toolCalls: [], finishReason: "stop" };
        if (calls === 2) return { content: "invalid reduction", toolCalls: [], finishReason: "stop" };
        assert.ok(request.messages[0].content.includes(original));
        return { content: structuredSummary("Evidence remains in canonical Results. Continue verification."), toolCalls: [], finishReason: "stop" };
      },
    },
  });
  assert.equal(await assembler.forceCompactForCompletionRepair([{ role: "assistant", content: "source ".repeat(20_000) }], []), true);
  assert.equal(calls, 2);
  assert.equal(assembler.contextSummary, original);
  assert.doesNotMatch(assembler.contextSummary!, /invalid reduction/);
});

test("failed compaction preserves the accepted summary, epoch, and newly acquired transcript", async () => {
  const events: RuntimeEvent[] = [];
  let fail = false;
  const assembler = new ContextAssembler({
    runId: "compaction-rollback",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "READ_ONLY authority" },
    model: {
      limits: { contextWindowTokens: 128_000, maxOutputTokens: 16_384 },
      complete: async () => ({ content: structuredSummary(fail ? "证据事实 ".repeat(2_500) : "accepted prior progress"), toolCalls: [], finishReason: "stop" }),
    },
    emit: (event) => { events.push(event); },
  });
  const messages: ModelMessage[] = [{ role: "assistant", content: "historical evidence ".repeat(3_000) }];
  await assembler.forceCompactForCompletionRepair(messages, []);
  const prior = assembler.contextSummary;
  fail = true;
  messages.push({ role: "assistant", content: "NEWLY_ACQUIRED_EVIDENCE ".repeat(2_000) });
  await assert.rejects(() => assembler.forceCompactForCompletionRepair(messages, []), /exceeds the persisted summary budget/);
  const assembly = await assembler.assemble(messages, []);
  assert.equal(assembly.contextEpoch, 1);
  assert.equal(assembler.contextSummary, prior);
  assert.ok(assembly.messages.some((message) => message.content.includes("NEWLY_ACQUIRED_EVIDENCE")));
  assert.equal(events.filter((event) => event.type === "context.compacted").length, 1);
  assert.ok(events.some((event) => event.type === "context.compaction.failed" && event.data.details.summaryMaxTokens === 8_192));
  const requestIds = events.filter((event) => event.type === "context.compaction.model.requested").map((event) => event.data.requestId);
  assert.equal(new Set(requestIds).size, requestIds.length);
});

test("replacement compaction budgets the new summary without double counting the old summary", async () => {
  const events: RuntimeEvent[] = [];
  let calls = 0;
  const assembler = new ContextAssembler({
    runId: "replacement-summary-budget",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "authority" },
    policy: { outputReserveTokens: 2_000, safetyMarginTokens: 1_000 },
    model: {
      limits: { contextWindowTokens: 20_000, maxOutputTokens: 4_000 },
      estimateInputTokens: (request) => {
        const context = request.runtimeContext?.content ?? "";
        const base = context.includes("PRESSURE") ? 14_500 : 100;
        const summary = context.includes("OLD_SUMMARY") ? 2_500 : context.includes("NEW_SUMMARY") ? 300 : 0;
        return base + summary + request.messages.length * 3_000;
      },
      complete: async (request) => {
        calls += 1;
        if (calls === 2) assert.match(request.messages[0].content, /OLD_SUMMARY/);
        return { content: structuredSummary(calls === 1 ? "OLD_SUMMARY" : "NEW_SUMMARY"), toolCalls: [], finishReason: "stop" };
      },
    },
    emit: (event) => { events.push(event); },
  });
  const messages: ModelMessage[] = [{ role: "assistant", content: "original evidence" }];
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  assembler.setRuntimeDirective("PRESSURE");
  messages.push({ role: "assistant", content: "new evidence" });
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  assert.match(assembler.contextSummary!, /NEW_SUMMARY/);
  const started = events.filter((event) => event.type === "context.compaction.started");
  assert.equal(started[1].data.retainedTokens, 14_500);
  assert.equal((await assembler.assemble(messages, [])).contextEpoch, 2);
});

test("compaction rejects a summary whose actual projected invocation exceeds the budget without committing it", async () => {
  const events: RuntimeEvent[] = [];
  const assembler = new ContextAssembler({
    runId: "projected-admission",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "authority" },
    model: {
      limits: { contextWindowTokens: 128_000, maxOutputTokens: 16_384 },
      estimateInputTokens: (request) => request.runtimeContext?.content.includes("complete summary")
        ? 120_000 : 100 + request.messages.reduce((total, message) => total + estimateTextTokens(message.content), 0),
      complete: async () => ({ content: structuredSummary("complete summary"), toolCalls: [], finishReason: "stop" }),
    },
    emit: (event) => { events.push(event); },
  });
  await assert.rejects(() => assembler.forceCompactForCompletionRepair([{ role: "assistant", content: "source ".repeat(3_000) }], []), /smaller usable projection/);
  assert.equal(assembler.contextSummary, undefined);
  assert.equal(events.some((event) => event.type === "context.compacted"), false);
  assert.equal(events.some((event) => event.type === "context.compaction.rejected"), true);
});

test("a large closed exchange is split without losing trailing receipts and intermediate summaries stay bounded", async () => {
  const conversations: string[] = [];
  let generations = 0;
  let reductions = 0;
  const assembler = new ContextAssembler({
    runId: "large-exchange-continuation",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "authority" },
    model: {
      limits: { contextWindowTokens: 20_000, maxOutputTokens: 16_384 },
      complete: async (request) => {
        const prompt = request.messages[0].content;
        assert.ok(estimateTextTokens(request.systemPrompt) + estimateTextTokens(request.runtimeContext!.content)
          + estimateTextTokens(prompt) + request.maxOutputTokens! + 2_000 <= 20_000);
        if (prompt.includes("<summary_to_reduce>")) {
          reductions += 1;
          return { content: structuredSummary(`bounded-progress-${reductions}`), toolCalls: [], finishReason: "stop" };
        }
        generations += 1;
        if (generations > 1) {
          assert.match(prompt, new RegExp(`bounded-progress-${generations - 1}`));
          assert.doesNotMatch(prompt.split("</previous_summary>")[0], /压缩中间证据/);
        }
        conversations.push(prompt.match(/<conversation>\n([\s\S]*?)\n<\/conversation>/)![1]);
        return { content: structuredSummary("压缩中间证据".repeat(400)), toolCalls: [], finishReason: "stop" };
      },
    },
  });
  const messages: ModelMessage[] = [
    { role: "user", content: "Continue from the canonical evidence." },
    { role: "assistant", content: "", toolCalls: Array.from({ length: 20 }, (_, index) => ({ id: `evidence-${index}`, name: "inspect", arguments: {} })) },
    ...Array.from({ length: 20 }, (_, index) => ({ role: "tool" as const, toolCallId: `evidence-${index}`, name: "inspect",
      content: `工具证据${index}:\n` + "数据".repeat(800) + `:END_TOOL_INDEX_${index}:`, isError: false })),
  ];
  const original = JSON.stringify(messages);
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  assert.ok(generations >= 2);
  assert.equal(reductions, generations);
  const input = conversations.join("\n");
  assert.match(input, /Serialized exchange sha256=/);
  for (let index = 0; index < 20; index += 1) assert.equal(input.split(`:END_TOOL_INDEX_${index}:`).length - 1, 1);
  assert.equal(JSON.stringify(messages), original);
});

test("length-truncated compaction preserves the original transcript and does not retry unchanged input and limits", async () => {
  const requests: ModelInvocation[] = [];
  const assembler = new ContextAssembler({ runId: "summary-no-identical-retry", systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "authority" }, model: {
      limits: { contextWindowTokens: 20_000, maxOutputTokens: 16_384 }, complete: async request => {
        requests.push(request);
        return { content: structuredSummary("partial content must be discarded"), toolCalls: [], finishReason: "length" };
      },
    } });
  const messages: ModelMessage[] = [{ role: "assistant", content: "source ".repeat(7_000) }, { role: "assistant", content: "latest action" }];
  const original = JSON.stringify(messages);
  await assert.rejects(() => assembler.assemble(messages, []), /complete structured summary/);
  await assert.rejects(() => assembler.assemble(messages, []), /complete structured summary/);
  assert.equal(requests.length, 1);
  assert.equal(assembler.contextSummary, undefined);
  assert.equal(JSON.stringify(messages), original);
});

test("ContextAssembler rejects an unstructured refusal without synthesizing a replacement summary", async () => {
  const requests: ModelInvocation[] = [];
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 20_000, maxOutputTokens: 16_384 },
    complete: async (request) => {
      requests.push(request);
      return { content: "I cannot summarize this conversation.", toolCalls: [], finishReason: "stop" };
    },
  };
  const assembler = new ContextAssembler({
    runId: "run-summary-invalid-fallback",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });
  await assert.rejects(() => assembler.assemble([
    { role: "user", content: "统计绩效分布并返回前三名" },
    { role: "assistant", content: "source ".repeat(7_000) },
    { role: "assistant", content: "已读取表格，等待聚合" },
  ], []), /did not return a complete structured summary/);

  assert.equal(requests.length, 2);
  assert.equal(assembler.contextSummary, undefined);
});

test("ContextAssembler skips failed proactive compaction when context still fits the model", async () => {
  const requests: ModelInvocation[] = [];
  const events: RuntimeEvent[] = [];
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 80_000, maxOutputTokens: 4_096 },
    complete: async (request) => {
      requests.push(request);
      return {
        content: structuredSummary("partial compaction that must not be accepted"),
        toolCalls: [],
        finishReason: "length",
        usage: { inputTokens: 2_000, outputTokens: 4_096 },
      };
    },
  };
  const assembler = new ContextAssembler({
    runId: "run-nonessential-compaction",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
    policy: { proactiveCompactionTokens: 1_000, preserveRecentTokens: 1_000, pruneProtectTokens: 1_000 },
    emit: (event) => { events.push(event); },
  });
  const canonical = [
    { role: "assistant" as const, content: "historical source ".repeat(2_500) },
    { role: "assistant" as const, content: "continue with current step" },
  ];

  const assembly = await assembler.assemble(canonical, []);

  assert.equal(requests.length, 1);
  assert.deepEqual(assembly.messages, canonical);
  assert.equal(assembly.contextEpoch, 0);
  assert.equal(assembly.runtimeContext.content.includes("partial compaction"), false);
  assert.ok(assembly.estimatedInputTokens <= assembly.usableInputTokens);
  assert.ok(events.some((event) => event.type === "context.compaction.started"));
  assert.ok(events.some((event) =>
    event.type === "context.compaction.skipped"
    && event.data.reason === "nonessential_compaction_failed"
    && event.data.code === "MODEL_ERROR"
  ));
  assert.equal(events.some((event) => event.type === "context.compacted"), false);
  assert.ok(events.some((event) => event.type === "context.assembled"));
});

test("ContextAssembler summarizes an oversized terminal candidate instead of retaining an over-budget tail", async () => {
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 20_000, maxOutputTokens: 1_024 },
    complete: async () => ({ content: structuredSummary("the original candidate remains canonical evidence"), toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-oversized-candidate",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });
  const oversizedCandidate = `candidate ${"detail ".repeat(12_000)}`;
  const assembly = await assembler.assemble([
    { role: "user", content: "Produce a verifiable result." },
    { role: "assistant", content: oversizedCandidate },
  ], []);

  assert.deepEqual(assembly.messages, [{ role: "user", content: "Produce a verifiable result." }]);
  assert.match(assembly.runtimeContext.content, /<structured_summary>/);
  assert.match(assembly.runtimeContext.content, /original candidate remains canonical evidence/);
  assert.ok(assembly.runtimeContext.supersedesId !== undefined);
  assert.ok(assembly.estimatedInputTokens <= assembly.usableInputTokens);
});

test("ContextAssembler projects large ToolResults before they pollute the next model turn", async () => {
  const events: RuntimeEvent[] = [];
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 80_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-large-tool-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
    emit: (event) => { events.push(event); },
  });
  const largeProfile = JSON.stringify({ rows: Array.from({ length: 2_500 }, (_, index) => ({ index, value: "profile row" })) });
  assert.ok(largeProfile.length > 16_000);
  const canonical = [
    {
      role: "assistant" as const,
      content: "",
      toolCalls: [{ id: "read-profile", name: "computer_read_file", arguments: { path: "source_profile.json" } }],
    },
    {
      role: "tool" as const,
      toolCallId: "read-profile",
      name: "computer_read_file",
      content: largeProfile,
      isError: false,
    },
  ];

  const assembly = await assembler.assemble(canonical, []);
  const projectedTool = assembly.messages.find((message) => message.role === "tool");
  assert.equal(projectedTool?.role, "tool");
  assert.ok((projectedTool?.content.length ?? 0) < largeProfile.length);
  assert.match(projectedTool?.content ?? "", /Large tool result projected/);
  assert.match(projectedTool?.content ?? "", /canonical event retained/);
  assert.ok(canonical[1].content.length === largeProfile.length, "canonical ToolResult remains unchanged");
  assert.ok(events.some((event) => event.type === "context.tool_outputs_projected"));
});

test("ContextAssembler preserves requested workspace line bodies through execution and assessment projection", async () => {
  for (const rangesOnly of [false, true]) {
    const assembler = new ContextAssembler({
      runId: "run-current-workspace-read", systemPrompt: "system",
      runtimeContext: { phase: "execution", content: "Repair the failing expression using its actual source." },
      model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
        complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }) },
    });
    assembler.setPromptProjectionPolicy({ schema: "agentloop.promptProjectionPolicy/v1", policyId: "small",
      mode: "custom", instruction: "Project history", largeToolResultProjectionCharacters: 64, largeToolResultPreviewCharacters: 8 });
    const body = "const total = records.reduce((sum, row) => sum + row.amount, 0);";
    const result = JSON.stringify({ requestedPath: "calculation.ts", revisionId: "rev-current", bytes: 500,
      offset: 130, limit: 2, truncated: true, totalLines: 200, nextOffset: 132,
      ...(rangesOnly ? {} : { content: body }),
      ranges: [{ offset: 130, limit: 2, startLine: 130, endLine: 131, content: body, nextOffset: 132 }] });
    const messages: ModelMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "read-source", name: "computer_read_file", arguments: { path: "calculation.ts", offset: 130, limit: 2 } }] },
      { role: "tool", toolCallId: "read-source", name: "computer_read_file", content: result, isError: false },
    ];
    const assembly = await assembler.assemble(messages, []);
    assert.equal(assembly.messages.find((message) => message.role === "tool")?.content, result);
    assert.equal(assembler.projectToolEvidence(messages, [{ toolCallId: "read-source", toolName: "computer_read_file", result, isError: false }])[0]?.result, result);
    assert.equal(messages[1]!.content, result, "canonical observation remains unchanged");
  }
});

test("ContextAssembler delivers a large explicit file read before aging it into a revision receipt", async () => {
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 80_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-file-revision-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });
  const content = "source detail ".repeat(2_000);
  const toolResult = JSON.stringify({
    content,
    bytes: content.length,
    truncated: false,
    offset: 1,
    limit: 2_000,
    totalLines: 2_000,
    revisionId: "rev_0123456789abcdef0123456789abcdef",
  });
  assert.ok(toolResult.length > 16_000);
  const messages: ModelMessage[] = [
    { role: "assistant", content: "", toolCalls: [{ id: "read-workspace", name: "computer_read_file", arguments: { path: "report.html" } }] },
    { role: "tool", toolCallId: "read-workspace", name: "computer_read_file", content: toolResult, isError: false },
  ];
  const first = await assembler.assemble(messages, []);
  assert.equal(first.messages[1].content, toolResult, "requested body must reach a decision before projection");
  messages.push(
    { role: "assistant", content: "The source has been consumed.", toolCalls: [{ id: "next", name: "inspect", arguments: {} }] },
    { role: "tool", toolCallId: "next", name: "inspect", content: "done", isError: false },
  );
  const assembly = await assembler.assemble(messages, []);
  const projected = assembly.messages.find((message) => message.role === "tool")?.content ?? "";
  const value = JSON.parse(projected.split("\n\n")[0]) as { schema?: string; revisionId?: string; instruction?: string; content?: string };

  assert.equal(value.schema, "agentloop.contextFileRead/v1");
  assert.equal(value.revisionId, "rev_0123456789abcdef0123456789abcdef");
  assert.match(value.instruction ?? "", /baseRevisionId/);
  assert.equal(value.content, undefined);
  assert.doesNotMatch(projected, /source detail source detail source detail/);
});

test("explicit selected JSON values survive an oversized envelope before first consumption and after restart", async () => {
  const values = [{ format: "confirmed", scope: "revision r1" }, "contract ".repeat(400), "fields ".repeat(1400)];
  const content = JSON.stringify({ schema: "agentloop.jsonRead/v1",
    root: { properties: "unrequested navigation ".repeat(500) },
    queries: values.map((value, index) => ({ pointer: `/sections/${index}`, value, found: true })) });
  assert.ok(content.length > 16000);
  assert.ok(JSON.stringify(values).length > 12000);
  const messages: ModelMessage[] = [
    { role: "assistant", content: "", toolCalls: [{ id: "selected", name: "computer_read_file", arguments: {} }] },
    { role: "tool", toolCallId: "selected", name: "computer_read_file", content, isError: false },
  ];
  const make = () => new ContextAssembler({ runId: "selected-values", systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "state" },
    model: { limits: { contextWindowTokens: 100000, maxOutputTokens: 4096 }, complete: async () => { throw Error("No maintenance model call"); } } });
  for (const instance of [make(), make()]) {
    const assembly = await instance.assemble(structuredClone(messages), []);
    assert.equal(assembly.messages[1].content, content);
    assert.equal(assembly.contextEpoch, 0);
  }
});

test("an explicit next-decision read that exceeds capacity fails visibly rather than silently omitting values", async () => {
  const content = JSON.stringify({ schema: "agentloop.jsonRead/v1", queries: [{ pointer: "/selected", value: "evidence ".repeat(10000) }] });
  const instance = new ContextAssembler({ runId: "oversize-selected", systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "state" },
    model: { limits: { contextWindowTokens: 8000, maxOutputTokens: 1024 }, complete: async () => { throw Error("No maintenance model call"); } } });
  await assert.rejects(() => instance.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "selected", name: "computer_read_file", arguments: {} }] },
    { role: "tool", toolCallId: "selected", name: "computer_read_file", content, isError: false },
  ], []), /Context remains over budget/);
});

test("ContextAssembler applies step prompt projection thresholds to large ToolResult previews", async () => {
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 80_000, maxOutputTokens: 4_096 },
    complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
  };
  const assembler = new ContextAssembler({
    runId: "run-step-projection-policy",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model,
  });
  assembler.setPromptProjectionPolicy({
    schema: "agentloop.promptProjectionPolicy/v1",
    policyId: "test.smallPreviewProjection/v1",
    mode: "custom",
    instruction: "Keep a tiny preview for this model step.",
    largeToolResultProjectionCharacters: 64,
    largeToolResultPreviewCharacters: 12,
  });
  const largeResult = `abcdef0123456789${"x".repeat(128)}`;
  const assembly = await assembler.assemble([
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "large-call", name: "large_tool", arguments: {} }],
    },
    {
      role: "tool",
      toolCallId: "large-call",
      name: "large_tool",
      content: largeResult,
      isError: false,
    },
  ], []);
  const projectedTool = assembly.messages.find((message) => message.role === "tool");

  assert.match(assembly.runtimeContext.content, /test\.smallPreviewProjection\/v1/);
  assert.match(projectedTool?.content ?? "", /previewCharacters=12/);
  assert.match(projectedTool?.content ?? "", /abcdef012345/);
  assert.doesNotMatch(projectedTool?.content ?? "", /abcdef0123456789/);
});

test("ContextAssembler expands the default projection when the model has input headroom", async () => {
  const events: RuntimeEvent[] = [];
  const context = new ContextAssembler({
    runId: "run-adaptive-projection",
    systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "server runtime state" },
    model: {
      limits: { contextWindowTokens: 128_000, maxOutputTokens: 16_384 },
      complete: async () => ({ content: "unused", toolCalls: [], finishReason: "stop" }),
    },
    emit: async (event) => { events.push(event); },
  });
  context.setPromptProjectionPolicy({
    schema: "agentloop.promptProjectionPolicy/v1",
    policyId: "agentloop.defaultPromptProjectionPolicy/v1",
    mode: "action_aware",
    instruction: "adapt",
    adaptive: true,
    largeToolResultProjectionCharacters: 2_048,
    largeToolResultPreviewCharacters: 800,
  });
  const largeResult = "记录：".repeat(7_000);
  const messages: ModelMessage[] = [
    { role: "assistant", content: "", toolCalls: [{ id: "adaptive-call", name: "large_tool", arguments: {} }] },
    { role: "tool", toolCallId: "adaptive-call", name: "large_tool", content: largeResult, isError: false },
  ];

  const assembly = await context.assemble(messages, []);
  const projectedTool = assembly.messages.find((message) => message.role === "tool");
  assert.notEqual(projectedTool?.content, largeResult);
  const projectionEvent = events.find((event) => event.type === "context.tool_outputs_projected");
  assert.ok(projectionEvent);
  assert.equal(projectionEvent.data.adaptive, true);
  assert.ok((projectionEvent.data.thresholdCharacters as number) > 2_048);
  assert.ok((projectionEvent.data.previewCharacters as number) > 800);
});

test("the Loop prunes old Tool output and compacts complete exchanges while protecting the selected Skill body", async () => {
  const model = new CompactingSkillModel();
  const events: RuntimeEvent[] = [];
  const largeEvidence = "renderer-source-line\n".repeat(450);
  const registry = new ToolRegistry([
    { ...stringTool("load_skill", () => [
      '<skill_content id="skill-1" name="presentation-skill" version="1" sha256="skill-hash">',
      "EXACT THIRD PARTY SKILL BODY",
      "</skill_content>",
    ].join("\n")), loadedSkillIdentity: () => ({ id: "skill-1", name: "presentation-skill", contentHash: "skill-hash" }) },
    stringTool("inspect_renderer", () => largeEvidence),
  ]);
  const result = await runAgentLoop({
    runId: "run-compaction",
    // This regression exercises the explicit native capacity-compaction path.
    // Current-state decision/release behavior has separate lifecycle coverage.
    contextPolicy: { executionHistoryProjection: "canonical" },
    systemPrompt: [
      "Follow the current Plan step.",
      "The exact Skill body is authoritative.",
    ].join("\n"),
    input: "Create the requested artifact without modifying the third-party Skill.",
    model,
    tools: registry,
    grant: createCapabilityGrant({
      actorUserId: "user-1",
      runId: "run-compaction",
      depth: 0,
      allowedToolNames: ["load_skill", "inspect_renderer"],
      allowedSkillIds: ["skill-1"],
    }),
    availableSkills: [{ id: "skill-1", name: "presentation-skill", contentHash: "skill-hash" }],
    maxSteps: 20,
    emit: (event) => { events.push(event); },
  });

  assert.equal(result.output, "artifact candidate complete");
  assert.ok(model.summaryCalls >= 1);
  assert.equal(model.skillLoadCalls, 1, "history compaction must not force a reload of protected current instructions");
  assert.ok(events.some((event) => event.type === "context.tool_outputs_pruned"));
  assert.ok(events.some((event) => event.type === "context.compacted"));
  assert.equal(events.some((event) => event.type === "skill.activation.expired"), false);
  assert.equal(events.filter((event) => event.type === "skill.activated").length, 1);
  assert.ok(events.some(event => event.type === "context.compacted" && (event.data.protectedSkillInstructions as unknown[])?.length === 1));
  const pruneIndex = events.findIndex((event) => event.type === "context.tool_outputs_pruned");
  const compactionIndex = events.findIndex((event) => event.type === "context.compaction.started");
  assert.ok(pruneIndex >= 0 && compactionIndex > pruneIndex, "Tool output pruning must precede summarization");
  const compacted = events.find((event) => event.type === "context.compacted");
  assert.ok(Number(compacted?.data.estimatedTokensAfter) < Number(compacted?.data.estimatedTokensBefore));
  assert.match(String(compacted?.data.summary), /Goal/);
  assert.ok(
    result.messages.some((message) => message.role === "tool" && message.content === largeEvidence),
    "Canonical messages retain the full ToolResult even though the model projection was pruned",
  );
});

class CompactingSkillModel implements ModelAdapter {
  readonly limits = { contextWindowTokens: 20_000, maxOutputTokens: 16_384 } as const;
  summaryCalls = 0;
  skillLoadCalls = 0;
  private inspections = 0;
  private serial = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (request.systemPrompt.includes("context summarization component")) {
      this.summaryCalls += 1;
      assert.deepEqual(request.tools, []);
      assert.ok(request.maxOutputTokens! <= 8_192);
      return {
        content: [
          "## Goal",
          "Create the requested artifact.",
          "## Constraints & Preferences",
          "- Do not modify the third-party Skill.",
          "## Progress",
          "### Done",
          "- Renderer evidence was inspected.",
          "### In Progress",
          "- Continue the admitted step.",
          "### Blocked",
          "- none",
          "## Key Decisions",
          "- **Skill authority**: reload the exact body after compaction.",
          "## Evidence",
          "- Canonical ToolResults remain persisted.",
          "## Next Steps",
          "1. Continue inspection and submit a candidate.",
          "## Critical Context",
          "- presentation-skill must be reloaded when absent.",
        ].join("\n"),
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 2_000, outputTokens: 300 },
      };
    }

    const toolNames = request.tools.map((tool) => tool.name);
    const hasLoadedSkill = request.runtimeContext?.content.includes("EXACT THIRD PARTY SKILL BODY");
    if (!hasLoadedSkill && toolNames.includes("load_skill")) {
      this.skillLoadCalls += 1;
      this.serial += 1;
      return {
        content: "",
        toolCalls: [{
          id: `load-${this.serial}`,
          name: "load_skill",
          arguments: { name: "presentation-skill" },
        }],
        finishReason: "tool_calls",
      };
    }

    assert.ok(toolNames.includes("inspect_renderer"));
    if (this.inspections < 5) {
      this.inspections += 1;
      this.serial += 1;
      return {
        content: `Inspection reasoning ${this.inspections}: ${"analysis ".repeat(1_100)}`,
        toolCalls: [{
          id: `inspect-${this.serial}`,
          name: "inspect_renderer",
          arguments: { pass: this.inspections },
        }],
        finishReason: "tool_calls",
      };
    }
    return { content: "artifact candidate complete", toolCalls: [], finishReason: "stop" };
  }
}

function stringTool(name: string, execute: () => string): RuntimeTool<unknown> {
  return {
    name,
    description: name,
    inputSchema: { type: "object" },
    executionMode: "parallel",
    replaySafe: true,
    parse: (value) => value,
    execute: async () => execute(),
  };
}

function structuredSummary(body: string): string {
  return [
    "## Goal",
    body,
    "## Constraints & Preferences",
    "- constraint",
    "## Progress",
    "### Done",
    "- done",
    "### In Progress",
    "- work",
    "### Blocked",
    "- none",
    "## Key Decisions",
    "- **Decision**: reason",
    "## Evidence",
    "- evidence",
    "## Next Steps",
    "1. continue",
    "## Critical Context",
    "- identifier",
  ].join("\n");
}
