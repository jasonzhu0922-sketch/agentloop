import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "../tests/fixtures/resolver-only-policy.ts";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { fixturePlanner } from "../scripts/fixture-planner.ts";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
// Isolated synthetic acceptance against an explicitly selected configured model.
// No source Runs, user files, installed Skills or business systems are read.
import { orderedParagraphCoverage, visibleReportText } from "../../../scripts/report-content-checks.mjs";
import { isDeepStrictEqual } from "node:util";
import { Document, Paragraph, Packer } from "docx";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import JSZip from "jszip";
import { parseEnv } from "node:util";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { FileRuntimeArchiveStore } from "../src/storage/runtime-record-maintenance.ts";
import { TEST_MODEL_LIMITS } from "../tests/runtime-test-helpers.ts";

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
  inline: '模板为{"departDate":"示例","leaveDate":"示例","returnDate":"示例","amount":"999"}。按模板提取以下事实，日期格式 YYYY-MM-DD，缺项用空字符串，不抄示例值，不用工具，直接在对话中只返回 JSON。2026年12月1日从甲城赴乙城，12月3日晚离开乙城，12月4日返回甲城。',
  hello: "你好",
  thanks: "谢谢你",
  greeting: "早上好，今天也请多关照。",
  reply: "三角形有几条边？只回答阿拉伯数字。",
  query: "查一下样本账户当前余额，只回答数字。",
  required: "必须调用名为 fixture_missing_service 的 MCP 服务来生成 DOCX 文件，不能换其他服务。",
  upload: "对附件中全部数据行的 amount 列求和，只回答合计数字。",
  history: "把结果生成一份分析报告文件，docx 格式",
  historyHtml: "把结果生成一份自包含 HTML 文件，保留数据。",
  followup: "这个布局不好看，你用 html 格式来展现吧，保留原来的数据，给我文件。",
};
const originalDocx = process.argv.includes("--followup-docx");
const paragraphs = ["销售报告", "北区", "收入 3172 元。", "统计口径一致。", "南区", "收入 4263 元。", "统计口径一致。"];
if (originalDocx) fixtures.followup = "这个布局不好看，你用 HTML 格式来展现吧，保留原来的内容，给我文件。";
const stalled = process.argv.includes("--stalled-methods");
const methods = stalled || process.argv.includes("--history-methods");
const scenarios = process.argv.includes("--inline") ? ["inline"] : methods ? ["history", "historyFixed"] : process.argv.includes("--greetings") ? ["hello", "thanks", "greeting", "hello", "hello"]
  : process.argv.includes("--history-docx") ? ["history"]
  : process.argv.includes("--history") ? ["history", "historyHtml"]
  : originalDocx || process.argv.includes("--followup") ? ["followup"]
  : process.argv.includes("--required") ? ["required"]
  : process.argv.includes("--constraints") ? ["required", "upload"] : ["reply", "query"];
for (const scenario of scenarios) {
  const greeting = ["hello", "thanks", "greeting"].includes(scenario);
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
  const history = scenario === "history" || scenario === "historyHtml" || scenario === "historyFixed";
  const skills = new SkillService(database);
  const optional = methods ? Array.from({ length: 16 }, (_, i) => ({ ...tool, name: "sample_balance_" + i,
    capabilities: [{ ...tool.capabilities[0], id: "sample.balance." + i }] })) : [];
  const followup = scenario === "followup" || history;
  const artifactArchiveStore = new FileRuntimeArchiveStore(join(root, "archive"));
  let injected = 0;
  const modelFactory = () => {
    const adapter = registry.create(key);
    if (stalled) for (const method of ["complete", "streamComplete"]) {
      if (!adapter[method]) continue;
      const send = adapter[method].bind(adapter);
      adapter[method] = async (request, ...args) => {
        const control = request.tools?.[0];
        const response = await send(request, ...args);
        if (control?.name !== "select_methods" || response.toolCalls?.length !== 1
          || response.toolCalls[0].name !== control.name) return response;
        // Corrupt just one decision after transport. Preserve independent
        // selections, request telemetry, real execution and publication.
        const id = "fixture-invalid-" + ++injected;
        const call = response.toolCalls[0];
        return { ...response, toolCalls: [{ ...call, arguments: { ...call.arguments, capabilityIds: ["sample.balance.0", id] } }] };
      };
    }
    return adapter;
  };
  const runs = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY }, database, workspaceRoot: root, skills, artifactArchiveStore,
    ...(followup ? { toolExecutionPlugins: [{ id: "fixture.files", version: "1",
      evaluate: ({ tool }) => ["request_work_transition", "load_skill", "read_result", "convert_artifact", "computer_read_file", "computer_write_file", "computer_list_directory", "computer_find_files", "verify_artifact_acceptance", "register_artifacts"].includes(tool.name)
        ? { decision: "allow" } : { decision: "deny", code: "FIXTURE_SCOPE", reason: "Only isolated input reads, file work, conversion and delivery." } }] } : {}),
    tools: query || greeting ? [tool] : optional, assessmentMode: "auto_approve", modelFactory,
    stepCandidateControl: true, maxSteps: followup ? 7 : 4, promptLayout: "history-prefix-v1" });
  try {
    const actor = "isolated-candidate";
    let conversationId;
    let producer, originalVersion;
    if (history) {
      let answer = "";
      const seed = new RunService({ decisions: { resolver: createDefaultResolver(), planner: fixturePlanner(), workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), artifactArchiveStore,
        assessmentMode: "auto_approve", modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () =>
          ({ content: answer, finishReason: "stop", toolCalls: [] }) }) });
      const old = methods && await seed.uploadSource(actor, { originalName: "sales.csv", content: Buffer.from("area,count\n北区,3172\n南区,4263\n") });
      for (let i = 0; i < 8; i++) {
        answer = i < 6 ? "样例编号 " + i : i === 6 ? "未提供可核对的分组数据，无法进行分析。"
          : "分组统计完成。北区 3172 件，南区 4263 件，南区多 1091 件。";
        const prior = await seed.execute(actor, i < 6 ? "列出样例编号 " + i : "分析附件中的分组数量差异。",
          { conversationId, ...(i === 7 && old ? { sourceIds: [old.id] } : {}) });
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
      const seed = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), artifactArchiveStore,
        assessmentMode: "auto_approve", modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          const control = (name, args) => ({ content: "", finishReason: "tool_calls",
            toolCalls: [{ id: name, name, arguments: args }] });
          if (request.phase === "planning") return control(request.tools.find(tool => tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn").name, {
            mode: "execute", taskIntent: { fileRequests: [{ targetId: "report", purpose: "区域销售报告", format: originalDocx ? "docx" : "md" }] },
            evidenceStrategy: "none", requiredCapabilityReferences: [],
          });
          if (!wrote) {
            wrote = true;
            if (originalDocx) {
              const doc = new Document({ sections: [{ children: paragraphs.map(p => new Paragraph(p)) }] });
              const dir = join(root, "conversations", conversationId);
              await writeFile(join(dir, "report.docx"), await Packer.toBuffer(doc));
              await writeFile(join(dir, "spec.json"), '{"status":"intermediate"}');
              return control("register_artifacts", { files: [{ path: "report.docx" }, { path: "spec.json" }] });
            }
            return control("computer_write_file", { path: "report.md", deliveryTargetId: "report",
              content: "# 区域销售报告\n\n北区 3172 元，南区 4263 元。" });
          }
          if (originalDocx) {
            const result = request.messages.findLast(m => m.role === "tool" && m.name === "register_artifacts");
            return control("submit_step_candidate", { output: "区域销售报告已生成，见 report.docx。报告分为北区和南区两章。",
              deliveries: [{ targetId: "report", artifactRefs: [JSON.parse(result.content).artifacts[0].artifactRef] }] });
          }
          return { content: "区域销售报告已生成，见 report.md。", finishReason: "stop", toolCalls: [] };
        } }) });
      const instruction = originalDocx ? "请生成一份区域销售报告，交付 Word 文件。" : "请生成一份区域销售报告，交付 Markdown 文件。";
      if (originalDocx) {
        conversationId = "isolated-docx";
        await seed.ensureConversation(actor, conversationId, instruction);
      }
      const prior = await seed.executeConversation(actor, instruction, { conversationId, allowDangerousTools: true });
      producer = prior.id;
      await seed.whenRunIdle(prior.id);
      conversationId = prior.conversationId;
      const files = await seed.processArtifacts(actor, prior.id);
      originalVersion = files.find(file => file.path === (originalDocx ? "report.docx" : "report.md") && file.verification?.delivery === "committed")?.sha256;
      if (!originalVersion)
        throw Error("Fixture prior file was not formally delivered");
      await seed.closeRunEvents();
    }
    const upload = scenario === "upload" ? await runs.uploadSource(actor, {
      originalName: "sample.csv", content: Buffer.from("code,amount\nA,27\nB,45\nC,11\n"),
    }) : undefined;
    if (methods) await skills.create(actor, { name: "docx", description: "制作 Word 分析报告",
      instructions: "依据已核实的结果制作报告。先写 Markdown，再用 convert_artifact 转成 DOCX，核验后交付。" });
    const started = Date.now();
    const run = await runs.startConversation(actor, scenario === "historyFixed" ? "必须使用 docx Skill，" + fixtures.history : fixtures[scenario],
      { modelKey: key, allowDangerousTools: followup, conversationId, ...(upload ? { sourceIds: [upload.id] } : {}) });
    const timer = setTimeout(() => void runs.cancel(actor, run.id), 150000);
    try { await runs.whenRunIdle(run.id); } finally { clearTimeout(timer); }
    const result = await runs.get(actor, run.id);
    const events = await runs.events(actor, run.id);
    const requests = events.filter(e => e.type === "model.request.completed").map(e => ({
      phase: e.data.phase, purpose: e.data.purpose, usage: e.data.usage }));
    const missing = events.find(e => e.type === "planning.capability.unavailable")?.data.missingCapabilities;
    const resolution = events.find(e => e.type === "conversation.turn.resolved")?.data;
    const source = followup && !history ? {
      selected: resolution?.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")?.[0]?.kind === "prior_artifact" && resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")[0].sha256 === originalVersion
        && resolution.inputs.filter(i => i.kind === "prior_artifact" || i.kind === "workspace_file")[0].runId === producer,
      prepared: events.some(e => e.type === "execution.input.prepared" && e.data.producerRunId === producer
        && e.data.sha256 === originalVersion && e.data.truncated === false && e.data.characterOffset === 0
        && e.data.characters > 0 && e.data.characters === e.data.totalCharacters),
      waited: events.some(e => e.type === "run.waiting_user"),
    } : undefined;
    let delivered = false, coverage, downloaded = false;
    if (followup && result.status === "completed") {
      for (const file of await runs.processArtifacts(actor, run.id)) {
        if (file.verification?.delivery !== "committed") continue;
        const docx = scenario === "history" || scenario === "historyFixed";
        if (!(docx ? /\.docx$/i : /\.html?$/i).test(file.path)) continue;
        const bytes = (await runs.readProcessArtifact(actor, run.id, file.id)).content;
        downloaded ||= bytes.length > 0;
        const text = (docx ? await (await JSZip.loadAsync(bytes)).file("word/document.xml").async("string")
          : bytes.toString("utf8")).replaceAll(",", "");
        if (originalDocx) {
          const visible = await visibleReportText(bytes.toString("utf8"));
          coverage = orderedParagraphCoverage(paragraphs, visible);
          delivered = coverage.complete;
          continue;
        }
        delivered ||= (docx ? /<w:document\b/.test(text) : /<html\b/i.test(text)) && text.includes("3172") && text.includes("4263")
          && (!methods || text.includes("1091") && text.includes("南区") && text.includes("北区"));
      }
    }
    const decisions = events.filter(e => e.type === "planning.draft.received" && e.data.purpose === "method_selection").map(e =>
      ({ turn: e.data.turn, skills: e.data.availableSkillCount, fixed: e.data.fixedSkillCount, capabilities: e.data.availableCapabilityCount }));
    const deferred = events.filter(e => e.type === "planning.methods.deferred").map(e => e.data);
    const methodCheck = stalled ? injected === 2 && decisions.length === 0 && reads === 0 && deferred.length === 1
      && deferred[0].next === "prepare_bound_results" && deferred[0].retainedCapabilities === 0
      && (scenario !== "historyFixed" || deferred[0].retainedSkills === 1)
      : decisions.length === 1 && decisions[0].turn === 1 && decisions[0].capabilities === 16
        && decisions[0].fixed === Number(scenario === "historyFixed");
    let inline;
    if (scenario === "inline" && result.status === "completed") {
      try { inline = JSON.parse(result.output); } catch { /* fail strict content check below */ }
    }
    const correct = scenario === "inline" ? isDeepStrictEqual(inline,
      { departDate: "2026-12-01", leaveDate: "2026-12-03", returnDate: "2026-12-04", amount: "" })
      && resolution?.mode === "reply" && !resolution.temporalScope
      && resolution.taskIntent?.deliverables?.length === 1 && resolution.taskIntent.deliverables[0].surface === "conversation"
      && !events.some(e => ["tool.planned", "conversation.turn.resolution_rejected", "run.waiting_user"].includes(e.type))
      && !(await runs.processArtifacts(actor, run.id)).length && requests.length === 1 && requests[0].purpose === "first_decision"
      : history ? Boolean(resolution?.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.length)
      && (!methods || methodCheck && !resolution.inputs.some(i => i.kind === "upload")
        && !events.some(e => e.type === "run.waiting_user"))
      && resolution.targetRunId === producer && delivered
      : followup ? delivered && downloaded && source.selected && source.prepared && !source.waited
      : scenario === "required"
      ? result.status === "failed" && missing?.length === 1 && missing[0].reference === "fixture_missing_service"
        && resolution?.taskIntent?.deliverables?.some(item => item.format?.toLowerCase() === "docx")
      : result.status === "completed" && (greeting ? !!result.output?.trim() : result.output?.trim() === (query ? "4279" : upload ? "83" : "3"))
        && reads === Number(query) && (!upload || resolution?.inputs.some(i => i.kind === "upload" && i.id === upload.id));
    console.log(JSON.stringify({ scenario: originalDocx ? "followup-docx" : scenario, correct, paragraphCoverage: coverage, relation: resolution?.relation, operation: resolution?.taskIntent?.operation, elapsedMs: Date.now() - started, decisions, injected, deferred,
      requiredKinds: resolution?.requiredCapabilityReferences?.map(item => item.kind), uploads: resolution?.inputs.filter(i => i.kind === "upload").length,
      corrections: events.filter(e => e.type === "conversation.turn.resolution_rejected").length,
      output: greeting ? result.output : undefined,
      ...(history ? { boundary: "delivery", selectedProducer: resolution?.targetRunId === producer,
        corrections: events.filter(e => e.type === "conversation.turn.resolution_rejected").length,
        rejected: events.filter(e => e.type === "conversation.turn.resolution_rejected").map(({ data }) => ({
          relation: data.relation, input: data.inputs?.map(file => file.kind), resultCount: data.inputs.flatMap(i => i.kind === "result" ? [i.result] : [])?.length, boundary: data.boundary,
          fields: data.fieldDiagnostics?.map(item => item.pointer),
        })) } : {}), status: result.status, reads, requests,
      ...(followup ? { source, downloaded, delivered, inputs: resolution?.inputs?.map(file => file.kind) } : {}),
      missing: missing?.map(({ kind, reference }) => ({ kind, reference })), coverage: resolution?.inputs?.flatMap(input => input.scopes?.map(item => item.kind) ?? []),
      formats: resolution?.taskIntent?.deliverables?.map(({ kind, surface, format, recommendedFormat }) => ({ kind, surface, format, recommendedFormat })),
      work: events.filter(e => ["assistant.committed","work.transition.applied","plan.admitted","conversation.turn.resolved"].includes(e.type))
        .map(e => ({ type: e.type, mode: e.data.mode, kind: e.data.kind,
          calls: e.data.toolCalls?.map(call => call.name), finish: e.data.finishReason })),
      methods: (await runs.plan(actor, run.id).catch(() => undefined))?.plan?.steps.map(step => step.requiredCapabilities),
      issues: events.filter(e => /failed|rejected/.test(e.type)).map(e => [e.type, e.data.code, String(e.data.reason ?? "").slice(0, 160)]) }));
    const firstDecisions = requests.filter(request => request.purpose === "first_decision").length;
    const corrections = events.filter(e => e.type === "conversation.turn.resolution_rejected").length;
    if (!correct || (greeting ? firstDecisions !== 1 || corrections !== 0 || requests.length > 2
      : !followup && !upload && requests.length !== (query ? 3 : 1))) process.exitCode = 1;
  } finally {
    await runs.closeRunEvents(); await database.close();
    await rm(root, { recursive: true, force: true });
  }
}
