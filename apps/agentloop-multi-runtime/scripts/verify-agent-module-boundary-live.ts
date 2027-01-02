import { writeFile } from "node:fs/promises";
import { verificationModule, verifyDownload } from "./verification-module.ts";
import { resolve, join } from "node:path";
import { AppDatabase, runtimePersistence, LlmProviderRegistry } from "@zhujun/agentloop";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { reportMcpFixture } from "./report-mcp-fixture.ts";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";

// Real provider, explicit mock business source, isolated execution data. No running service is changed.
const { root, moduleRoot, implementation, inventorySha256 } = await verificationModule("report-agent");
const providers = await LlmProviderRegistry.fromConfigFile(resolve(process.env.LLM_PROVIDER_CONFIG_PATH ?? "config/llm-providers.json"));
const modelKey = process.env.VERIFICATION_MODEL_KEY ?? providers.defaultModelKey;
const db = new AppDatabase(join(root, "runtime.sqlite"));
const python = resolve(process.env.REPORT_MODULE_PYTHON ?? "data/report-runtime-python/bin/python");
const fixture = await reportMcpFixture(python, moduleRoot);
try {
  await verifyReport();
} finally {
  await fixture.close();
  await db.close();
}

async function verifyReport() {
  const binding = { agentId: "report-agent", releaseId: "report-live-verification", storageDomainId: "isolated-verification", runtimeId: "report-live-verification", protocolVersion: 2 as const };
  const runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: binding.runtimeId,
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"), skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, "skills") },
    module: implementation, moduleRoot, moduleConfig: { python }, platformTools: fixture.tools,
    deployment: { ...binding, endpoint: "http://isolated-verification", serviceTokenEnv: "VERIFICATION_TOKEN", modelKeys: [modelKey], capabilities: ["document", "python"] },
    release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: binding.releaseId, module: { specifier: "module.mjs", sha256: inventorySha256 }, kernel: "installed-host-kernel", skills: "candidate-source", python: "existing-report-venv", executionConfig: "isolated-mock", modelKeys: [modelKey] },
    runOptions: { modelFactory: retry => providers.create(modelKey, retry), modelKeys: [modelKey], requireExplicitModel: true, stepCandidateControl: true,
      assessmentMode: "advisory", promptLayout: "history-prefix-v1", maxPlanningTurns: 4, maxSteps: 12 },
    authorize: async () => {}, moduleAccess: async () => ({ skillNames: ["prepay-overdue-report"] }), maxConcurrentRuns: 1,
    attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }),
  });
  const startedAt = Date.now(); let runId: string | undefined;
  const deadline = setTimeout(() => { if (runId) void runtime.host.cancelRun(runId).catch(() => {}); }, 180000);
  try {
    const envelope = { schema: "agentloop.runtimeDispatch/v2" as const, binding, subject: { tenantId: "verification", userId: "verification" }, assignmentId: "report-mock", dispatchKey: "report-mock", conversationId: "report-mock",
      input: "为账套代码 DEMO001 生成 2026 年 9 月的预付账款超期提示报告，每个账套一份 DOCX。使用已配置的模拟业务数据，并如实标注模拟数据。", requestedModelKey: modelKey, allowDangerousTools: true, resourceRefs: [] };
    runId = (await runtime.host.dispatch(envelope)).remoteRunId;
    await runtime.runs.whenRunIdle(runId);
    const actor = await runtime.ledger.actorFor(envelope), run = await runtime.host.getRun(runId), events = await runtime.runs.events(actor, runId);
    const artifacts = await runtime.host.artifacts(runId);
    const requests = events.filter(event => event.type === "model.request.completed");
    const usage = requests.map(event => event.data.usage as Record<string, number> | undefined);
    const summary = { inventorySha256, modelKey, runId, status: run.status, elapsedMs: Date.now() - startedAt, dataMode: "synthetic-mcp", directoryCalls: fixture.state.directoryCalls, sourceCalls: fixture.state.sourceCalls, planningProtocol: "v2",
      planningAttempts: events.filter(event => event.type === "planning.started").length,
      modelRequests: requests.length, usageReported: usage.filter(Boolean).length,
      usageCoverage: Object.fromEntries(["inputTokens", "outputTokens", "cacheReadInputTokens"].map(key => [key, usage.filter(item => typeof item?.[key] === "number").length])),
      usage: Object.fromEntries(["inputTokens", "outputTokens", "cacheReadInputTokens"].map(key => {
        const reported = usage.flatMap(item => typeof item?.[key] === "number" ? [item[key]] : []);
        return [key, reported.length ? reported.reduce((sum, value) => sum + value, 0) : null];
      })),
      failedEvents: events.filter(event => /failed$/.test(event.type)).map(event => ({ type: event.type, code: event.data.code ?? event.data.errorCode })),
      toolCalls: events.filter(event => event.type === "tool.completed").map(event => ({ name: event.data.toolName, isError: event.data.isError === true })),
      artifacts: artifacts.map(artifact => ({ path: artifact.path, bytes: artifact.bytes, role: artifact.role, sha256: artifact.sha256, versionId: artifact.registration?.versionId })),
      finalMockLabel: /模拟/.test(run.output ?? ""), root };
    await writeFile(join(root, "summary.json"), JSON.stringify(summary, null, 2));
    process.stdout.write(JSON.stringify(summary) + "\n");
    const files = artifacts.filter(artifact => artifact.role === "final");
    if (!fixture.state.directoryCalls || !fixture.state.sourceCalls || run.status !== "completed" || files.length !== 1 || !files[0]!.path.endsWith(".docx") || !files[0]!.bytes || !summary.finalMockLabel) process.exitCode = 1;
    else await verifyDownload(root, "delivered.docx", files[0]!, (await runtime.host.readArtifact(runId, files[0]!.id)).content);
  } finally {
    clearTimeout(deadline);
    if (runId && !await runtime.canRetire()) await runtime.host.cancelRun(runId).catch(() => {});
    await runtime.close().catch(async () => { await runtime.runs.closeRunEvents(); await runtime.maintenance.close(); await runtime.history.close(); });
  }
}
