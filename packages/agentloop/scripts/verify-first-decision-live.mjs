// Isolated synthetic acceptance against an explicitly selected configured model.
// No source Runs, user files, installed Skills or business systems are read.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import JSZip from "jszip";
import { parseEnv } from "node:util";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { FileRuntimeArchiveStore } from "../src/storage/runtime-record-maintenance.ts";
import { singleStepTestPlanner, TEST_MODEL_LIMITS } from "../tests/runtime-test-helpers.ts";

const key = process.argv[2];
if (!key) throw Error("Pass the configured test model key");
const env = { ...parseEnv(await readFile("apps/agentloop-multi-runtime/.env", "utf8")), ...process.env };
const config = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", {
  method: "POST", headers: { authorization: "Bearer " + env.RUNTIME_DISPATCH_TOKEN, "content-type": "application/json" },
  body: JSON.stringify({ runtimeId: "general-01" }), signal: AbortSignal.timeout(10000), redirect: "error",
});
if (!config.ok) throw Error("Model configuration unavailable, HTTP " + config.status);
const catalog = await config.json();
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const fixtures = {
  reply: "三角形有几条边？只回答阿拉伯数字。",
  query: "查一下样本账户当前余额，只回答数字。",
  required: "必须调用名为 fixture_missing_service 的 MCP 服务来生成 DOCX 文件，不能换其他服务。",
  upload: "对附件中全部数据行的 amount 列求和，只回答合计数字。",
  history: "把结果生成一份分析报告文件，docx 格式",
  historyHtml: "把结果生成一份自包含 HTML 文件，保留数据。",
  followup: "这个布局不好看，你用 html 格式来展现吧，保留原来的数据，给我文件。",
};
const scenarios = process.argv.includes("--history-docx") ? ["history"]
  : process.argv.includes("--history") ? ["history", "historyHtml"]
  : process.argv.includes("--followup") ? ["followup"]
  : process.argv.includes("--required") ? ["required"]
  : process.argv.includes("--constraints") ? ["required", "upload"] : ["reply", "query"];
for (const scenario of scenarios) {
  const query = scenario === "query";
  const root = await mkdtemp(join(tmpdir(), "first-decision-live-"));
  const database = new AppDatabase(":memory:");
  let reads = 0;
  const tool = { name: "sample_balance", description: "读取样本账户当前余额（元）。", effect: "read", replaySafe: true,
    source: { id: "sample", transport: "mcp" }, inputSchema: { type: "object", additionalProperties: false, properties: {} },
    capabilities: [{ id: "sample.balance", category: "lookup", description: "查询样本账户当前余额" }],
    parse: value => value, execute: async () => {
      reads++;
      return { balance: 4279, evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
        evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
    } };
  const history = scenario === "history" || scenario === "historyHtml";
  const followup = scenario === "followup" || history;
  const artifactArchiveStore = new FileRuntimeArchiveStore(join(root, "archive"));
  const runs = new RunService({ database, workspaceRoot: root, skills: new SkillService(database), artifactArchiveStore,
    ...(followup ? { toolExecutionPlugins: [{ id: "fixture.files", version: "1",
      evaluate: ({ tool }) => ["read_result", "convert_artifact", "computer_read_file", "computer_write_file", "computer_list_directory", "computer_find_files", "verify_artifact_acceptance", "register_artifacts"].includes(tool.name)
        ? { decision: "allow" } : { decision: "deny", code: "FIXTURE_SCOPE", reason: "Only isolated input reads, file work, conversion and delivery." } }] } : {}),
    tools: query ? [tool] : [], assessmentMode: "auto_approve", modelFactory: () => registry.create(key),
    stepCandidateControl: true, maxSteps: followup ? 7 : 4, promptLayout: "history-prefix-v1" });
  try {
    const actor = "isolated-candidate";
    let conversationId;
    let producer;
    if (history) {
      let answer = "";
      const seed = new RunService({ database, workspaceRoot: root, skills: new SkillService(database), artifactArchiveStore,
        assessmentMode: "auto_approve", plannerFactory: singleStepTestPlanner, modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () =>
          ({ content: answer, finishReason: "stop", toolCalls: [] }) }) });
      for (let i = 0; i < 8; i++) {
        answer = i < 6 ? "样例编号 " + i : i === 6 ? "未提供可核对的分组数据，无法进行分析。"
          : "分组统计完成。北区 3172 件，南区 4263 件，南区多 1091 件。";
        const prior = await seed.execute(actor, i < 6 ? "列出样例编号 " + i : "分析附件中的分组数量差异。", { conversationId });
        await seed.whenRunIdle(prior.id);
        if (prior.status !== "completed") throw Error("Missing fixture outcome");
        conversationId = prior.conversationId;
        producer = prior.id;
      }
      await seed.closeRunEvents();
    } else if (followup) {
      // Seed an actual delivered file. A later registration alone would leave
      // the previous formal result as a chat acknowledgement.
      let wrote = false;
      const seed = new RunService({ database, workspaceRoot: root, skills: new SkillService(database), artifactArchiveStore,
        assessmentMode: "auto_approve", modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          const control = (name, args) => ({ content: "", finishReason: "tool_calls",
            toolCalls: [{ id: name, name, arguments: args }] });
          if (request.phase === "planning") return control("resolve_conversation_turn", {
            mode: "execute", taskIntent: { deliverables: [{ targetId: "report", purpose: "区域销售报告", format: "md" }] },
            evidenceStrategy: "none", requiredCapabilityReferences: [],
          });
          if (!wrote) {
            wrote = true;
            return control("computer_write_file", { path: "report.md", deliveryTargetId: "report",
              content: "# 区域销售报告\n\n北区 3172 元，南区 4263 元。" });
          }
          return { content: "区域销售报告已生成，见 report.md。", finishReason: "stop", toolCalls: [] };
        } }) });
      const prior = await seed.executeConversation(actor, "请生成一份区域销售报告，交付 Markdown 文件。", { allowDangerousTools: true });
      await seed.whenRunIdle(prior.id);
      conversationId = prior.conversationId;
      const files = await seed.processArtifacts(actor, prior.id);
      if (!files.some(file => file.path === "report.md" && file.verification?.delivery === "committed"))
        throw Error("Fixture prior file was not formally delivered");
      await seed.closeRunEvents();
    }
    const upload = scenario === "upload" ? await runs.uploadSource(actor, {
      originalName: "sample.csv", content: Buffer.from("code,amount\nA,27\nB,45\nC,11\n"),
    }) : undefined;
    const run = await runs.startConversation(actor, fixtures[scenario],
      { modelKey: key, allowDangerousTools: followup, conversationId, ...(upload ? { sourceIds: [upload.id] } : {}) });
    const timer = setTimeout(() => void runs.cancel(actor, run.id), 150000);
    try { await runs.whenRunIdle(run.id); } finally { clearTimeout(timer); }
    const result = await runs.get(actor, run.id);
    const events = await runs.events(actor, run.id);
    const requests = events.filter(e => e.type === "model.request.completed").map(e => ({
      phase: e.data.phase, purpose: e.data.purpose, usage: e.data.usage }));
    const missing = events.find(e => e.type === "planning.capability.unavailable")?.data.missingCapabilities;
    const resolution = events.find(e => e.type === "conversation.turn.resolved")?.data;
    let delivered = false;
    if (followup && result.status === "completed") {
      for (const file of await runs.processArtifacts(actor, run.id)) {
        if (file.verification?.delivery !== "committed") continue;
        const docx = scenario === "history";
        if (!(docx ? /\.docx$/i : /\.html?$/i).test(file.path)) continue;
        const bytes = (await runs.readProcessArtifact(actor, run.id, file.id)).content;
        const text = (docx ? await (await JSZip.loadAsync(bytes)).file("word/document.xml").async("string")
          : bytes.toString("utf8")).replaceAll(",", "");
        delivered ||= (docx ? /<w:document\b/.test(text) : /<html\b/i.test(text)) && text.includes("3172") && text.includes("4263");
      }
    }
    const correct = history ? resolution?.inputMode === "prior_result" && !!resolution.targetResult
      && resolution.targetRunId === producer && delivered
      : followup ? delivered && resolution?.inputMode === "prior_artifact" && resolution?.targetArtifact?.path === "report.md"
      : scenario === "required"
      ? result.status === "failed" && missing?.length === 1 && missing[0].reference === "fixture_missing_service"
        && resolution?.taskIntent?.deliverables?.some(item => item.format?.toLowerCase() === "docx")
      : result.status === "completed" && result.output?.trim() === (query ? "4279" : upload ? "83" : "3")
        && reads === Number(query) && (!upload || resolution?.requiredUploadedSourceIds?.includes(upload.id));
    console.log(JSON.stringify({ scenario, correct,
      ...(history ? { boundary: "delivery", selectedProducer: resolution?.targetRunId === producer,
        corrections: events.filter(e => e.type === "conversation.turn.resolution_rejected").length,
        rejected: events.filter(e => e.type === "conversation.turn.resolution_rejected").map(({ data }) => ({
          relation: data.relation, input: data.inputMode, boundary: data.boundary,
          fields: data.fieldDiagnostics?.map(item => item.pointer),
        })) } : {}), status: result.status, reads, requests,
      ...(followup ? { delivered, inputMode: resolution?.inputMode } : {}),
      missing: missing?.map(({ kind, reference }) => ({ kind, reference })), coverage: resolution?.uploadCoverage?.map(item => item.kind),
      formats: resolution?.taskIntent?.deliverables?.map(({ kind, surface, format, recommendedFormat }) => ({ kind, surface, format, recommendedFormat })),
      work: events.filter(e => ["assistant.committed","work.transition.applied","plan.admitted","conversation.turn.resolved"].includes(e.type))
        .map(e => ({ type: e.type, mode: e.data.mode, kind: e.data.kind,
          calls: e.data.toolCalls?.map(call => call.name), finish: e.data.finishReason })),
      methods: (await runs.plan(actor, run.id).catch(() => undefined))?.plan?.steps.map(step => step.requiredCapabilities),
      issues: events.filter(e => /failed|rejected/.test(e.type)).map(e => [e.type, e.data.code]) }));
    if (!correct || !followup && !upload && requests.length !== (query ? 3 : 1)) process.exitCode = 1;
  } finally {
    await runs.closeRunEvents(); await database.close();
    await rm(root, { recursive: true, force: true });
  }
}
