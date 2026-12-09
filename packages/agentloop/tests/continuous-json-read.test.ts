import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { committedEventsForMessages } from "./runtime-test-helpers.ts";
import { projectJsonQueryNavigation } from "../src/runtime/json-read-continuation.ts";

for (const layout of ["stable-prefix-v1", "history-prefix-v1"] as const) test(`copied nextRead consumes omitted nested values before later rows: ${layout}`, async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "continuous-json-"));
  try {
    const fields = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`field/${i}~`, "exact text " + "x".repeat(i === 3 ? 19000 : 1700)]));
    const first = { id: "FIRST", nested: { fields } };
    await fs.writeFile(join(workspace, "source.json"), JSON.stringify({ rows: [first, { id: "LAST", amount: 42 }] }));
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "continuous", planId: "plan", stepId: "step", depth: 0,
      workspaceRoot: workspace, allowedToolNames: ["computer_read_file"], allowedSkillIds: [] });
    let calls = 0, readId = 0, reachedLast = false;
    const observed = new Map<string, unknown>();
    const capture = (pointer: string, value: unknown) => {
      observed.set(pointer, value);
      if (value && typeof value === "object") Object.entries(value).forEach(([key, child]) => capture(pointer + "/" + key.replace(/~/g, "~0").replace(/\//g, "~1"), child));
    };
    const result = await runAgentLoop({ runId: "continuous", grant, promptLayout: layout, maxSteps: 50,
      systemPrompt: "Read the selected exact values, then answer the last amount.", input: "Read both records completely, preserving the first record, and report the last amount.",
      tools: new ToolRegistry(createComputerTools(new ComputerExecutor(workspace))),
      model: { limits: { contextWindowTokens: 1000000, maxOutputTokens: 4096 }, complete: async request => {
        calls++;
        if (calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${++readId}`, name: "computer_read_file", arguments: {
          path: "source.json", select: { kind: "json", queries: [{ pointer: "/rows", itemCount: 2 }] },
        } }] };
        const message = request.messages.filter(m => m.role === "tool").at(-1)!;
        assert.ok(!message.isError, message.content);
        const receipt = JSON.parse(message.content.split("\n\n")[0]!); const query = receipt.queries[0];
        if (calls === 2) {
          assert.equal(query.valueOmitted, true);
          assert.equal(query.sourceNextRead.arguments.select.queries[0].itemOffset, 1);
          assert.equal(query.nextRead.arguments.select.queries[0].pointer, "/rows/0");
          assert.ok(query.nextRead.arguments.expectedSha256);
        }
        if (!query.valueOmitted) {
          if (query.selectionKind === "characters") {
            const old = String(observed.get(query.sourcePointer) ?? "");
            assert.equal(query.characterOffset, old.length);
            observed.set(query.sourcePointer, old + query.value);
          } else if (Array.isArray(query.value)) {
            query.value.forEach((v: unknown, i: number) => capture(query.sourcePointer + "/" + (query.offset + i), v));
            if (query.value.some((v: any) => v.id === "LAST")) {
              Object.entries(fields).forEach(([key, value]) => assert.equal(observed.get("/rows/0/nested/fields/" + key.replace(/~/g, "~0").replace(/\//g, "~1")), value));
              reachedLast = true;
            }
          } else capture(query.sourcePointer, query.value);
        }
        if (query.nextRead) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${++readId}`, ...query.nextRead }] };
        assert.equal(reachedLast, true);
        return { content: "The last amount is 42; all requested first-record fields were consumed.", finishReason: "stop", toolCalls: [] };
      } },
    });
    assert.match(result.output, /42/); assert.ok(calls < 40); assert.equal(reachedLast, true);
    assert.ok(result.toolEvidence.every(e => !e.isError));
  } finally { await fs.rm(workspace, { recursive: true, force: true }); }
});

test("secondary projection chooses the same pinned continuation without rewriting source pagination", () => {
  const value = [{ a: "x".repeat(30000), b: 42 }];
  const sourceNextRead = { name: "computer_read_file", arguments: { path: "source.json", expectedSha256: "a".repeat(64),
    select: { kind: "json", queries: [{ pointer: "/rows", itemOffset: 1 }] } } };
  const query = { pointer: "/rows", sourcePointer: "/rows", value, offset: 0, returned: 1, totalItems: 2, nextRead: sourceNextRead };
  const navigation = projectJsonQueryNavigation({ path: "source.json", sha256: "a".repeat(64) }, query, true);
  assert.deepEqual(navigation.sourceNextRead, sourceNextRead);
  assert.equal(navigation.nextRead.arguments.select.queries[0].pointer, "/rows/0");
  assert.equal(navigation.nextRead.arguments.select.resume[0].itemOffset, 1);
  assert.equal(query.nextRead, sourceNextRead);
});

test("reloaded history projection continues exact escaped text and can select unrelated small values directly", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "continuous-history-"));
  try {
    const exact = "\u0000\n\"\\😀".repeat(5000);
    await fs.writeFile(join(workspace, "source.json"), JSON.stringify({ large: exact, relevant: { answer: 42 } }));
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "reload", planId: "plan", stepId: "step", depth: 0,
      allowedToolNames: ["computer_read_file"], allowedSkillIds: [] });
    const tools = new ToolRegistry(createComputerTools(new ComputerExecutor(workspace))).materialize(grant);
    const args = { path: "source.json", select: { kind: "json", queries: [{ pointer: "/large" }, { pointer: "/relevant" }] } };
    const receipt: any = await tools.prepare({ id: "initial", name: "computer_read_file", arguments: args }).execute({ grant });
    const messages: any[] = JSON.parse(JSON.stringify([
      { role: "user", content: "Read the exact requested text and the answer." },
      { role: "assistant", content: "", toolCalls: [{ id: "initial", name: "computer_read_file", arguments: args }] },
      { role: "tool", name: "computer_read_file", toolCallId: "initial", content: JSON.stringify(receipt), isError: false },
      { role: "assistant", content: "The first selection is historical; continue its missing exact text." },
    ]));
    const assembler = new ContextAssembler({ runId: "reload", systemPrompt: "Read exact values.", runtimeContext: { phase: "execution", content: "Current authorized file only." }, model: {
      limits: { contextWindowTokens: 1000000, maxOutputTokens: 4096 }, complete: async () => { throw new Error("unused"); },
    }, decisionEvents: () => committedEventsForMessages(messages) });
    const projected = await assembler.assemble(messages, []);
    const visible = JSON.parse(projected.messages.find(m => m.role === "tool")!.content.split("\n\n")[0]!);
    assert.equal(visible.queries[0].valueOmitted, true);
    assert.deepEqual(visible.queries[1].value, { answer: 42 });
    assert.equal(receipt.queries[0].value, exact);
    let call = visible.queries[0].nextRead, observed = "", pages = 0;
    while (call) {
      const next: any = await tools.prepare({ id: `text-${pages++}`, ...call }).execute({ grant });
      const q = next.queries[0];
      assert.ok(JSON.stringify(q.value).length < 12000, "even escaped text fits model transport");
      assert.equal(q.characterOffset, observed.length); observed += q.value; call = q.nextRead;
    }
    assert.equal(observed, exact);
    assert.ok(pages < 40);
    // The continuation is optional; selecting a known relevant value does not scan the text.
    const selected: any = await tools.prepare({ id: "select", name: "computer_read_file", arguments: { path: "source.json",
      expectedSha256: receipt.sha256, select: { kind: "json", queries: [{ pointer: "/relevant/answer" }] } } }).execute({ grant });
    assert.equal(selected.queries[0].value, 42); assert.equal(selected.queries[0].nextRead, undefined);
  } finally { await fs.rm(workspace, { recursive: true, force: true }); }
});
