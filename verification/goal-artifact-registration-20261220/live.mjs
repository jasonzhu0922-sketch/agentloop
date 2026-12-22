import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { parseEnv } from "node:util";
import { AppDatabase, RunService, SkillService, LlmProviderRegistry } from "../../packages/agentloop/src/index.ts";
import { CanonicalRunStateRepository } from "../../packages/agentloop/src/runtime/canonical-run-state-repository.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor, singleStepTestPlanner } from "../../packages/agentloop/tests/runtime-test-helpers.ts";

// All model-visible content is synthetic. The original Run is never resumed.
const env = parseEnv(await readFile("apps/agentloop-multi-runtime/.env", "utf8"));
const response = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", { method: "POST",
  headers: { authorization: "Bearer " + env.RUNTIME_DISPATCH_TOKEN, "content-type": "application/json" },
  body: JSON.stringify({ runtimeId: "general-01" }), signal: AbortSignal.timeout(8000) });
if (!response.ok) throw Error("Model catalog HTTP " + response.status);
const catalog = await response.json();
const key = "model-a658eeb0";
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const root = resolve("verification/goal-artifact-registration-20261220/live/" + Date.now());
await mkdir(root, { recursive: true });
const database = new AppDatabase(join(root, "runtime.sqlite"));
try {
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const seed = new RunService({ database, workspaceRoot, skills: new SkillService(database),
    plannerFactory: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ finishReason: "stop", toolCalls: [],
      content: "虚构花园散步路线：入口 → 池塘 → 温室。入口到池塘约100米，池塘到温室约150米。这是合成示例。需要的话，我可以把这条虚构路线画成一张 SVG 示意图供你下载。" }) }) });
  const prior = await seed.execute("owner", "说明一条虚构花园散步路线");
  await seed.closeRunEvents();
  const runs = new RunService({ database, workspaceRoot, skills: new SkillService(database),
    modelFactory: () => registry.create(key), defaultModelKey: key, assessmentMode: "model",
    stepCandidateControl: true, promptLayout: "history-prefix-v1", maxSteps: 10 });
  const started = await runs.startConversation("owner", "需要的", { conversationId: prior.conversationId, modelKey: key, allowDangerousTools: true });
  const timer = setTimeout(() => runs.cancel("owner", started.id), 180_000);
  try { await runs.whenRunIdle(started.id); } finally { clearTimeout(timer); }
  const run = await runs.get("owner", started.id);
  const events = await runs.events("owner", run.id);
  if (run.status !== "completed") {
    console.log(JSON.stringify({ status: run.status, error: run.error, events: events.filter(e => /failed|rejected|resolution/.test(e.type)).map(e => ({ type: e.type, data: e.data })) }));
  }
  const state = await new CanonicalRunStateRepository(database).get(run.id);
  const artifacts = await runs.processArtifacts("owner", run.id);
  const svg = artifacts.find(file => file.path.endsWith(".svg") && file.registration);
  const download = svg ? await runs.readProcessArtifact("owner", run.id, svg.id) : undefined;
  const report = { model: catalog.configuration.models[key].providerModel, runId: run.id, status: run.status,
    resolverRejections: events.filter(e => e.type === "conversation.turn.resolution_rejected").length,
    targets: Object.values(state.targets).map(({ targetId, surface, kind, format, status }) => ({ targetId, surface, kind, format, status })),
    calls: events.filter(e => e.type === "tool.planned").map(e => ({ tool: e.data.toolName, runtimeOwned: e.data.runtimeOwned === true })),
    modelRequests: events.filter(e => e.type === "model.request.completed").map(e => ({ phase: e.data.phase, usage: e.data.usage })),
    failedOperations: events.filter(e => ["tool.failed", "tool.rejected", "candidate.rejected"].includes(e.type)).map(e => ({ type: e.type, tool: e.data.toolName, code: e.data.code })),
    registered: !!svg, downloadedBytes: download?.content.length,
  };
  await writeFile(join(root, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ root, ...report }));
  await runs.closeRunEvents();
  if (run.status !== "completed" || !svg || !download?.content.toString().includes("<svg")) throw Error("Synthetic SVG goal was not delivered");
} finally { await database.close(); }
