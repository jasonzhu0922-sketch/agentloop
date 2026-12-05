import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppDatabase, runtimePersistence, type ModelAdapter, type ModelInvocation } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import type { AgentModule } from "../src/platform/agent-module.ts";

const model: ModelAdapter = {
  limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
  async complete(input: ModelInvocation) {
    if (input.tools.some(tool => tool.name === "resolve_conversation_turn")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "intent", name: "resolve_conversation_turn", arguments: {
      mode: "reply", relation: "new_goal", inputMode: "none", effectiveGoal: "Reply with a greeting.",
      taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: false, deliverables: [{ targetId: "greeting", purpose: "Reply with a greeting.", expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
      evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    } }] };
    const assessment = input.tools.find(tool => tool.name === "submit_assessment");
    if (assessment) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "assessment", name: "submit_assessment", arguments: {
      criteria: (assessment.inputSchema as any).properties.criteria.items.properties.criterionId.enum.map((criterionId: string) => ({ criterionId, satisfied: true, rationale: "Greeting is present", evidenceRefs: ["candidateOutput"], contractCheck: { status: "valid", rationale: "Greeting requires no artifact" } })), skills: [], feedback: "", failedBoundary: null,
    } }] };
    return { content: "Synthetic greeting.", finishReason: "stop", toolCalls: [] };
  },
};

test("public factory assembles a third module on the real Kernel, isolates tenant actors and drains", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-platform-factory-")); const db = new AppDatabase(":memory:");
  const binding = { agentId: "third-module", releaseId: "r1", runtimeId: "third-host", storageDomainId: "private-domain", protocolVersion: 2 as const };
  let prepares = 0;
  const module: AgentModule = { manifest: { schema: "agentloop.agentManifest/v1", agentId: binding.agentId, displayName: "Synthetic third", description: "Synthetic test", capabilities: [] },
    prepare: () => { prepares++; return { runOptions: { systemPrompt: "Reply to synthetic fixtures truthfully." }, selectSkills: async (_subject, skills) => skills }; } };
  const runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: "fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") }, runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true, promptLayout: "history-prefix-v1" }, maxConcurrentRuns: 2, attachmentToken: "fixture-unused", module, deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] }, authorize: async () => {}, resourceImporter: () => ({ importForRun: async () => [] }),
  });
  try {
    assert.equal(prepares, 1);
    const envelope = (tenantId: string, id: string) => ({ schema: "agentloop.runtimeDispatch/v2" as const, binding, subject: { tenantId, userId: "same-user" }, assignmentId: id, dispatchKey: id, conversationId: id, input: "Hello", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
    const [a, b] = await Promise.all([runtime.host.dispatch(envelope("tenant-a", "a")), runtime.host.dispatch(envelope("tenant-b", "b"))]);
    assert.notEqual(a.remoteRunId, b.remoteRunId);
    const state = runtimePersistence(db);
    let rows = await state.records.find("runs");
    for (let i = 0; i < 100 && rows.some(r => r.status === "running"); i++) { await new Promise(resolve => setTimeout(resolve, 20)); rows = await state.records.find("runs"); }
    assert.equal(rows.length, 2); assert.notEqual(rows[0].owner_user_id, rows[1].owner_user_id);
    assert.ok(rows.every(r => r.status === "completed"), JSON.stringify(rows.map(r => ({ status: r.status, error: r.error_code }))));
    assert.equal((await runtime.host.getRun(a.remoteRunId)).output, "Synthetic greeting.");
    runtime.drain(); await assert.rejects(runtime.host.dispatch(envelope("tenant-a", "c")), /runtime_draining/);
  } finally { await runtime.close(); await db.close(); await rm(root, { recursive: true, force: true }); }
});
