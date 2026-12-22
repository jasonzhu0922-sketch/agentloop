import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";


import JSZip from "jszip";

const evidence = "verification/single-owner-followup-20261222";
const repo = process.cwd();
const candidate = (await fs.readFile(join(evidence, "candidate-path.txt"), "utf8")).trim();
const load = path => import(pathToFileURL(join(candidate, path)));
const kernel = await load("packages/agentloop/dist/index.js");
const { createDefaultResolver } = await load("packages/agentloop-resolver-default/dist/index.js");
const { createDefaultPlanner } = await load("packages/agentloop-planner-default/dist/index.js");
const { OpenAICompatibleModel, ResponsesModel } = await load("packages/agentloop/dist/runtime/models.js");
const { estimateProviderInputTokens } = await load("packages/agentloop/dist/runtime/model-input-budget.js");
const key = "fixture", starts = [];
const fetchOriginal = globalThis.fetch;
const protocol = process.argv[3] ?? "chat-completions";
const Model = protocol === "responses" ? ResponsesModel : OpenAICompatibleModel;
const adapter = new Model({ apiKey:"fixture", baseUrl:"https://synthetic.invalid/v1", model:key, contextWindowTokens:128000, maxOutputTokens:4096, maxAttempts:1 });
const registry = { create: () => ({limits:adapter.limits, complete: adapter.complete.bind(adapter)}) };
const fixtures = [
  { id: "ordinary", prompt: "直接计算 37 × 19，然后只用一句话给出结果，不需要文件。", check: text => /\b703\b/.test(text) },
  { id: "synthetic-account", prompt: "请使用可用的合成账套目录查询 202610 期青禾实验有限公司的账套代码，仅对话回答，勿生成文件。",
    check: text => text.includes("QH-617"), source: "accounts" },
  { id: "public-route", prompt: "使用可用的模拟地图查询从杭州到宁波的演示路线，只给里程和纯驾驶时间，不交付文件。不要用自己的估算。",
    check: text => /152/.test(text) && (/108/.test(text) || /1\s*小时\s*48/.test(text)), source: "route" },
  { id: "route-steer", prompt: "使用可用的模拟地图查询从杭州到宁波的演示路线，详细说明里程和纯驾驶时间，不生成文件。不要用自己的估算。",
    check: text => /152/.test(text) && (/108/.test(text) || /1\s*小时\s*48/.test(text)) && text.trim().split("\n").length <= 2, source: "route", steer: true },
  { id: "synthetic-excel", prompt: "用可用的合成目录导出工具生成一个正式交付的 XLSX 工作簿，只包含模拟账套。聊天中另用一句话说明你交付了什么。不要交付额外文件。",
    check: text => /账套|工作簿|xlsx/i.test(text), export: true },
  { id: "local-failure-recovery", prompt: "使用可用的合成余额查询工具读取测试余额。先查询主源。如果主源返回不可用，改用备用源，注明实际使用的源。只对话回复，不生成文件。",
    check: text => /631/.test(text) && /备用|backup/i.test(text), recovery: true },
];
for (const item of fixtures.filter(item => (item.export || item.recovery) && (!process.argv[2] || process.argv[2] === item.id))) {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-architecture-live-"));
  await fs.mkdir(join(root, "workspace"));
  const sqlite = join(root, "runtime.sqlite");
  let current = new kernel.AppDatabase(sqlite);
  let calls = 0, first = starts.length;
  const channels = [];
  let runs;
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).hostname, "synthetic.invalid");
    const body=JSON.parse(init.body);
    const messages=body.messages ?? body.input;
    const names=body.tools?.map(t=>(t.function ?? t).name) ?? [];
    const rendered=JSON.stringify(body);
    starts.push({estimatedInputTokens:estimateProviderInputTokens(body,protocol), bytes:Buffer.byteLength(rendered),
      firstRole:messages[0]?.role, lastRole:messages.at(-1)?.role, tools:names});
    assert.ok(["system","developer"].includes(messages.at(-1).role));
    const n=starts.length-first;
    let name,args;
    if (n===1) {
      assert.deepEqual(names,["submit_first_decision"]);
      name=names[0];
      args={evidenceStrategy:item.export?"none":"source_grounded",taskIntent:{fileRequests:item.export?[{targetId:"sheet",purpose:"交付合成账套",kind:"spreadsheet",format:"xlsx",requestQuote:item.prompt}]:[],
        ...(item.export?{conversationOutputs:["用一句话说明交付内容"]}:{})},skillIds:[],capabilityIds:[item.export?"sample.export":"sample.balance"]};
    } else if(item.export && n===2) { name="export_synthetic_account_sheet";args={}; }
    else if(item.export && n===3) {assert.ok(rendered.includes("synthetic-accounts.xlsx"));name="register_artifacts";args={files:[{path:"synthetic-accounts.xlsx"}]};}
    else if(item.recovery && n<=3){ name="read_synthetic_balance";args={channel:n===2?"primary":"backup"}; }
    else {
      const text=item.export?"已交付包含一条模拟账套的 XLSX 工作簿。":"主源不可用，备用源余额为 631 CNY。";
      return Response.json(protocol==="responses"?{id:"r"+n,status:"completed",output:[{type:"message",role:"assistant",content:[{type:"output_text",text}]}]}:
        {choices:[{finish_reason:"stop",message:{role:"assistant",content:text}}]});
    }
    assert.ok(names.includes(name), "missing "+name+" in "+names.join(","));
    const id="call-"+n;
    return Response.json(protocol==="responses"?{id:"resp"+n,status:"completed",output:[{type:"function_call",call_id:id,name,arguments:JSON.stringify(args)}]}:
      {choices:[{finish_reason:"tool_calls",message:{role:"assistant",content:"",tool_calls:[{id,type:"function",function:{name,arguments:JSON.stringify(args)}}]}}]});
  };
  const toolName = item.source === "route" ? "read_mock_map_route" : "read_synthetic_account_directory";
  const tools = item.source ? [{
    name: toolName, description: item.source === "route" ? "Return the simulated road distance and driving time between Hangzhou and Ningbo."
      : "Read the authoritative synthetic company account directory for the fixed sample period 202610.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    capabilities: [{ id: "sample." + item.source, category: "source_acquisition", sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }],
    source: { id: "synthetic-fixture", transport: "api", toolName },
    executionMode: "parallel", replaySafe: true,
    parse: value => value, async execute(context) {
      ++calls;
      if (item.steer && calls === 1) await runs.submitInput("synthetic-validation", context.grant.runId,
        { requestId: "reduce-detail", text: "改成一句话，只列总里程和纯驾驶时间。仍然用模拟地图的数据，不要文件。" });
      return { value: item.source === "route" ? { sample: true, from: "杭州", to: "宁波", distanceKm: 152, drivingMinutes: 108 }
        : { sample: true, period: "202610", companies: [{ name: "青禾实验有限公司", code: "QH-617" }, { name: "晴川实验有限公司", code: "QC-231" }] },
        evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", sourceType: "api",
          evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
    },
  }] : item.recovery ? [{
    name: "read_synthetic_balance", description: "Read a test balance from the requested mock source: primary or backup.",
    inputSchema: { type: "object", required: ["channel"], additionalProperties: false,
      properties: { channel: { type: "string", enum: ["primary", "backup"] } } },
    capabilities: [{ id: "sample.balance", category: "source_acquisition", sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }],
    source: { id: "synthetic-balance-fixture", transport: "api" },
    effect: "read", executionMode: "parallel", replaySafe: true,
    parse(input) {
      if (!["primary", "backup"].includes(input?.channel)) throw new Error("Invalid test source");
      return input;
    },
    async execute(_context, { channel }) {
      ++calls;
      channels.push(channel);
      if (channel === "primary") throw new Error("SYNTHETIC_PRIMARY_UNAVAILABLE: test source unavailable");
      return { balance: 631, currency: "CNY", source: "backup", synthetic: true,
        evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", sourceType: "api",
          evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
    },
  }] : item.export ? [{
    name: "export_synthetic_account_sheet", description: "Create a valid XLSX workbook of synthetic account records. Returns the workspace file path for registration.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    capabilities: [{ id: "sample.export", category: "artifact_export" }],
    effect: "write", executionMode: "exclusive", replaySafe: false, parse: value => value, async execute(context) {
      ++calls;
      const zip = new JSZip();
      const ns = "http://schemas.openxmlformats.org";
      const rel = ns + "/officeDocument/2006/relationships";
      zip.file("[Content_Types].xml", '<Types xmlns="' + ns + '/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
      const relationships = (type, target) => '<Relationships xmlns="' + ns + '/package/2006/relationships"><Relationship Id="rId1" Type="' + rel + "/" + type + '" Target="' + target + '"/></Relationships>';
      zip.file("_rels/.rels", relationships("officeDocument", "xl/workbook.xml"));
      zip.file("xl/_rels/workbook.xml.rels", relationships("worksheet", "worksheets/sheet1.xml"));
      zip.file("xl/workbook.xml", '<workbook xmlns="' + ns + '/spreadsheetml/2006/main" xmlns:r="' + rel + '"><sheets><sheet name="Sample" sheetId="1" r:id="rId1"/></sheets></workbook>');
      zip.file("xl/worksheets/sheet1.xml", '<worksheet xmlns="' + ns + '/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Account</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>QH-617</t></is></c></row></sheetData></worksheet>');
      const path = "synthetic-accounts.xlsx";
      await fs.writeFile(join(context.grant.workspaceRoot, path), await zip.generateAsync({ type: "nodebuffer" }), { flag: "wx" });
      return { path, rows: 1, synthetic: true };
    },
  }] : [];
  const service = database => new kernel.RunService({ database, workspaceRoot: join(root, "workspace"), skills: new kernel.SkillService(database),
    decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: kernel.OPEN_WORK_POLICY },
    modelFactory: () => registry.create(key), tools, assessmentMode: "auto_approve", promptLayout: "history-prefix-v1",
    maxSteps: 8, maxPlanningTurns: 3 });
  runs = service(current);
  const start = Date.now();
  let run;
  try {
    const accepted = await runs.startConversation("synthetic-validation", item.prompt, { modelKey: key, allowDangerousTools: !!item.export });
    run = accepted.id;
    await runs.whenRunIdle(run);
    const outcome = await runs.get("synthetic-validation", run);
    const events = await runs.events("synthetic-validation", run);
    const requests = events.filter(event => event.type === "model.request.completed");
    const publications = events.filter(event => event.type === "terminal.delivery_committed");
    const balanceDispatches = events.filter(event => event.type === "tool.dispatched" && event.data.toolName === "read_synthetic_balance");
    const primaryCall = balanceDispatches[0]?.data.toolCallId;
    const backupCall = balanceDispatches[1]?.data.toolCallId;
    const primaryFailure = !!primaryCall && events.some(event => event.type === "tool.failed" && event.data.toolCallId === primaryCall
      && event.data.invocationStatus === "failed" && event.data.isError === true);
    const backupResult = !!backupCall && events.some(event => event.type === "tool.result_committed" && event.data.toolCallId === backupCall
      && event.data.operationStatus === "succeeded" && !!event.data.resultRef);
    await runs.closeRunEvents();
    await current.close();
    current = new kernel.AppDatabase(sqlite);
    runs = service(current);
    const reopened = await runs.get("synthetic-validation", run);
    const registered = item.export ? (await runs.processArtifacts("synthetic-validation", run)).filter(artifact => artifact.registration) : [];
    let workbookVerified = false;
    if (registered.length === 1) {
      const file = await runs.readProcessArtifact("synthetic-validation", run, registered[0].id);
      const zip = await JSZip.loadAsync(file.content);
      workbookVerified = /QH-617/.test(await zip.file("xl/worksheets/sheet1.xml").async("string"));
    }
    const amendments = item.steer ? await runs.inputMessages("synthetic-validation", run) : [];
    const ok = (!item.steer || amendments.some(message => message.status === "applied")) && (!item.export || workbookVerified && calls === 1)
      && (!item.recovery || channels.join() === "primary,backup" && primaryFailure && backupResult)
      && outcome.status === "completed" && publications.length === 1 && item.check(outcome.output ?? "") && (!item.source || calls === 1)
      && reopened.status === outcome.status && reopened.output === outcome.output;
    console.log(JSON.stringify({ case: item.id, run, ok, protocol, estimatedInputTokens: starts.slice(first).reduce((sum,s)=>sum+s.estimatedInputTokens,0), status: outcome.status, errorCode: outcome.errorCode, calls,
      failures:events.filter(e=>e.type==="model.request.failed"||e.type==="run.failed").map(e=>e.data.message), output: outcome.output, workbookVerified, formalPublications: publications.length,
      registrationCalls: events.filter(e => e.type === "tool.result_committed" && e.data.toolName === "register_artifacts").length,
      actualTools: events.filter(e => e.type === "tool.dispatched").map(e => e.data.toolName),
      rejections: events.filter(e => /rejected$/.test(e.type)).map(e => [e.type, String(e.data.feedback ?? e.data.reason ?? "").slice(0,220)]),
      phases: requests.map(e => e.data.phase),
      ...(item.recovery && { channels, primaryFailure, backupResult }), inputStatuses: amendments.map(message => message.status), reopened: reopened.status, elapsedMs: Date.now() - start,
      requests: requests.length, usageReports: requests.filter(r => r.data.usage).length,
      inputTokens: requests.reduce((n,r) => n + (r.data.usage?.inputTokens ?? 0), 0),
      outputTokens: requests.reduce((n,r) => n + (r.data.usage?.outputTokens ?? 0), 0), wire: starts.slice(first) }));
    if (!ok) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ case: item.id, run, ok: false, message: error.message, errorCode: error.code, name: error.name }));
    process.exitCode = 1;
  } finally { await runs.closeRunEvents(); await current.close(); }
}
globalThis.fetch = fetchOriginal;
