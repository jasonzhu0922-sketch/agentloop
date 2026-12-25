import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { reportContinuation, requiredReportInput, emptyReportSources, reportDeliverySet } from "../agents/report-agent/src/report-continuation.mjs";
import { inspectToolOutput } from "@zhujun/agentloop";

const query = { sourceId: "chosen", operation: "report_data_call", name: "native_query", capabilityIds: ["report_data.call"] };
const read = { sourceId: "chosen", operation: "report_data_read", name: "native_read", capabilityIds: ["report_data.read"] };
const call = { tool: query.operation, arguments: { source: "finance-reports", operation: "YFZK_RPT01", arguments: { params: { flag: false } } } };
const chunk = { tool: read.operation, arguments: { resultId: "result", offset: 0, length: 20 } };
const prepare = (methods, calls, actionId = "prepare-inputs") => reportContinuation({ skillName: "prepay-overdue-report", actionId,
  methods, stdout: JSON.stringify({ schema: "report-agent.sourceInputs/v1", status: "calls_required", calls }) });

test("only complete, distinct, in-scope zero-row receipts can end a conditional settlement report", async () => {
  const skillName = "banned-supplier-report";
  const request = { companies: ["001"], periodStart: "202609", periodEnd: "202610", kind: "report" };
  const target = { ifMatches: true, surface: "workspace_artifact", expectedCount: 1 };
  const calls = ["JR_RPT01", "JR_RPT02"].map(operation => ({
    source: "finance-reports", status: "success", dataMode: "live", complete: true, operation, rowCount: 0, payloadCount: 0,
    arguments: { params: { companyCode: "001", yMonStart: "202609", yMonEnd: "202610" } },
    sourceResultRefs: [{ resultId: operation }],
  }));
  const check = (second = {}, overrides = {}, output = target, raw = {}, userText = "001 2026年9月到2026年10月", temporalScope) => emptyReportSources({
    skillName, executorId: "report", actionId: "prepare-inputs", target: output, userText, temporalScope,
    readSource: async id => ({ operation: "report_data_call", content: JSON.stringify({ schema: "agentloop.mcpToolResult/v1",
      toolName: "report_data_call", raw: { structuredContent: { ...calls.find(c => c.operation === id),
        schema: "baowu.reportDataResult/v1", payload: [], ...raw } } }) }),
    stdout: JSON.stringify({ schema: "report-agent.delivery/v1", skill: skillName, request, kind: "report",
      transport: "mcp", dataMode: "live", status: "empty", artifacts: [], results: [{ company: "001", status: "empty" }],
      mcpCalls: [calls[0], { ...calls[1], ...second }], ...overrides }),
  });
  assert.deepEqual(await check(), ["JR_RPT01", "JR_RPT02"]);
  const scope = { timeZone: "Asia/Shanghai", startInclusive: "2026-09-01T00:00:00+08:00", endExclusive: "2026-11-01T00:00:00+08:00" };
  assert.deepEqual(await check({}, {}, target, {}, "001 上两月", scope), ["JR_RPT01", "JR_RPT02"]);
  assert.equal(await check({}, {}, target, {}, "001 上两月", { ...scope, startInclusive: "2026-09-12T00:00:00+08:00" }), undefined);
  for (const invalid of [{ kind: "html", format: "html" }, { ifMatches: false }, { expectedCount: 3 }])
    assert.equal(await check({}, {}, { ...target, ...invalid }), undefined);
  for (const invalid of [{ rowCount: 1 }, { status: "failed" }, { complete: false }, { sourceResultRefs: [] },
    { sourceResultRefs: calls[0].sourceResultRefs }, { operation: "JR_RPT01" },
    { arguments: { params: { ...calls[1].arguments.params, yMonEnd: "202611" } } }]) assert.equal(await check(invalid), undefined);
  for (const invalid of [{ kind: "insights" }, { artifacts: [{}] }, { request: { ...request, companies: ["001", "002"] } },
    { status: "partial" }, { sourceErrors: [{}] }]) assert.equal(await check({}, invalid), undefined);
  for (const raw of [{ rowCount: 1 }, { payload: [{}] }, { dataMode: "mock" }, { complete: false }, { arguments: {} }])
    assert.equal(await check({}, {}, target, raw), undefined);
  for (const text of ["002 2026年9月到2026年10月", "001 2026年9月到2026年11月"])
    assert.equal(await check({}, {}, target, {}, text), undefined);
});

test("preparation resolves exact native methods, without treating a directory as a financial source", () => {
  const output = prepare([query,read], [call,chunk]);
  assert.equal(inspectToolOutput({toolOutput:output}).kind, "valid");
  assert.deepEqual(output.continuation.actions, [{name:query.name,arguments:call.arguments},{name:read.name,arguments:chunk.arguments}]);
  assert.equal(prepare([read],[call]).error.code, "report_query_unavailable");
  assert.equal(prepare([query,{...read,sourceId:"other"}],[chunk]).error.code,"report_operation_unavailable");
  assert.equal(prepare([query,{...query,sourceId:"second"}],[call]).error.code,"report_source_ambiguous");
  assert.equal(prepare([query],[call],"generate"), undefined);
  assert.equal(prepare([query],[{...call,tool:"computer_run_command"}]).continuation.state,"blocked");
  assert.equal(prepare([query],Array(17).fill(call)).continuation.state,"pending");
});

test("only complete, scoped and unambiguous source requirements can advance", () => {
  const request = { companies: ["A"], periodStart: "202610", periodEnd: "202610" };
  const primary = { tool: query.operation, arguments: { source: "finance-reports", operation: "JR_RPT01",
    arguments: { params: { companyCode: "A", yMonStart: "202610", yMonEnd: "202610" } } } };
  const binding = (calls, overrides = {}, parameters = { request }) => requiredReportInput({
    skillName: "banned-supplier-report", actionId: "prepare-inputs", parameters,
    stdout: JSON.stringify({ schema: "report-agent.sourceInputs/v1", status: "calls_required",
      calls, sourceErrors: [], remainingCallCount: 0, ...overrides }),
  });
  assert.equal(binding([primary]), "input-file");
  assert.equal(binding([primary], { remainingCallCount: 1 }), undefined);
  assert.equal(binding([primary], { sourceErrors: [{}] }), undefined);
  assert.equal(binding([primary], {}, { request: { ...request, companies: ["B"] } }), undefined);
  assert.equal(binding([primary], {}, { request: { ...request, periodStart: "202601" } }), undefined);
  assert.equal(binding([chunk]), undefined);
  assert.equal(binding([call]), undefined);
  assert.equal(prepare([query, { ...query, name: "alternate" }], [call]).error.code, "report_source_ambiguous");
});

test("account reads use only admitted master data and the requested report scope", () => {
  const method = { sourceId: "master", operation: "baowu_get_company_accounts", name: "exact", capabilityIds: ["company_accounts.get"] };
  const account = { tool: method.operation, arguments: { period: "202610", codes: ["001"] } };
  const detail = { tool: query.operation, arguments: { source: "finance-reports", operation: "YFZK_RPT01",
    arguments: { params: { companyCode: ["001"], updateTime: "202610" } } } };
  assert.deepEqual(prepare([query, method], [account, detail]).continuation.actions.map(a => a.name), ["exact", query.name]);
  assert.equal(prepare([query], [account]).error.code, "report_operation_unavailable");
  assert.equal(prepare([query, method, {...method, sourceId: "other"}], [account]).error.code, "report_source_ambiguous");
  const check = (periodEnd, companies) => requiredReportInput({ skillName: "prepay-overdue-report", actionId: "prepare-inputs",
    parameters: { request: { periodEnd, companies } }, stdout: JSON.stringify({ schema: "report-agent.sourceInputs/v1",
      status: "calls_required", calls: [account, detail], sourceErrors: [], remainingCallCount: 0 }) });
  assert.equal(check("202610", ["001"]), "input-file");
  assert.equal(check("202609", ["001"]), undefined);
  assert.equal(check("202610", ["002"]), undefined);
});

test("preparing Report sources permits an absent bundle and binds a supplied one as workspace evidence", async () => {
  for (const skill of ["enterprise-info-query", "company-accounts-export", "hr-report", "prepay-overdue-report", "banned-supplier-report"]) {
    const root = new URL("../agents/report-agent/skills/" + skill + "/", import.meta.url);
    const { executors } = JSON.parse(await readFile(new URL("agentloop.executors.json", root), "utf8"));
    const actions = executors.flatMap(executor => executor.actions);
    const preparation = actions.filter(action => action.id.startsWith("prepare-"));
    assert.ok(preparation.length, skill);
    for (const action of preparation) {
      const bundle = action.inputs.find(input => input.name === "input-file");
      assert.equal(bundle.required, false);
      assert.equal(bundle.evidenceInput, "immutable_workspace_artifact");
      assert.equal(action.args.at(-1), "{{input-file}}");
    }
  }
});

test("delivery membership stays with the receipt and main-only needs user authority", () => {
  const skillName = "banned-supplier-report";
  const members = [1,2,3].map(i => ({path: "/reports/" + i, sha256: "a".repeat(64), bytes: i}));
  const read = (artifacts, request = {}) => reportDeliverySet({ skillName, executorId: "report", actionId: "generate",
    userText: "仅交付主件", stdout: JSON.stringify({ schema: "report-agent.delivery/v1", skill: skillName,
      kind: "report", status: "success", request, artifacts }) });
  assert.deepEqual(read(members), members);
  assert.deepEqual(read([members[0]], { mainOnlyQuote: "仅交付主件" }), [members[0]]);
  assert.throws(() => read([members[0]], { mainOnlyQuote: "invented" }), /ungrounded/);
  assert.throws(() => read([members[0],members[0]]), /invalid/);
});
