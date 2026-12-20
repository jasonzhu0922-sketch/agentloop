#!/usr/bin/env python3
"""Bounded HR report requests through the platform-selected Report Data MCP."""

import argparse
import hashlib
import json
import re
import sys
from typing import Any

TABLE = "BSTAMSHR00.V_FAWHZHSS0401"
MAX_MONTHS = 24
MAX_QUERY_LENGTH = 2_000
MONTH_PATTERN = re.compile(r"^\d{6}$")

DIMENSIONS: dict[str, list[str]] = {
    "workforce": ["在岗员工人数"],
    "gender": ["男职工人数", "女职工人数"],
    "youth": ["35岁以下职工人数"],
    "education": ["大专以下职工人数", "大专", "本科", "硕士", "博士"],
    "skill_level": ["无技能等级", "初级工", "中级工", "高级工", "技师", "高级技师"],
    "professional_title": ["未评职称", "初级职称", "中级职称", "高级职称"],
    "job_type": ["操作岗位", "技术岗位", "管理岗位"],
    "party_membership": ["中共党员人数"],
}
_source_input_file = None

ALLOWED_METRICS = frozenset(metric for metrics in DIMENSIONS.values() for metric in metrics)


class SafeError(Exception):
    """Error text is safe to expose without revealing credentials."""


def main() -> None:
    global _source_input_file
    args = parse_arguments()
    _source_input_file = args.input_file
    if args.action.startswith("prepare-"):
        from report_agent_runtime.mcp_client import ReportDataClient, call_spec
        from report_agent_runtime.source_inputs import pending_inputs
        operation = args.action.removeprefix("prepare-")
        arguments = args.request if operation == "query-report" else {"query": args.query} if operation == "resolve-organizations" else {}
        emit(pending_inputs(ReportDataClient(input_file=args.input_file), [call_spec("hr-report", operation, arguments)]))
        return
    if args.action == "describe-catalog":
        emit(describe_catalog())
    elif args.action == "latest-period":
        emit(latest_period())
    elif args.action.endswith("resolve-organizations"):
        emit(resolve_organizations(args.query))
    else:
        emit(query_report(args.request))


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Read bounded HR report data through Report Data MCP.")
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("describe-catalog")
    for prefix in ("", "prepare-"):
        commands.add_parser(prefix + "latest-period").add_argument("--input-file", nargs="?")
        resolver = commands.add_parser(prefix + "resolve-organizations")
        resolver.add_argument("--query", required=True)
        resolver.add_argument("--input-file", nargs="?")
        query = commands.add_parser(prefix + "query-report")
        query.add_argument("--request-json", required=True, help="Literal JSON object text, not a file path or @workspace reference.")
        query.add_argument("--input-file", nargs="?")
    parser.set_defaults(input_file=None)
    args = parser.parse_args()
    if args.action.endswith("resolve-organizations"):
        args.query = args.query.strip()
        if not args.query or len(args.query) > MAX_QUERY_LENGTH:
            raise SafeError(f"organization query must contain 1 to {MAX_QUERY_LENGTH} characters")
    if args.action.endswith("query-report"):
        args.request = parse_request(args.request_json)
    return args


def parse_request(raw: str) -> dict[str, Any]:
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        raise SafeError("HR report request is not valid JSON; --request-json requires literal JSON object text") from None
    if not isinstance(value, dict) or set(value) - {"months", "metrics", "organizationSelection", "companyScope"}:
        raise SafeError("HR report request contains unsupported fields")
    months = value.get("months")
    if not isinstance(months, dict) or set(months) != {"start", "end"}:
        raise SafeError("months must contain exactly start and end")
    start, end = parse_month(months.get("start"), "start month"), parse_month(months.get("end"), "end month")
    if month_index(start) > month_index(end):
        raise SafeError("start month must not be after end month")
    if month_index(end) - month_index(start) + 1 > MAX_MONTHS:
        raise SafeError(f"month range must not exceed {MAX_MONTHS} months")
    metrics = value.get("metrics")
    if not isinstance(metrics, list) or not metrics or len(metrics) > len(ALLOWED_METRICS) or any(not isinstance(metric, str) or metric not in ALLOWED_METRICS for metric in metrics):
        raise SafeError("metrics must be exact names from the fixed HR report catalog")
    metrics = list(dict.fromkeys(metrics))
    selection = value.get("organizationSelection")
    scope = value.get("companyScope", "full_company")
    if selection is not None and "companyScope" in value:
        raise SafeError("use organizationSelection or companyScope, not both")
    if selection is None:
        if scope not in ("full_company", "headquarters", "both"):
            raise SafeError("companyScope must be full_company, headquarters, or both")
    elif not isinstance(selection, dict) or set(selection) not in ({"codes", "selectionToken"}, {"schema", "codes", "selectionToken"}) or selection.get("schema", "agentloop.hrOrganizationSelection/v1") != "agentloop.hrOrganizationSelection/v1":
        raise SafeError("organizationSelection must contain codes and selectionToken")
    elif not isinstance(selection.get("codes"), list) or not selection["codes"] or len(selection["codes"]) > 50 or any(not isinstance(code, str) or not re.fullmatch(r"[A-Z0-9]{2,16}", code) for code in selection["codes"]) or not isinstance(selection.get("selectionToken"), str):
        raise SafeError("organizationSelection codes or receipt are invalid")
    return {"months": {"start": start, "end": end}, "metrics": metrics,
            **({"organizationSelection": selection} if selection is not None else {"companyScope": scope})}


def parse_month(value: Any, label: str) -> str:
    if not isinstance(value, str) or not MONTH_PATTERN.fullmatch(value):
        raise SafeError(f"{label} must use YYYYMM")
    year, month = int(value[:4]), int(value[4:])
    if year < 2000 or not 1 <= month <= 12:
        raise SafeError(f"{label} is invalid")
    return value


def month_index(value: str) -> int:
    return int(value[:4]) * 12 + int(value[4:]) - 1


def describe_catalog() -> dict[str, Any]:
    payload = {"table": TABLE, "grain": ["month", "organization_code", "metric"], "columns": [
        {"name": "month", "source": "NY", "type": "YYYYMM"}, {"name": "organization_code", "source": "ORG_CODE", "type": "string"},
        {"name": "organization_name", "source": "ORG_NAME", "type": "string"}, {"name": "metric", "source": "REPORT_ITEM_DES", "type": "enumeration"},
        {"name": "amount", "source": "MONTH_AMT", "type": "number"}],
        "dimensions": [{"id": key, "metrics": metrics} for key, metrics in DIMENSIONS.items()],
        "organizationScopes": {"full_company": "four-character code; includes subsidiaries", "headquarters": "matching four-character code plus 00; headquarters only", "both": "returns both overlapping scopes; never add them together"}}
    return result_with_receipt("describe-catalog", payload, [], source_type="configured_schema")


def report_data_call(operation: str, arguments: dict[str, Any]) -> dict[str, Any]:
    from report_agent_runtime.mcp_client import ReportDataClient, ReportDataError
    try:
        client = ReportDataClient(input_file=_source_input_file)
        result = client(source="hr-report", operation=operation, arguments=arguments)
        if isinstance(result, dict) and client.calls:
            result["sourceResultRefs"] = client.calls[-1].get("sourceResultRefs", [])
    except ReportDataError as error:
        raise SafeError(str(error)) from None
    if not isinstance(result, dict):
        raise SafeError("Report Data MCP payload is invalid")
    return result


def latest_period() -> dict[str, Any]:
    payload = report_data_call("latest-period", {})
    return result_with_receipt("latest-period", payload, table_refs(), data_mode="live")


def resolve_organizations(query: str) -> dict[str, Any]:
    return report_data_call("resolve-organizations", {"query": query})


def query_report(request: dict[str, Any]) -> dict[str, Any]:
    payload = report_data_call("query-report", request)
    payload.setdefault("request", request)
    payload.setdefault("analysisInputContract", {"schema": "agentloop.hrReportData/v1", "rowsPath": "$.rows", "consumer": "hr-report/analyze-report"})
    payload.setdefault("dataAvailability", "observations_available" if payload.get("rows") else "no_observations")
    payload.setdefault("dataMode", "live")
    caveats = ["源数据为组织级月度汇总，不含员工个人明细。", "全公司与总部范围重叠，二者不能相加。", "组织层级可能重叠，未经互斥范围核验不能汇总跨组织人数。"]
    return result_with_receipt("query-report", payload, table_refs(), caveats=caveats, data_mode="live")


def table_refs() -> list[dict[str, str]]:
    return [{"uri": "mcp://report-data/hr-report", "title": "HR monthly organization report"}]


def result_with_receipt(action: str, payload: dict[str, Any], source_refs: list[dict[str, str]], source_type: str = "eplat_sql_service", caveats: list[str] | None = None, data_mode: str | None = None) -> dict[str, Any]:
    caveats = caveats or []
    mode = data_mode or payload.get("dataMode")
    seed = json.dumps({"action": action, "payload": payload, "sourceRefs": source_refs}, ensure_ascii=False, sort_keys=True, default=str)
    row_count = len(payload.get("rows", [])) if isinstance(payload.get("rows"), list) else int(bool(action == "latest-period" and payload.get("latestMonth")))
    satisfied = ["source_summary", "record_counts"]
    facts: list[dict[str, Any]] = [{"kind": "source_summary", "toolName": "hr_report_data.py", "textPreview": f"HR report {action} returned {row_count} record(s).", "fields": [{"name": "action", "value": action}, {"name": "recordCount", "value": str(row_count)}, *([{"name": "dataMode", "value": mode}] if mode else [])]}]
    if action == "describe-catalog":
        satisfied.append("schema_summary")
        facts.append({"kind": "schema_summary", "toolName": "hr_report_data.py", "textPreview": "The fixed HR report table, grain, fields and metric values were described.", "fields": [{"name": "table", "value": TABLE}, {"name": "metricCount", "value": str(len(ALLOWED_METRICS))}]})
    if action == "query-report":
        satisfied.append("structured_extraction_artifact")
        facts.append({"kind": "structured_extraction_artifact", "toolName": "hr_report_data.py", "textPreview": "The complete bounded HR report rows are retained for downstream analysis.", "fields": [{"name": "schema", "value": "agentloop.hrReportData/v1"}, {"name": "rowsPath", "value": "$.rows"}, {"name": "consumer", "value": "hr-report/analyze-report"}]})
    return {"schema": "agentloop.hrReportData/v1", "action": action, **({"dataMode": mode} if mode else {}), **payload,
        "assessmentProjection": {"action": action, "recordCount": row_count, "caveats": caveats},
        "evidenceReceipt": {"schema": "agentloop.toolEvidenceReceipt/v1", "sourceType": source_type, **({"dataMode": mode} if mode else {}), "receiptId": hashlib.sha256(seed.encode()).hexdigest()[:32], "sourceRefs": source_refs, "facts": facts,
            "workflowProgress": {"schema": "agentloop.evidenceWorkflowProgress/v1", "completedRequirementIds": ["bounded_hr_report_rows"] if action == "query-report" else [], "required": ([{"id": "hr_report_analysis", "instruction": "Run hr-report/analyze-report before reporting numerical HR conclusions.", "requiredEvidenceKinds": ["derived_aggregation"], "scope": "downstream_step"}] if action == "query-report" else [])},
            "caveats": caveats, "evidenceKinds": {"satisfied": satisfied, "caveated": ["explicit_caveats"] if caveats else [], "failed": []}}}


def emit(value: dict[str, Any]) -> None:
    print(json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str))


if __name__ == "__main__":
    from report_agent_runtime.mcp_client import ReportDataError
    try:
        main()
    except (SafeError, ValueError, ReportDataError) as error:
        print(json.dumps({"schema": "agentloop.hrReportDataError/v1", "error": str(error), "error_detail": error.to_dict() if hasattr(error, "to_dict") else None}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
