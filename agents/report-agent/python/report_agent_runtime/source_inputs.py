"""Declare business source requests; Runtime owns every MCP call and Result."""
import importlib
import json
import sys
from pathlib import Path
from .mcp_client import ACCOUNT_GET, ReportDataClient, ReportDataError, call_spec


def prepare_inputs(skill_root, request, input_file=None):
    root = Path(skill_root).resolve()
    skill = json.loads((root / "agentloop.skill.json").read_text())["identity"]["name"]
    sys.path.insert(0, str(root))
    reader = ReportDataClient(input_file=input_file)
    specs = []
    if skill in ("prepay-overdue-report", "banned-supplier-report"):
        from .runner import validate_request
        request = validate_request(request, skill)
        fetch = importlib.import_module("scripts.fetch_mcp_inputs")
        if skill == "prepay-overdue-report":
            period = request["periodEnd"]
            missing = [code for code in request["companies"] if reader.account_row(period, code, prepare=True) is None]
            if missing:
                specs.append({"tool": ACCOUNT_GET, "arguments": {"period": period, "codes": missing}})
        for company in request["companies"]:
            if skill == "prepay-overdue-report":
                specs.extend([
                    call_spec("finance-reports", "YFZK_RPT01", {"params": fetch._rpt01_params(company, request["periodEnd"], company_flag="集团外", expire_num=1, busi_types=[])}),
                ])
            else:
                params = {"companyCode": company, "yMonStart": request["periodStart"], "yMonEnd": request["periodEnd"]}
                primary = [call_spec("finance-reports", op, {"params": params}) for op in ("JR_RPT01", "JR_RPT02")]
                specs.extend(primary)
                if reader.has(primary[0]):
                    try:
                        document = reader(**primary[0]["arguments"])
                    except ReportDataError as error:
                        if error.category != "read_required" and not any(item["value"].get("isError") is True for item in reader._matches(primary[0]["tool"], primary[0]["arguments"])):
                            raise
                    else:
                        rows = fetch.document_rows(document)
                        if rows:
                            bills = fetch._field_values(rows, fetch.BILL_NO_FIELDS)
                            if not bills:
                                raise ValueError("JR_RPT01 缺少 BILL_NO，不能生成附件请求")
                            specs.extend(call_spec("supplier-attachments", op, {("billNos" if op == "S_BZ_OC_995" else "billNo"): bills, "companyCode": []}) for op in ("S_BZ_OC_996", "S_BZ_OC_995"))
    elif skill == "enterprise-info-query":
        sys.path.insert(0, str(root / "scripts"))
        runner = importlib.import_module("run_report")
        request = runner._request(json.dumps(request, ensure_ascii=False))
        name, mode = request["enterpriseName"], request["mode"]
        operations = {"search": ["search"], "detail": ["detail", "creditScore", "entCreditRating"],
                      "credit": ["creditScore", "entCreditRating"], "equity-graph": ["stockReport"],
                      "financial": ["zCFZBList", "zYCWZBList"], "balance-sheet": ["zCFZBList"],
                      "annual-report": ["reportListByName"], "investments": []}[mode]
        for operation in operations:
            args = {"busiName": name, "offset": request["offset"] if operation in ("search", "detail") else 0}
            if operation == "search":
                args.update(matchType=request["matchType"], region=request["region"])
            specs.append(call_spec("enterprise-info", operation, args))
        if mode == "investments":
            investment = importlib.import_module("enterprise_investments")
            rows = []
            for offset in range(investment.MAX_INVESTMENTS // investment.PAGE_SIZE):
                spec = call_spec("enterprise-info", "investments", {"busiName": name, "offset": offset})
                specs.append(spec)
                if spec["tool"] == ACCOUNT_GET or not reader.has(spec):
                    break
                try:
                    page = investment._investments_payload(reader(**spec["arguments"]))
                except ReportDataError as error:
                    if error.category != "read_required" and not any(item["value"].get("isError") is True for item in reader._matches(spec["tool"], spec["arguments"])):
                        raise
                    break
                page_rows = investment._investment_rows(page)
                rows.extend(page_rows)
                count = investment._investment_count(page)
                if not page_rows or (count is not None and len(rows) >= count) or len(rows) >= investment.MAX_INVESTMENTS:
                    break
    else:
        raise ValueError("unsupported report Skill")
    # pending_inputs validates complete payloads, including all read-back
    # chunks. Discard discovery reads before counting these exact inputs.
    reader.calls.clear()
    prepared = pending_inputs(reader, specs)
    if input_file and prepared["status"] == "calls_required":
        prepared["inputSha256"] = reader.input_sha256
    if (skill in ("prepay-overdue-report", "banned-supplier-report") and prepared["status"] == "ready"
            and request.get("kind", "report") == "report" and len(request["companies"]) == 1):
        prepay = skill == "prepay-overdue-report"
        if len(reader.calls) == (1 if prepay else 2) and all(call["rowCount"] == 0 for call in reader.calls):
            from .runner import delivery_receipt, empty_company
            company = request["companies"][0]
            if prepay:
                reader.account_row(request["periodEnd"], company)
            return delivery_receipt(skill, request, reader, [empty_company(skill, company)], "empty")
    return prepared


def pending_inputs(reader, specs):
    pending = []
    source_errors = []
    for spec in specs:
        if spec["tool"] == ACCOUNT_GET or not reader.has(spec):
            pending.append(spec)
            continue
        try:
            reader(**spec["arguments"])
        except ReportDataError as error:
            if error.category != "read_required":
                entries = reader._matches(spec["tool"], spec["arguments"])
                if not any(item["value"].get("isError") is True or item["value"].get("raw", {}).get("isError") is True for item in entries):
                    raise
                source_errors.append(error.to_dict())
                continue
            # The server advertises immutable bytes. Ask Runtime to read them;
            # no script replays acquisition or opens a network connection.
            entry = reader._matches(spec["tool"], spec["arguments"])[0]
            ref = entry["value"]["raw"]["structuredContent"]["payloadRef"]
            offset = error.required_calls[0]["arguments"]["offset"]
            while offset < ref["byteLength"]:
                call = {"tool": "report_data_read", "arguments": {"resultId": ref["resultId"], "offset": offset, "length": min(32768, ref["byteLength"] - offset)}}
                known = [item for item in reader._matches(call["tool"], call["arguments"]) if item["value"].get("serverKey") == entry["value"].get("serverKey")]
                if known:
                    length = known[0]["value"]["raw"]["structuredContent"].get("byteLength")
                    if type(length) is not int or not 0 < length <= call["arguments"]["length"]:
                        raise ReportDataError("MCP chunk 长度无效", category="protocol")
                    offset += length
                else:
                    pending.append(call)
                    offset += call["arguments"]["length"]
    unique = {json.dumps(call, sort_keys=True, ensure_ascii=False): call for call in pending}
    calls = list(unique.values())
    return {"schema": "report-agent.sourceInputs/v1", "status": "calls_required" if calls else "ready_with_source_failures" if source_errors else "ready",
            "sourceErrors": source_errors,
            "calls": calls[:32], "remainingCallCount": max(0, len(calls) - 32),
            "instruction": "调用当前 Runtime 中管理端已注册且已绑定的对应 MCP 工具；用 materialize_result_json 保存正式 Results。把新增 Results 与先前物化回执保存为新的索引 bundle 后重新 prepare-inputs；ready 后才运行报告生成。禁止手工重建来源 JSON。"}

