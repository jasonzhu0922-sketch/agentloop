import { isDeepStrictEqual } from "node:util";
// The report package owns the source-input contract. Only its named preparation
// actions may suggest operations, and each operation stays with its admitted provider.
const preparations = new Map([
  ["company-accounts-export", ["prepare-inputs"]],
  ["prepay-overdue-report", ["prepare-inputs"]],
  ["banned-supplier-report", ["prepare-inputs"]],
  ["enterprise-info-query", ["prepare-inputs"]],
  ["hr-report", ["prepare-latest-period", "prepare-resolve-organizations", "prepare-query-report"]],
]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
function blocked(code, message) {
  return { schema: "agentloop.toolOutput/v1", operation: { status: "failed" },
    continuation: { state: "blocked", actions: [] }, error: { code, message, retry: "never" } };
}

// These named methods declare a complete, mandatory input set. Scope the
// contract to the selected method; never execute an arbitrary recommendation.
export function requiredReportInput({ skillName, actionId, parameters, stdout }) {
  if (!preparations.get(skillName)?.includes(actionId)) return;
  let body;
  try { body = JSON.parse(stdout); } catch { return; }
  if (body?.schema !== "report-agent.sourceInputs/v1" || body.status !== "calls_required"
      || !Array.isArray(body.calls) || !body.calls.length || body.remainingCallCount !== 0
      || !Array.isArray(body.sourceErrors) || body.sourceErrors.length) return;
  const request = parameters.request;
  const finance = skillName === "banned-supplier-report" || skillName === "prepay-overdue-report";
  for (const call of body.calls) {
    if (skillName === "company-accounts-export") {
      if (call?.tool !== "baowu_list_company_accounts" || !request || call.arguments?.period !== request.period
          || call.arguments.region !== request.region || (call.arguments.cursor && !parameters["input-file"])) return;
      continue;
    }
    if (call?.tool === "baowu_get_company_accounts") {
      const args = call.arguments;
      if (skillName !== "prepay-overdue-report" || !Array.isArray(request?.companies)
          || args?.period !== request.periodEnd || !Array.isArray(args.codes) || !args.codes.length
          || args.codes.some(code => !request.companies.includes(code))) return;
      continue;
    }
    if (call?.tool === "report_data_read") {
      if (!parameters["input-file"]) return;
      continue;
    }
    if (call?.tool !== "report_data_call") return;
    const { source, operation, arguments: args } = call.arguments ?? {};
    if (!object(args)) return;
    if (finance) {
      if (!Array.isArray(request?.companies) || !request.companies.length) return;
      if (source === "supplier-attachments") {
        if (skillName !== "banned-supplier-report" || !parameters["input-file"]
            || !["S_BZ_OC_995", "S_BZ_OC_996"].includes(operation)) return;
        const bills = operation === "S_BZ_OC_995" ? args.billNos : args.billNo;
        if (!Array.isArray(bills) || !bills.length) return;
        continue;
      }
      const params = args.params;
      if (source !== "finance-reports" || !object(params)) return;
      if (skillName === "banned-supplier-report") {
        if (!["JR_RPT01", "JR_RPT02"].includes(operation) || !request.companies.includes(params.companyCode)
            || params.yMonStart !== request.periodStart || params.yMonEnd !== request.periodEnd) return;
      } else if (operation !== "YFZK_RPT01" || !Array.isArray(params.companyCode)
          || params.companyCode.length !== 1 || !request.companies.includes(params.companyCode[0])
          || params.updateTime !== request.periodEnd) return;
    } else if (skillName === "enterprise-info-query") {
      if (source !== "enterprise-info" || !request?.enterpriseName || args.busiName !== request.enterpriseName) return;
    } else if (source !== "hr-report" || operation !== actionId.slice("prepare-".length)) return;
  }
  return "input-file";
}

// A named method describes the domain result. Cross-check the selected
// account, period and all zero counts against the original source Results.
function reportPeriodMatches(request, scope, text, localDate) {
  if (scope) {
    const format = new Intl.DateTimeFormat("en", { timeZone: scope.timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    const date = instant => {
      const parts = format.formatToParts(instant);
      return ["year", "month", "day"].map(type => parts.find(p => p.type === type).value).join("");
    };
    const start = Date.parse(scope.startInclusive), end = Date.parse(scope.endExclusive);
    return start < end && date(start) === request.periodStart + "01" && date(start - 1) !== date(start)
      && date(end - 1).slice(0, 6) === request.periodEnd && date(end).endsWith("01") && date(end - 1) !== date(end);
  }
  // Older decisions may leave the accounting month in the business goal.
  // Check explicit periods even if the company occurs between year and month.
  const year = text.match(/(20\d\d)\s*年/u)?.[1] ?? localDate?.slice(0, 4);
  const periods = [...text.matchAll(/(?<!\d)(?:(20\d\d)\s*(?:年|[-./])?\s*(1[012]|0?[1-9])(?!\d)|(1[012]|0?[1-9])\s*月)/gu)]
    .map(match => (match[1] ?? year) + (match[2] ?? match[3]).padStart(2, "0"));
  return periods.length > 0 && periods[0] === request.periodStart && periods.at(-1) === request.periodEnd
    && periods.every(period => period >= request.periodStart && period <= request.periodEnd);
}

function accountMatches(data, operation, period, company) {
  return ["baowu_search_company_accounts", "baowu_get_company_accounts"].includes(operation)
    && data.schema === "baowu.mainData.companyAccounts/v2" && data.operation === operation && data.period === period
    && data.source?.dataMode === "live" && data.truncated === false && data.matchCount === 1
    && data.matches?.length === 1 && data.matches[0]?.accountCode === company && !data.missingCodes?.length;
}

export async function emptyReportSources({ skillName, executorId, actionId, stdout, target, readSource, sourceIds, temporalScope, localDate, userText }) {
  const settlement = skillName === "banned-supplier-report";
  if ((!settlement && skillName !== "prepay-overdue-report") || executorId !== "report"
      || !["generate", "prepare-inputs"].includes(actionId) || !target.ifMatches || target.kind || target.format
      || target.expectedCount !== 1 || target.surface !== "workspace_artifact") return;
  let receipt;
  try { receipt = JSON.parse(stdout); } catch { return; }
  const request = receipt?.request;
  if (receipt?.schema !== "report-agent.delivery/v1" || receipt.skill !== skillName || receipt.status !== "empty"
      || receipt.transport !== "mcp" || receipt.dataMode !== "live" || receipt.kind !== "report"
      || !Array.isArray(receipt.artifacts) || receipt.artifacts.length || !Array.isArray(request?.companies)
      || request.companies.length !== 1 || !Array.isArray(receipt.results) || receipt.results.length !== 1
      || receipt.results[0]?.company !== request.companies[0] || receipt.results[0]?.status !== "empty"
      || receipt.results[0].error || request.kind !== "report" || receipt.sourceErrors?.length
      || !reportPeriodMatches(request, temporalScope, userText, localDate)) return;
  const [company] = request.companies;
  const calls = receipt.mcpCalls;
  if (typeof company !== "string" || !company || !Array.isArray(calls) || calls.length !== 2
    || calls.some(c => c?.status !== "success" || c.complete !== true || c.dataMode !== "live"
      || !Array.isArray(c.sourceResultRefs) || c.sourceResultRefs.length !== 1)) return;
  const ids = calls.map(c => c.sourceResultRefs[0]?.resultId);
  if (!ids.every(id => typeof id === "string" && id) || new Set(ids).size !== ids.length) return;
  const operations = new Set(settlement ? ["JR_RPT01", "JR_RPT02"] : ["YFZK_RPT01"]);
  const period = request.periodEnd;
  const named = data => [data.query, data.matches[0].companyName].some(name => typeof name === "string" && name && userText.includes(name));
  let accountBound = userText.match(/[A-Za-z0-9]+/gu)?.includes(company);
  // Settlement preparation consumes the two financial Results. For a name
  // request also require the separate directory Result establishing the code.
  if (!accountBound && settlement) {
    const accounts = sourceIds?.("baowu_search_company_accounts") ?? [];
    if (accounts.length !== 1) return;
    ids.push(accounts[0]);
  }
  for (const [index, id] of ids.entries()) {
    const c = calls[index];
    const source = await readSource(id);
    if (!source) return;
    let result;
    try { result = JSON.parse(source.content); } catch { return; }
    const data = result?.raw?.structuredContent;
    if (result?.schema !== "agentloop.mcpToolResult/v1" || result.isError || result.raw?.isError
      || !data || result.toolName !== source.operation) return;
    if (!c || (!settlement && c.source === "company-directory")) {
      if (!accountMatches(data, source.operation, period, company)) return;
      if (c && (c.rowCount !== 1 || c.arguments?.period !== period || c.arguments.selectedCode !== company
        || c.operation !== source.operation || (c.requestId ?? null) !== (data.source?.requestId ?? null))) return;
      accountBound ||= named(data);
      continue;
    }
    if (source.operation !== "report_data_call" || data.schema !== "baowu.reportDataResult/v1"
      || !operations.delete(c.operation) || c.source !== "finance-reports" || data.operation !== c.operation
      || data.source !== c.source || data.complete !== true || data.dataMode !== "live" || data.rowCount !== 0
      || !Array.isArray(data.payload) || data.payload.length || c.rowCount !== 0 || c.payloadCount !== 0
      || c.requestId !== data.requestId || !isDeepStrictEqual(c.arguments, data.arguments)) return;
    const params = c.arguments?.params;
    if (settlement ? params?.companyCode !== company || params.yMonStart !== request.periodStart || params.yMonEnd !== period
      : request.periodStart !== period || !isDeepStrictEqual(params, {
        companyCode: [company], companyFlag: "集团外", expireMonthNum: 1, updateTime: period, busiType: [],
      })) return;
  }
  if (operations.size || !accountBound) return;
  return ids;
}

export function reportContinuation({ skillName, actionId, stdout, methods }) {
  if (!preparations.get(skillName)?.includes(actionId)) return;
  const invalid = () => blocked("report_invalid_source_request", "Report preparation returned an invalid source request.");
  let payload;
  try { payload = JSON.parse(stdout); } catch { return invalid(); }
  if (payload?.schema === "report-agent.delivery/v1" && payload.status === "empty" && payload.skill === skillName) return;
  if (payload?.schema !== "report-agent.sourceInputs/v1" || !Array.isArray(payload.calls)) return invalid();
  if (["ready", "ready_with_source_failures"].includes(payload.status) && !payload.calls.length) return;
  if (payload.status !== "calls_required" || !payload.calls.length || payload.calls.length > 32) return invalid();
  if (skillName === "company-accounts-export") {
    const [call] = payload.calls;
    if (payload.calls.length !== 1 || call?.tool !== "baowu_list_company_accounts" || !object(call.arguments)) return invalid();
    const matches = methods.filter(m => m.operation === call.tool && m.capabilityIds.includes("company_accounts.list"));
    if (matches.length !== 1) return blocked(matches.length ? "report_source_ambiguous" : "report_operation_unavailable",
      "One authorized account list provider is required.");
    return { schema: "agentloop.toolOutput/v1", operation: { status: "succeeded" },
      continuation: { state: "ready", actions: [{ name: matches[0].name, arguments: call.arguments }] } };
  }
  const directory = methods.filter(m => m.operation === "baowu_get_company_accounts" && m.capabilityIds.includes("company_accounts.get"));
  methods = methods.filter(m => (m.operation === "report_data_call" && m.capabilityIds.includes("report_data.call"))
    || (m.operation === "report_data_read" && m.capabilityIds.includes("report_data.read")));
  if (!methods.some(m => m.operation === "report_data_call")) {
    return blocked("report_query_unavailable", "Report Data query is unavailable. Check service discovery, operation mapping and the current grant.");
  }
  const actions = [];
  const sources = new Set(methods.filter(m => m.operation === "report_data_call").map(m => m.sourceId));
  for (const call of payload.calls) {
    const args = call?.arguments;
    if (call?.tool === "baowu_get_company_accounts") {
      if (skillName !== "prepay-overdue-report" || !object(args) || Object.keys(args).length !== 2
          || !/^20\d{2}(0[1-9]|1[0-2])$/.test(args.period) || !Array.isArray(args.codes)
          || !args.codes.length || args.codes.length > 20 || new Set(args.codes).size !== args.codes.length
          || args.codes.some(code => typeof code !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(code))) return invalid();
      continue;
    }
    if (args?.operation === "YFZK_RPT02") return invalid();
    if (!object(args) || !["report_data_call", "report_data_read"].includes(call.tool)) return invalid();
    if (call.tool === "report_data_call" ? !(typeof args.source === "string" && typeof args.operation === "string" && object(args.arguments))
      : !(typeof args.resultId === "string" && Number.isSafeInteger(args.offset) && args.offset >= 0
        && Number.isSafeInteger(args.length) && args.length > 0 && args.length <= 32768)) return invalid();
    for (const source of sources) if (!methods.some(m => m.sourceId === source && m.operation === call.tool)) sources.delete(source);
  }
  if (sources.size !== 1) return blocked(sources.size ? "report_source_ambiguous" : "report_operation_unavailable",
    "A single authorized Report Data source must support all requested operations, including any required chunk reads.");
  for (const call of payload.calls) {
    const matches = call.tool === "baowu_get_company_accounts" ? directory : methods.filter(m => sources.has(m.sourceId) && m.operation === call.tool);
    if (!matches.length) return blocked("report_operation_unavailable", "Account master data operation is unavailable.");
    if (matches.length !== 1) return blocked("report_source_ambiguous", "Multiple methods match this operation.");
    const [method] = matches;
    actions.push({ name: method.name, arguments: call.arguments });
  }
  // Keep the original batch exact in the formal Result even when the bounded
  // advisory receipt cannot repeat the whole list. Never emit a partial list.
  const output = { schema: "agentloop.toolOutput/v1", operation: { status: "succeeded" },
    continuation: { state: "ready", actions } };
  if (actions.length > 16 || JSON.stringify(output).length > 16000) {
    output.continuation = { state: "pending", actions: [] };
  }
  return output;
}

/** Membership belongs to the producing workflow, independent of the number
 * of user targets. A main-only selection needs a grounded user restriction. */
export function reportDeliverySet({ skillName, executorId, actionId, stdout, userText }) {
  if (executorId !== "report" || actionId !== "generate" || skillName !== "banned-supplier-report") return;
  let body;
  try { body = JSON.parse(stdout); } catch { throw new Error("report_delivery_receipt_invalid"); }
  if (body.status === "empty" || body.kind === "insights") return;
  const members = body.artifacts;
  if (body.schema !== "report-agent.delivery/v1" || body.skill !== skillName || body.status !== "success"
    || body.kind !== "report" || !Array.isArray(members) || !members.length
    || !members.every(a => typeof a.path === "string" && a.path.startsWith("/") && /^[0-9a-f]{64}$/u.test(a.sha256)
      && Number.isSafeInteger(a.bytes) && a.bytes > 0) || new Set(members.map(a => a.path)).size !== members.length)
    throw new Error("report_delivery_receipt_invalid");
  if (body.request?.mainOnlyQuote && !userText.includes(body.request.mainOnlyQuote))
    throw new Error("report_delivery_restriction_ungrounded");
  return members;
}
