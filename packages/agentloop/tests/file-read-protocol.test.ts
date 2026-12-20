import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";

const grant = createCapabilityGrant({ actorUserId: "owner", runId: "read-test", planId: "plan", stepId: "step", depth: 0,
  allowedToolNames: ["computer_read_file", "read_result"], allowedSkillIds: [] });

test("two read entries expose one file selector with explicit units and reject ambiguous arguments", () => {
  const tools = createComputerTools(new ComputerExecutor(tmpdir()));
  assert.equal(tools.some(tool => tool.name === "computer_read_json"), false);
  const reader = tools.find(tool => tool.name === "computer_read_file")!;
  assert.equal(reader.inputSchema.additionalProperties, false);
  const result = createResultTool({} as any);
  assert.equal(result.publishesRuntimeResult, false);
  assert.equal(result.availableDuringCompletionPreparation, true);
  assert.throws(() => result.parse({ resultId: "rr_00000000-0000-0000-0000-000000000123", path: "data.json" }), /path is not allowed/);
  for (const args of [
    { select: { kind: "json", startLine: 1 } },
    { select: { kind: "lines", startLine: 0 } },
    { select: { kind: "lines", startLine: 1, itemOffset: 3 } },
    { select: { kind: "json", queries: [{ pointer: "/rows", offset: 3 }] } },
    { select: { kind: "json", queries: [{ pointer: "/rows", itemCount: 0 }] } },
    { select: { kind: "characters", characterCount: 12001 } },
    { select: { kind: "json" }, offset: 1 },
    { select: { kind: "unknown" } },
    { select: { kind: "json" }, resultId: "rr_other" },
    { queries: [{ pointer: "/rows" }] },
  ]) assert.throws(() => reader.parse({ path: "data.json", ...args }), /not allowed|must|cannot|between/);
});

test("copied file continuations retain exact pages, reject changed versions and enforce root permissions", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "read-protocol-"));
  try {
    await fs.writeFile(join(root, "data.json"), JSON.stringify({ rows: [0, 1, 2, 3], "tail ": "exact key" }));
    await fs.writeFile(join(root, "text.txt"), "one\ntwo\nthree\nfour");
    const allowed = new ToolRegistry(createComputerTools(new ComputerExecutor(root))).materialize(grant);
    const read = async (args: any): Promise<any> => {
      const prepared = allowed.prepare({ id: "read", name: "computer_read_file", arguments: args });
      return prepared.execute({ grant });
    };
    const first = await read({ path: "data.json", select: { kind: "json", queries: [{ pointer: "/rows", itemCount: 2 }] } });
    assert.match(first.revisionId, /^rev_[a-f0-9]{32}$/);
    const next = first.queries[0].nextRead;
    assert.equal(next.name, "computer_read_file");
    assert.equal(next.arguments.expectedSha256, first.sha256);
    const last = await read(next.arguments);
    assert.deepEqual([...first.queries[0].value, ...last.queries[0].value], [0, 1, 2, 3]);
    assert.equal(last.queries[0].nextRead, null);
    assert.equal((await read({ path: "data.json", select: { kind: "json", queries: [{ pointer: "/tail " }] } })).queries[0].value, "exact key");
    for (const select of [{ kind: "lines", startLine: 1, lineCount: 2 }, { kind: "characters", characterCount: 5 }]) {
      const page = await read({ path: "text.txt", select });
      const continued = await read(page.nextRead.arguments);
      assert.equal(page.nextRead.arguments.expectedSha256, page.sha256);
      assert.ok(continued.content.includes("three") || continued.content.includes("wo"));
    }
    await fs.writeFile(join(root, "data.json"), '{"rows":[99]}');
    await assert.rejects(() => read(next.arguments), /version changed/);
    await assert.rejects(() => read({ path: "../outside.json", select: { kind: "json" } }), /escape|outside|relative/);
    await fs.writeFile(join(root, "invalid.json"), "invalid");
    await assert.rejects(() => read({ path: "invalid.json", select: { kind: "json" } }), /valid JSON/);
    assert.equal((await read({ path: "invalid.json" })).content, "invalid");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("Result continuation preserves authorization identity and view without publishing a new Result", async () => {
  const ref = { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-0000-0000-000000000123" };
  const authorizations: any[] = [];
  const tool = createResultTool({ readAuthorized: async (input: any) => {
    authorizations.push(input);
    return { ref, kind: "tool", producer: {}, payload: { content: '{"rows":[1,2,3]}', contentFormat: "json", characters: 16, bytes: 16 } };
  } } as any);
  const first = await tool.execute({ grant }, tool.parse({ resultId: ref.resultId, pointer: "/rows", limit: 2 })) as any;
  assert.deepEqual(first.value, [1, 2]);
  const last = await tool.execute({ grant }, tool.parse(first.nextRead.arguments)) as any;
  assert.deepEqual(last.value, [3]);
  assert.equal(last.nextRead, null);
  assert.deepEqual(last.sourceResultRef, ref);
  assert.equal(authorizations.length, 2);
  assert.equal(authorizations[1].actorUserId, "owner");
  assert.equal(tool.publishesRuntimeResult, false);
});

test("JSON receipts with patch revisions retain JSON values and versioned continuation through context projection", async () => {
  const nextRead = { name: "computer_read_file", arguments: { path: "data.json", expectedSha256: "a".repeat(64),
    select: { kind: "json", queries: [{ pointer: "/rows", itemOffset: 2, itemCount: 2 }] } } };
  const content = JSON.stringify({ schema: "agentloop.jsonRead/v1", path: "data.json", sha256: "a".repeat(64),
    revisionId: "rev_" + "1".repeat(32), root: { detail: "navigation ".repeat(1200) },
    resultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-0000-0000-000000000123" },
    queries: [{ resultPointer: "/queries/0/value", sourcePointer: "/rows", offset: 100, returned: 2, value: [0, false], nextRead }] });
  const assembler = new ContextAssembler({ runId: "json-projection", systemPrompt: "Use exact evidence",
    runtimeContext: { phase: "execution", content: "state" }, model: { limits: { contextWindowTokens: 64000, maxOutputTokens: 4096 },
      complete: async () => { throw Error("No compaction needed"); } } });
  const assembly = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "read", name: "computer_read_file", arguments: nextRead.arguments }] },
    { role: "tool", toolCallId: "read", name: "computer_read_file", content, isError: false },
    { role: "assistant", content: "Check other metadata", toolCalls: [{ id: "meta", name: "inspect", arguments: {} }] },
    { role: "tool", toolCallId: "meta", name: "inspect", content: "observed", isError: false },
  ], []);
  const projected = JSON.parse(assembly.messages.find(message => message.role === "tool" && message.toolCallId === "read")!.content.split("\n\n")[0]);
  assert.equal(projected.schema, "agentloop.contextJsonRead/v1");
  assert.deepEqual(projected.queries[0].value, [0, false]);
  assert.deepEqual(projected.queries[0].nextRead, nextRead);
  assert.equal(projected.revisionId, "rev_" + "1".repeat(32));
  const catalog = assembly.runtimeContext.content.match(/<runtime_result_context[^>]*>\n([\s\S]*?)\n<\/runtime_result_context>/);
  assert.ok(catalog);
  const selector = JSON.parse(catalog[1]).results[0].selectors[0];
  assert.equal(selector.pointer, "/queries/0/value");
  assert.equal(selector.offset, 0, "stored slices start at zero even when source pages start at 100");
  assert.equal(selector.sourceOffset, 100);
});

test("large JSON reads retain executable Result and source continuations across the first model projection", async () => {
  const resultId = "rr_00000000-0000-0000-0000-000000000456";
  const sha256 = "b".repeat(64);
  const largeQueries = Array.from({ length: 5 }, (_, index) => ({
    id: `context-${index}`,
    payload: "x".repeat(13_000),
    nested: { stable: `value-${index}`, more: "y".repeat(2_000) },
  }));
  let calls = 0;
  let firstModelReceipt = "";
  const output = await runAgentLoop({
    runId: "large-json-projection", input: "Read the retained JSON evidence", systemPrompt: "Use exact protocol pointers.",
    grant: createCapabilityGrant({ actorUserId: "owner", runId: "large-json-projection", planId: "plan", stepId: "step", depth: 0,
      allowedToolNames: ["computer_read_file"], allowedSkillIds: [] }),
    tools: new ToolRegistry([{ capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"), 
      name: "computer_read_file", effect: "read", description: "fixture", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true,
      maxResultCharacters: 20_000, parse: value => value,
      execute: async () => ({
        schema: "agentloop.jsonRead/v1", path: "context.json", sha256, bytes: 1_860_000,
        resultRef: { schema: "agentloop.resultRef/v1", resultId },
        queries: [{ pointer: "/query_contexts", sourcePointer: "/query_contexts", resultPointer: "/queries/0/value",
          found: true, complete: true, offset: 0, limit: 5, returned: 5, totalItems: 5, nextOffset: null,
          sourceRange: "/query_contexts[0:5]", value: largeQueries },
        { pointer: "/catalog_revision", sourcePointer: "/catalog_revision", resultPointer: "/queries/1/value",
          found: true, complete: true, sourceRange: "/catalog_revision", value: "catalog-v1" }], caveats: [],
      }),
    }]),
    maxSteps: 2,
    model: { limits: { contextWindowTokens: 128_000, maxOutputTokens: 4_096 }, complete: async (input) => {
      calls += 1;
      if (calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "computer_read_file", arguments: { path: "context.json" } }] };
      const message = input.messages.find(message => message.role === "tool" && message.toolCallId === "read");
      assert.ok(message);
      firstModelReceipt = message.content;
      const receipt = JSON.parse(message.content) as Record<string, any>;
      assert.equal(receipt.schema, "agentloop.jsonRead/v1");
      assert.equal(receipt.valuesOmitted, true);
      assert.equal(receipt.queries[0].sourcePointer, "/query_contexts");
      assert.equal(receipt.queries[0].resultPointer, "/queries/0/value");
      assert.equal(receipt.queries[0].sourceRange, "/query_contexts[0:5]");
      assert.equal(receipt.queries[0].sourceComplete, true);
      assert.equal(receipt.queries[0].complete, false);
      assert.equal(receipt.queries[0].valueOmitted, true);
      assert.equal(receipt.queries[1].value, "catalog-v1", "a small sibling query survives the same first projection");
      assert.equal(receipt.queries[1].valueOmitted, undefined);
      const resultCall = receipt.queries[0].continuation.result.calls.find((call: any) => call.arguments.pointer.endsWith("/payload"));
      assert.deepEqual(resultCall, { name: "read_result", arguments: { resultId, pointer: "/queries/0/value/0/payload", characterOffset: 0, characterLimit: 12_000 } });
      const sourceCall = receipt.queries[0].continuation.source.calls.find((call: any) => call.arguments.select.queries[0].pointer.endsWith("/0"));
      assert.deepEqual(sourceCall, { name: "computer_read_file", arguments: { path: "context.json", expectedSha256: sha256,
        select: { kind: "json", queries: [{ pointer: "/query_contexts/0", propertyOffset: 0, propertyCount: 16 }], resume: [{ pointer: "/query_contexts", itemOffset: 1, itemCount: 5 }] } } });
      assert.match(receipt.projection.instruction, /resultPointer.*source pointer/i);
      return { content: "Projected continuations are usable.", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(output.output, "Projected continuations are usable.");
  assert.equal(calls, 2);
  const assembler = new ContextAssembler({ runId: "large-json-projection", systemPrompt: "Use exact evidence",
    runtimeContext: { phase: "execution", content: "state" }, model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 4_096 },
      complete: async () => { throw Error("No compaction needed"); } }, policy: { pruneProtectTokens: 100, preserveRecentTokens: 100 } });
  assembler.setPromptProjectionPolicy({ schema: "agentloop.promptProjectionPolicy/v1", policyId: "force-json-projection",
    mode: "custom", instruction: "retain JSON routing", adaptive: false, largeToolResultProjectionCharacters: 128, largeToolResultPreviewCharacters: 64 });
  const assembled = await assembler.assemble([
    { role: "assistant", content: "", toolCalls: [{ id: "read", name: "computer_read_file", arguments: { path: "context.json" } }] },
    { role: "tool", toolCallId: "read", name: "computer_read_file", content: firstModelReceipt, isError: false },
    { role: "assistant", content: "Use the continuation in the next turn. ".repeat(400) },
  ], []);
  const contextReceipt = JSON.parse(assembled.messages.find(message => message.role === "tool" && message.toolCallId === "read")!.content.split("\n\n")[0]!);
  assert.equal(contextReceipt.schema, "agentloop.contextJsonRead/v1");
  assert.equal(contextReceipt.queries[0].valueOmitted, true);
  assert.equal(contextReceipt.queries[1].value, "catalog-v1");
  assert.equal(contextReceipt.queries[0].continuation.result.calls[0].name, "read_result");
  assert.equal(contextReceipt.queries[0].continuation.source.calls[0].arguments.expectedSha256, sha256);
});
