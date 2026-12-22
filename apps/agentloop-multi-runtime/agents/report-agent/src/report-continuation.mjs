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

// A single report can have several files, but a single company's empty
// receipt cannot discharge a batch, a JSON export or an unrelated output.
export function emptyReportSources({ skillName, executorId, actionId, stdout, target, evidence = [] }) {
  const settlement = skillName === "banned-supplier-report";
  if ((!settlement && skillName !== "prepay-overdue-report") || executorId !== "report" || !["generate", "prepare-inputs"].includes(actionId)
      || !["document", "html"].includes(target.kind) || target.action !== "create"
      || !(settlement ? [1, 3] : [1]).includes(target.expectedArtifactCount)) return;
  let receipt;
  try { receipt = JSON.parse(stdout); } catch { return; }
  const request = receipt?.request;
  if (receipt?.schema !== "report-agent.delivery/v1" || receipt.skill !== skillName || receipt.status !== "empty"
      || receipt.transport !== "mcp" || receipt.dataMode !== "live" || receipt.kind !== "report"
      || !Array.isArray(receipt.artifacts) || receipt.artifacts.length || !Array.isArray(request?.companies)
      || request.companies.length !== 1 || !Array.isArray(receipt.results) || receipt.results.length !== 1
      || receipt.results[0]?.company !== request.companies[0] || receipt.results[0]?.status !== "empty") return;
  const calls = receipt.mcpCalls;
  if (!Array.isArray(calls) || calls.length !== 2 || calls.some(c => c?.status !== "success" || c.complete !== true
      || !Array.isArray(c.sourceResultRefs) || !c.sourceResultRefs.length)) return;
  const operations = settlement ? ["JR_RPT01", "JR_RPT02"] : ["YFZK_RPT01"];
  const [company] = request.companies;
  if (!operations.every(op => calls.some(c => {
    if (c.source !== "finance-reports" || c.operation !== op || c.rowCount !== 0) return false;
    const params = c.arguments?.params;
    return settlement
      ? params?.companyCode === company && params.yMonStart === request.periodStart && params.yMonEnd === request.periodEnd
      : Array.isArray(params?.companyCode) && params.companyCode.length === 1 && params.companyCode[0] === company
        && params.updateTime === request.periodEnd;
  })) || (!settlement && !calls.some(c => c.source === "company-directory" && c.rowCount === 1
      && c.arguments?.period === request.periodEnd && c.arguments.selectedCode === company))) return;
  const ids = calls.flatMap(c => c.sourceResultRefs.map(ref => ref?.resultId));
  if (!ids.every(id => typeof id === "string" && id) || new Set(ids).size !== ids.length) return;
  // A name resolved before settlement preparation is independent of both
  // report sources. Carry the matching account Result into the inline Step.
  if (settlement) for (const item of evidence) {
    if (!item.resultRef || item.isError || item.operationStatus !== "succeeded") continue;
    let value;
    try { value = JSON.parse(item.result); } catch { continue; }
    const data = value?.raw?.structuredContent;
    if (value?.schema !== "agentloop.mcpToolResult/v1" || value.isError || value.raw?.isError
        || data?.schema !== "baowu.mainData.companyAccounts/v2" || data.operation !== value.toolName
        || data.period !== request.periodEnd || !Array.isArray(data.matches)
        || !data.matches.some(row => row?.accountCode === request.companies[0])) continue;
    ids.push(item.resultRef.resultId);
  }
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
