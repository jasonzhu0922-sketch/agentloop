import { writeFile } from "node:fs/promises";
import { verificationModule, verifyDownload } from "./verification-module.ts";
import { resolve, join } from "node:path";
import { AppDatabase, runtimePersistence, LlmProviderRegistry } from "@zhujun/agentloop";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";

// Real provider, fictional creative brief, isolated execution data. No running service is changed.
const prototypes = new Map([
  ["booking", "制作一个精美的手机端工作坊预约交互原型，交付一个可直接打开的离线 HTML。陶艺课每人 48 元，初始 1 人，点击加号变成 2 人，实时显示合计 96 元。点击下一步进入确认页，返回仍保留人数，再确认预约后展示预约成功。"],
  ["approval", "制作一个精美的手机端请假审批交互原型，交付一个可直接打开的离线 HTML。待办列表初始 2 条，点击林溪的请假单进入详情，可返回列表。点击同意后弹出确认，取消不改变待办，确认后返回列表，待办变成 1 条，已办页能看到林溪已通过。"],
]);
const scenario = process.argv[2];
const prototype = prototypes.get(scenario);
if (scenario && !prototype) throw Error("Choose booking or approval, or omit the scenario for SVG");
const { root, moduleRoot, implementation, inventorySha256 } = await verificationModule("design-agent");
const providers = await LlmProviderRegistry.fromConfigFile(resolve(process.env.LLM_PROVIDER_CONFIG_PATH ?? "config/llm-providers.json"));
const modelKey = process.env.VERIFICATION_MODEL_KEY ?? providers.defaultModelKey;
const db = new AppDatabase(join(root, "runtime.sqlite"));
const binding = { agentId: "design-agent", releaseId: "design-source-check", storageDomainId: "isolated-verification", runtimeId: "design-live-verification", protocolVersion: 2 as const };
const runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: binding.runtimeId,
  workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"), skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, "skills") },
  module: implementation, moduleRoot,
  deployment: { ...binding, endpoint: "http://isolated-verification", serviceTokenEnv: "VERIFICATION_TOKEN", modelKeys: [modelKey], capabilities: ["image", "html"] },
  release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: binding.releaseId, module: { specifier: "module.mjs", sha256: inventorySha256 }, kernel: "installed-host-kernel", skills: "candidate-source", python: "none", executionConfig: "isolated-design", modelKeys: [modelKey] },
  runOptions: { modelFactory: retry => providers.create(modelKey, retry), modelKeys: [modelKey], requireExplicitModel: true, stepCandidateControl: true,
    assessmentMode: "advisory", promptLayout: "history-prefix-v1", maxPlanningTurns: 4, maxSteps: 12 },
  authorize: async () => {}, moduleAccess: async () => ({ skillNames: ["*"] }), maxConcurrentRuns: 1,
  attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }),
});
const startedAt = Date.now(); let runId: string | undefined;
const deadline = setTimeout(() => { if (runId) void runtime.host.cancelRun(runId).catch(() => {}); }, 180000);
try {
  const envelope = { schema: "agentloop.runtimeDispatch/v2" as const, binding, subject: { tenantId: "verification", userId: "verification" }, assignmentId: "design-art", dispatchKey: "design-art", conversationId: "design-art",
    input: prototype ?? process.env.DESIGN_SVG_BRIEF ?? "为虚构海洋展画一张名为《海上来信》的竖版海报，尺寸 720×1080，夕阳、帆船、海浪，用几何剪纸风格。只交付一份可编辑的 SVG，文字和图形需要分组。", requestedModelKey: modelKey, allowDangerousTools: true, resourceRefs: [] };
  runId = (await runtime.host.dispatch(envelope)).remoteRunId;
  await runtime.runs.whenRunIdle(runId);
  const actor = await runtime.ledger.actorFor(envelope), run = await runtime.host.getRun(runId), events = await runtime.runs.events(actor, runId);
  const artifacts = await runtime.host.artifacts(runId);
  const requests = events.filter(event => event.type === "model.request.completed");
  const usage = requests.map(event => event.data.usage as Record<string, number> | undefined);
  const summary = { inventorySha256, modelKey, runId, status: run.status, elapsedMs: Date.now() - startedAt, dataMode: "fictional", planningProtocol: "v2",
    scenario, turns: events.filter(event => event.type === "step.started").length,
    registrations: events.filter(event => event.type === "tool.planned" && event.data.toolName === "register_artifacts")
      .map(event => ({ step: event.data.step, automatic: !!event.data.runtimeOwned })),
    rejections: events.filter(event => event.type === "tool.failed" || event.type === "tool.rejected")
      .map(event => ({ step: event.data.step, tool: event.data.toolName })),
    resolverAttempts: events.filter(event => event.type === "conversation.turn.attempt_started").length,
    modelRequests: requests.length, usageReported: usage.filter(Boolean).length,
    usageCoverage: Object.fromEntries(["inputTokens", "outputTokens", "cacheReadInputTokens"].map(key => [key, usage.filter(item => typeof item?.[key] === "number").length])),
    usage: Object.fromEntries(["inputTokens", "outputTokens", "cacheReadInputTokens"].map(key => {
      const reported = usage.flatMap(item => typeof item?.[key] === "number" ? [item[key]] : []);
      return [key, reported.length ? reported.reduce((sum, value) => sum + value, 0) : null];
    })),
    failedEvents: events.filter(event => /failed$/.test(event.type)).map(event => ({ type: event.type, code: event.data.code ?? event.data.errorCode })),
    toolCalls: events.filter(event => event.type === "tool.completed").map(event => ({ name: event.data.toolName, isError: event.data.isError === true })),
    artifacts: artifacts.map(artifact => ({ path: artifact.path, bytes: artifact.bytes, role: artifact.role, sha256: artifact.sha256, versionId: artifact.registration?.versionId })),
    root };
  await writeFile(join(root, "summary.json"), JSON.stringify(summary, null, 2));
  process.stdout.write(JSON.stringify(summary) + "\n");
  const files = artifacts.filter(artifact => artifact.role === "final" && artifact.bytes > 0);
  if (run.status !== "completed" || files.length !== 1 || !files.some(file => prototype ? /\.html?$/i.test(file.path) : file.path.endsWith(".svg"))) process.exitCode = 1;
  else await verifyDownload(root, prototype ? "delivered.html" : "delivered.svg", files[0]!, (await runtime.host.readArtifact(runId, files[0]!.id)).content);
} finally {
  clearTimeout(deadline);
  if (runId && !await runtime.canRetire()) await runtime.host.cancelRun(runId).catch(() => {});
  await runtime.close().catch(async () => { await runtime.runs.closeRunEvents(); await runtime.maintenance.close(); await runtime.history.close(); });
  await db.close();
}
