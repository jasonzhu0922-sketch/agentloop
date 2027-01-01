import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { AppDatabase, runtimePersistence, LlmProviderRegistry } from "@zhujun/agentloop";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import designModule from "../agents/design-agent/module.mjs";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";

// Real provider, fictional creative brief, isolated execution data. No running service is changed.
const root = await mkdtemp(join(tmpdir(), "design-agent-live-"));
const providers = await LlmProviderRegistry.fromConfigFile(resolve(process.env.LLM_PROVIDER_CONFIG_PATH ?? "config/llm-providers.json"));
const modelKey = process.env.VERIFICATION_MODEL_KEY ?? providers.modelKeys()[0]!;
const db = new AppDatabase(join(root, "runtime.sqlite"));
const binding = { agentId: "design-agent", releaseId: "design-source-check", storageDomainId: "isolated-verification", runtimeId: "design-live-verification", protocolVersion: 2 as const };
const runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: binding.runtimeId,
  workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"), skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, "skills") },
  module: designModule, executorRequirements: { nodeModules: ["sharp"] },
  deployment: { ...binding, endpoint: "http://isolated-verification", serviceTokenEnv: "VERIFICATION_TOKEN", modelKeys: [modelKey], capabilities: ["image", "html"] },
  release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: binding.releaseId, module: { specifier: "candidate-source", sha256: "1".repeat(64) }, kernel: "installed-host-kernel", skills: "candidate-source", python: "none", executionConfig: "isolated-design", modelKeys: [modelKey] },
  runOptions: { modelFactory: retry => providers.create(modelKey, retry), modelKeys: [modelKey], requireExplicitModel: true, stepCandidateControl: true,
    assessmentMode: "advisory", promptLayout: "history-prefix-v1", maxPlanningTurns: 4, maxSteps: 12 },
  authorize: async () => {}, moduleAccess: async () => ({ skillNames: ["*"] }), maxConcurrentRuns: 1,
  attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }),
});
const startedAt = Date.now(); let runId: string | undefined;
const deadline = setTimeout(() => { if (runId) void runtime.host.cancelRun(runId).catch(() => {}); }, 180000);
try {
  const envelope = { schema: "agentloop.runtimeDispatch/v2" as const, binding, subject: { tenantId: "verification", userId: "verification" }, assignmentId: "design-art", dispatchKey: "design-art", conversationId: "design-art",
    input: process.env.DESIGN_SVG_BRIEF ?? "为虚构海洋展画一张名为《海上来信》的竖版海报，尺寸 720×1080，夕阳、帆船、海浪，用几何剪纸风格。只交付一份可编辑的 SVG，文字和图形需要分组。", requestedModelKey: modelKey, allowDangerousTools: true, resourceRefs: [] };
  runId = (await runtime.host.dispatch(envelope)).remoteRunId;
  await runtime.runs.whenRunIdle(runId);
  const actor = await runtime.ledger.actorFor(envelope), run = await runtime.host.getRun(runId), events = await runtime.runs.events(actor, runId);
  const artifacts = await runtime.host.artifacts(runId);
  const requests = events.filter(event => event.type === "model.request.completed");
  const usage = requests.map(event => event.data.usage as Record<string, number> | undefined);
  const summary = { modelKey, runId, status: run.status, elapsedMs: Date.now() - startedAt, dataMode: "fictional", planningProtocol: "v2",
    resolverAttempts: events.filter(event => event.type === "conversation.turn.attempt_started").length,
    modelRequests: requests.length, usageReported: usage.filter(Boolean).length,
    usageCoverage: Object.fromEntries(["inputTokens", "outputTokens", "cacheReadInputTokens"].map(key => [key, usage.filter(item => typeof item?.[key] === "number").length])),
    usage: Object.fromEntries(["inputTokens", "outputTokens", "cacheReadInputTokens"].map(key => {
      const reported = usage.flatMap(item => typeof item?.[key] === "number" ? [item[key]] : []);
      return [key, reported.length ? reported.reduce((sum, value) => sum + value, 0) : null];
    })),
    failedEvents: events.filter(event => /failed$/.test(event.type)).map(event => ({ type: event.type, code: event.data.code ?? event.data.errorCode })),
    toolCalls: events.filter(event => event.type === "tool.completed").map(event => ({ name: event.data.toolName, isError: event.data.isError === true })),
    artifacts: artifacts.map(artifact => ({ path: artifact.path, bytes: artifact.bytes })),
    root };
  await writeFile(join(root, "summary.json"), JSON.stringify(summary, null, 2));
  process.stdout.write(JSON.stringify(summary) + "\n");
  if (run.status !== "completed" || !artifacts.some(artifact => artifact.path.endsWith(".svg") && artifact.bytes > 0)) process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  if (runId && !await runtime.canRetire()) await runtime.host.cancelRun(runId).catch(() => {});
  await runtime.close().catch(async () => { await runtime.runs.closeRunEvents(); await runtime.maintenance.close(); await runtime.history.close(); });
  await db.close();
}
