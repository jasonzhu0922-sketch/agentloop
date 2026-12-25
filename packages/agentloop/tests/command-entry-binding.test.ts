import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { rejectedDraft } from "../src/runtime/committed-decision-records.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";
import { workspaceInputs } from "../src/runtime/workspace-inputs.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";

const run = "computer_run_command", write = "computer_write_file", cwd = "@skills/example";
async function setup(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "command-root-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "work"), skill = join(root, "skill");
  await mkdir(workspace);
  await mkdir(skill);
  await writeFile(join(workspace, "prior.txt"), "bound");
  const grant = createCapabilityGrant({ runId: "run", actorUserId: "owner", depth: 0,
    workspaceRoot: workspace, artifactTargetIds: ["output"], allowedToolNames: [run, write], allowedSkillIds: ["example"],
    selectedFiles: [{ id: "prior", path: "prior.txt", sha256: "a".repeat(64) }],
    skillExecutionRoots: [{ id: "pkg", skillId: "example", name: "example", cwd, path: skill }] });
  const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(workspace, { executableAliases: { node: process.execPath } })));
  const tools = registry.materialize(grant);
  const save = async (source: string) => {
    const receipt = await tools.prepare({ id: "save", name: write, arguments: { path: "build.cjs", content: source, mode: "create" } }).execute({ grant });
    return workspaceInputs([{ toolName: write, toolCallId: "save", operationStatus: "succeeded", invocationStatus: "completed",
      result: JSON.stringify(receipt), isError: false }], grant, name => registry.getTool(name));
  };
  return { grant, workspace, skill, registry, tools, save };
}

test("5bd32b0f: rejected source is explicitly saved once and executed from the workspace", async t => {
  const { registry, workspace, grant } = await setup(t);
  const source = "const fs=require('fs');fs.writeFileSync('done.txt',fs.readFileSync('prior.txt'));\n//" + "source".repeat(250);
  const events: RuntimeEvent[] = [];
  let step = 0;
  const call = (id: string, name: string, args: object) => ({ finishReason: "tool_calls" as const, content: "",
    toolCalls: [{ id, name, arguments: args }] });
  const result = await runAgentLoop({ runId: grant.runId, grant, systemPrompt: "Create the file.", input: "Create done.txt", tools: registry,
    maxSteps: 6, emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, async complete(request) {
      step++;
      const catalog = JSON.stringify(request.tools);
      if (step === 1) {
        assert.doesNotMatch(catalog, /fromRejectedCall/);
        return call("draft", run, { command: "node", arguments: ["-e", source], cwd });
      }
      if (step === 2) {
        assert.match(catalog, /fromRejectedCall/);
        assert.ok(!catalog.includes(source));
        assert.match(JSON.stringify(request.messages), /invalid_tool_argument/);
        assert.match(JSON.stringify(request.messages), /conflictingField/);
        return call("save", write, { path: "build.cjs", mode: "create", content: { fromRejectedCall: "draft" } });
      }
      assert.doesNotMatch(catalog, /fromRejectedCall/);
      if (step === 3) {
        assert.equal(await readFile(join(workspace, "build.cjs"), "utf8"), source);
        return call("execute", run, { command: "node", args: ["@workspace/build.cjs"], outputBindings: [{ targetId: "output", path: "done.txt" }] });
      }
      return { content: "Built.", finishReason: "stop", toolCalls: [] };
    } } });
  assert.equal(result.output, "Built.");
  assert.equal(await readFile(join(workspace, "done.txt"), "utf8"), "bound");
  assert.equal(events.filter(e => e.type === "tool.dispatched" && e.data.toolName === run).length, 1);
  assert.equal(events.filter(e => e.type === "tool.rejected").length, 1);
  assert.deepEqual(events.filter(e => e.type === "execution.failure_circuit_recovered").map(e => e.data.toolCallId), ["execute"]);
  assert.equal(events.some(e => e.type === "tool.planned" && JSON.stringify(e.data).includes("draftGrant")), false);
});

test("only whole argv elements resolve; failed process paths survive the next decision", async t => {
  const { registry, skill, workspace, grant } = await setup(t);
  await writeFile(join(skill, "read.cjs"), "console.log(require('fs').readFileSync(process.argv[2],'utf8'))");
  let step = 0;
  await runAgentLoop({ runId: grant.runId, grant, systemPrompt: "Read prior.", input: "Read prior.", tools: registry,
    maxSteps: 5, model: { limits: TEST_MODEL_LIMITS, async complete(request) {
      step++;
      if (step === 2) {
        const history = JSON.stringify(request.messages);
        assert.match(history, /selectedWorkspaceInputs/);
        assert.match(history, /AGENTLOOP_WORKSPACE_ROOT/);
        assert.match(history, /ENOENT/);
      }
      if (step === 3) {
        assert.match(JSON.stringify(request.messages), /bound/);
        return { content: "Read.", finishReason: "stop", toolCalls: [] };
      }
      return { finishReason: "tool_calls", content: "", toolCalls: [{ id: "read" + step, name: run, arguments: {
        command: "node", cwd, args: ["read.cjs", step === 1 ? "prior.txt" : "@workspace/prior.txt"] } }] };
    } } });
  assert.equal(step, 3);
  assert.equal(await readFile(join(workspace, "prior.txt"), "utf8"), "bound");
});

test("workspace script pins, conflicting roots and package collisions", async t => {
  const { registry, workspace, skill, grant, save } = await setup(t);
  const inputs = await save("process.stdout.write('workspace')");
  assert.equal(inputs.length, 1);
  const tools = registry.materialize(grant, { workspaceInputs: inputs });
  const prepare = (args: string[], dir?: string) => tools.prepare({ id: "exec", name: run, arguments: { command: "node", args, cwd: dir ?? "." } });
  for (const argv of [["-e", "throw new Error()"], ["@workspace/build.cjs"]]) {
    assert.throws(() => prepare(argv, cwd), (error: any) => error.details?.path === "/cwd"
      && error.details.executionReceipt.startState === "not_started" && error.details.requestedPaths.selectedWorkspaceInputs[0] === "prior.txt");
  }
  const script = prepare(["build.cjs"]);
  await assert.rejects(prepare(["build.cjs"], cwd).execute({ grant }), (error: any) =>
    error.details?.executionReceipt.startState === "not_started" && error.details.requestedPaths.writtenWorkspaceScript === "build.cjs");
  assert.equal((await script.execute({ grant }) as any).stdout, "workspace");
  await writeFile(join(skill, "build.cjs"), "process.stdout.write('bundled')");
  assert.equal((await prepare(["build.cjs"], cwd).execute({ grant }) as any).stdout, "bundled");
  await writeFile(join(workspace, "build.cjs"), "throw new Error()");
  await assert.rejects(script.execute({ grant }), (error: any) => error.details.executionReceipt.startState === "not_started"
    && /changed after/.test(error.message));
  const different = createCapabilityGrant({ ...grant, runId: "another" });
  await assert.rejects(script.execute({ grant: different }), /no longer authorized/);
  const revoked = createCapabilityGrant({ ...grant, allowedToolNames: [run] });
  await assert.rejects(script.execute({ grant: revoked }), /no longer authorized/);
  const denied = createCapabilityGrant({ ...grant, skillExecutionRoots: [], allowedSkillIds: [] });
  await assert.rejects(prepare(["build.cjs"], cwd).execute({ grant: denied }), /not authorized/);
});

test("no runtime draft from truncated, ambiguous, already executed or older attempts", async () => {
  const call = { id: "a", name: run, arguments: { command: "node", args: ["-e", "source"] } };
  const event = { type: "assistant.committed", data: { finishReason: "tool_calls", toolCalls: [call] } };
  const reject = { type: "tool.rejected", data: { toolName: run, toolCallId: "a", code: "invalid_tool_argument", failurePhase: "prepare",
    executionReceipt: { startState: "not_started" } } };
  const evidence = { toolName: run, toolCallId: "a", failurePhase: "prepare" as const, invocationStatus: "rejected" as const, result: "", isError: true };
  assert.deepEqual(rejectedDraft([event, reject], evidence), call);
  for (const events of [[event, reject, event], [event, reject, { ...event, data: { toolCalls: [] } }],
    [{ ...event, data: { ...event.data, finishReason: "length" } }, reject],
    [event, { ...reject, data: { ...reject.data, executionReceipt: { startState: "started" } } }],
    [event, reject, { ...reject, type: "tool.completed" }]]) {
    assert.equal(rejectedDraft(events, evidence), undefined);
  }
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(Model.name + " command schema and repair scope on the wire", async t => {
  const { registry, grant, tools, save } = await setup(t);
  const sent: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json(Model === ResponsesModel ? { status: "completed", output_text: "OK" } :
      { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }] });
  });
  const model = new Model({ baseUrl: "https://example.test/v1", apiKey: "fixture", model: "custom-model", maxAttempts: 1, contextWindowTokens: 128000, maxOutputTokens: 4096 });
  const source = "process.stdout.write('private-draft')";
  const repair = registry.materialize(grant, { rejectedDraft: { name: run, id: "draft", arguments: { command: "node", arguments: ["-e", source] } } });
  assert.throws(() => repair.prepare({ name: write, id: "copy", arguments: { path: "bad.cjs", mode: "create", content: { fromRejectedCall: "wrong" } } }));
  for (const mode of ["append", "overwrite"]) {
    assert.throws(() => repair.prepare({ name: write, id: "copy", arguments: { path: "old.cjs", mode, content: { fromRejectedCall: "draft" } } }));
  }
  const after = registry.materialize(grant, { workspaceInputs: await save(source) });
  for (const current of [tools, repair, after]) {
    await model.complete({ runId: "run", phase: "execution", systemPrompt: "Fixed", promptLayout: "history-prefix-v2",
      messages: [{ role: "user", content: "Build file" }], tools: current.definitions });
  }
  assert.deepEqual(sent[0].tools, sent[2].tools);
  assert.match(JSON.stringify(sent[1].tools), /fromRejectedCall/);
  assert.doesNotMatch(JSON.stringify(sent), /private-draft/);
  for (const request of sent) {
    const tool = request.tools.map((t: any) => t.function ?? t).find((t: any) => t.name === run);
    assert.ok(tool.parameters.required.includes("args"));
    assert.equal(tool.parameters.properties.arguments, undefined);
  }
});


test("Python -c mistakes return the selected workspace input in the same rejection", async t => {
  const { grant, registry, tools, workspace } = await setup(t);
  const source = "from pathlib import Path\nprint(Path('prior.txt').read_text())";
  const draft = { id: "draft", name: run, arguments: { command: "python3", cwd, arguments: ["-c", source],
    outputBindings: [{ targetId: "output", path: "done.txt" }] } };
  assert.throws(() => tools.prepare(draft), (error: any) => error.details?.path === "/args"
    && error.details.conflictingField === "/cwd" && error.details.requestedPaths.selectedWorkspaceInputs[0] === "prior.txt"
    && !JSON.stringify(error.details).includes(workspace));
  const repair = registry.materialize(grant, { rejectedDraft: draft });
  const copy = repair.prepare({ id: "save", name: write, arguments: {
    path: "build.py", mode: "create", content: { fromRejectedCall: draft.id } } });
  await assert.rejects(copy.execute({ grant: createCapabilityGrant({ ...grant, runId: "another" }) }), /another grant/);
  await copy.execute({ grant });
  assert.equal(await readFile(join(workspace, "build.py"), "utf8"), source);
  const revoked = registry.materialize(createCapabilityGrant({ ...grant, allowedToolNames: [write] }), { rejectedDraft: draft });
  assert.doesNotMatch(JSON.stringify(revoked.definitions), /fromRejectedCall/);
  const ambiguous = registry.materialize(grant, { rejectedDraft: { ...draft,
    arguments: { ...draft.arguments, args: ["-c", "other"] } } });
  assert.doesNotMatch(JSON.stringify(ambiguous.definitions), /fromRejectedCall/);
});
