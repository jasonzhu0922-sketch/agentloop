import { conversationDecisionArguments } from "../../../packages/agentloop/tests/fixtures/conversation-decision.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase, runtimePersistence, type ModelAdapter, type ModelResponse, type RuntimeTool } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import type { AgentContributions } from "../src/platform/agent-module.ts";
import { assertAgentContributions } from "../src/platform/module-contributions.ts";
import { model } from "./fixtures/platform-synthetic-model.ts";

async function fixture(t: test.TestContext, contributions: AgentContributions, adapter: ModelAdapter = model, agentId = "example") {
  const root = await mkdtemp(join(tmpdir(), "agent-module-contract-")), db = new AppDatabase(":memory:");
  t.after(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  const binding = { agentId, releaseId: "r1", storageDomainId: "private", runtimeId: "contract-host", protocolVersion: 2 as const };
  const options: Parameters<typeof createAgentRuntime>[0] = {
    runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: "module-contract",
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"), skillOptions: { skillDirectories: [] },
    runOptions: { modelFactory: () => adapter, modelKeys: ["fixture"], requireExplicitModel: true, assessmentMode: "auto_approve" },
    module: { manifest: { schema: "agentloop.agentManifest/v1", agentId, displayName: "Fixture", description: "Contract fixture", capabilities: [] }, prepare(context) {
      assert.deepEqual(Object.keys(context).sort(), ["deployment", "moduleConfig", "preparedSkills", "release", "workspaceRoot"]);
      assert.equal(context.preparedSkills, undefined);
      return contributions;
    } },
    deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId, releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
    authorize: async () => {}, moduleAccess: async () => ({ skillNames: ["*"] }),
    resourceImporter: () => ({ importForRun: async () => [] }), maxConcurrentRuns: 1, attachmentToken: "unused",
  };
  return { options, binding, db };
}

test("JS modules cannot override Host model, Planner, providers or Skill persistence", async t => {
  for (const key of ["modelFactory", "workPolicy", "plannerFactory", "planningExtensions", "tools", "toolExecutionPlugins", "runToolProvider", "runtimeCapabilitySnapshotProvider"]) {
    const f = await fixture(t, { runOptions: { [key]: () => {} } } as never);
    await assert.rejects(createAgentRuntime(f.options), /unsupported_agent_contribution/, key);
  }
  for (const contributions of [{ wrapModel: () => {} }, { selectSkills: () => [] }, { skillOptions: { store: {} } }]) {
    const f = await fixture(t, contributions as never);
    await assert.rejects(createAgentRuntime(f.options), /unsupported_agent_contribution/);
  }
});

test("focused domain context providers are bound to their single Agent identity", () => {
  const provider = { extensionId: "report-agent", project: async () => undefined };
  assert.doesNotThrow(() => assertAgentContributions({ domainContext: { mode: "focused", provider } }, "report-agent"));
  assert.throws(() => assertAgentContributions({ domainContext: { mode: "focused", provider } }, "data-agent"), /invalid_agent_domain_context/);
  assert.throws(() => assertAgentContributions({ domainContext: { mode: "focused" } }, "general-agent"), /invalid_agent_domain_context/);
});

test("module tools extend Host tools and reject ambiguous replacement", async t => {
  const tool = (name: string): RuntimeTool => ({ name, description: "Fixture", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true, parse: value => value, execute: async () => ({ ok: true }) });
  let startupArgumentCount = -1;
  const f = await fixture(t, { tools: [tool("module")], startup: async (...args: unknown[]) => { startupArgumentCount = args.length; } });
  f.options.runOptions.tools = [tool("host")];
  f.options.platformTools = [tool("platform")];
  const runtime = await createAgentRuntime(f.options);
  try { assert.equal(startupArgumentCount, 0); for (const name of ["host", "module", "platform"]) assert.ok(runtime.runs.configuredToolCatalog().some(item => item.name === name)); }
  finally { await runtime.close(); }
  const collision = await fixture(t, { tools: [tool("same")] });
  collision.options.runOptions.tools = [tool("same")];
  await assert.rejects(createAgentRuntime(collision.options), /duplicate_agent_tool/);
});

test("missing selected packages and sandbox weakening fail at assembly", async t => {
  for (const selection of ["docx", [null], [{ name: "test", origin: "agent", invocationMode: "mixed" }], [{ name: "docx", origin: "invented" }]]) {
    const malformed = await fixture(t, { skillSelection: selection } as never);
    await assert.rejects(createAgentRuntime(malformed.options), /invalid_agent_skill_selection/);
  }
  const missing = await fixture(t, { skillSelection: [{ name: "missing", origin: "kernel" }] });
  await assert.rejects(createAgentRuntime(missing.options), /selected_agent_skill_unavailable:kernel:missing/);
  const unsafe = await fixture(t, { runOptions: { computerCommandSandbox: { mode: "disabled" } } } as never);
  await assert.rejects(createAgentRuntime(unsafe.options), /agent_sandbox_required/);
});

for (const agentId of ["general-agent", "report-agent", "third-agent"]) for (const allowed of [true, false]) test(`${agentId} preserves trusted command policy (${allowed}) without module authorization or Skill action binding`, async t => {
  const call = (name: string, args: unknown): ModelResponse => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: name, name, arguments: args }] });
  const goal = "Create result.txt containing sandbox hello.";
  let turns = 0, commandHookCalls = 0;
  const adapter: ModelAdapter = { limits: model.limits, complete: async request => {
    if (request.tools.some(tool => tool.name === "submit_first_decision")) return call("submit_first_decision", conversationDecisionArguments(request, {
      mode: "execute",
      taskIntent: { fileRequests: [{ targetId: "result", purpose: goal, requestQuote: goal, kind: "document", format: "txt" }] },
      evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    }));
    if (request.tools.some(tool => tool.name === "submit_outcome_plan")) return call("submit_outcome_plan", {
      schema: "agentloop.planDraft/v2",
      leaves: [{ key: "produce", objective: goal, targetIds: ["result"],
        execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write", "workspace_command_computation"] } }],
    });
    if (++turns === 1) return call("computer_run_command", { command: "node", args: ["-e", 'require("node:fs").writeFileSync("result.txt","sandbox hello")'], cwd: ".", outputBindings: [{ path: "result.txt", targetId: "result" }] });
    if (turns === 2) return call("register_artifacts", { files: [{ path: "result.txt" }] });
    return { content: "Created result.txt with sandbox hello.", finishReason: "stop", toolCalls: [] };
  } };
  const contributions: AgentContributions = agentId === "third-agent" ? { authorizeTool: call => {
    if (call.tool.name === "computer_run_command") { commandHookCalls++; return { decision: "deny", code: "SHOULD_NOT_RUN", reason: "Commands belong to the sandbox" }; }
    return { decision: "allow" };
  } } : {};
  const f = await fixture(t, contributions, adapter, agentId), runtime = await createAgentRuntime(f.options);
  try {
    const envelope = { schema: "agentloop.runtimeDispatch/v2" as const, binding: f.binding, subject: { tenantId: "tenant", userId: "user" }, assignmentId: "command", dispatchKey: "command", conversationId: "command", input: goal, requestedModelKey: "fixture", allowDangerousTools: allowed, resourceRefs: [] };
    const accepted = await runtime.host.dispatch(envelope); await runtime.runs.whenRunIdle(accepted.remoteRunId);
    const actor = await runtime.ledger.actorFor(envelope), events = await runtime.runs.events(actor, accepted.remoteRunId);
    if (!allowed) {
      assert.equal((await runtime.host.getRun(accepted.remoteRunId)).status, "failed");
      assert.ok(!events.some(event => event.type === "tool.dispatched" && event.data.toolName === "computer_run_command"));
      assert.ok((events.find(event => event.type === "conversation.turn.resolved")?.data.taskIntent as any)?.deliverables.some((file: { surface: string }) => file.surface === "workspace_artifact"));
      assert.equal(commandHookCalls, 0);
      return;
    }
    assert.equal((await runtime.host.getRun(accepted.remoteRunId)).status, "completed", JSON.stringify(events.filter(event => /failed|error/.test(event.type))));
    assert.ok(events.some(event => event.type === "tool.completed" && event.data.toolName === "computer_run_command" && event.data.isError !== true));
    assert.ok((await runtime.host.artifacts(accepted.remoteRunId)).some(artifact => artifact.path === "result.txt" && artifact.bytes > 0));
    assert.equal(commandHookCalls, 0);
  } finally { await runtime.close(); }
});
