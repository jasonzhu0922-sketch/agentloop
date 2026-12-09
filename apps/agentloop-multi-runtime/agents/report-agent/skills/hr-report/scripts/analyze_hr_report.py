#!/usr/bin/env python3
"""Reproducible analysis of bounded hr-report query rows."""

import argparse
import hashlib
import json
import math
import os
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any


MAX_ROWS = 10_000
MAX_FACTS_PER_SECTION = 2_000
MAX_RANKING_ENTRIES = 100

DISTRIBUTIONS: dict[str, list[str]] = {
    "gender": ["男职工人数", "女职工人数"],
    "education": ["大专以下职工人数", "大专", "本科", "硕士", "博士"],
    "skill_level": ["无技能等级", "初级工", "中级工", "高级工", "技师", "高级技师"],
    "professional_title": ["未评职称", "初级职称", "中级职称", "高级职称"],
    "job_type": ["操作岗位", "技术岗位", "管理岗位"],
}
SUBSET_RATIOS = {
    "youth_share": "35岁以下职工人数",
    "party_member_share": "中共党员人数",
}
COMPOSITE_SHARES = {
    "education": {"本科及以上": ["本科", "硕士", "博士"], "硕士及以上": ["硕士", "博士"]},
    "professional_title": {"中级及以上职称": ["中级职称", "高级职称"]},
}


class SafeError(Exception):
    pass


def main() -> None:
    parser = argparse.ArgumentParser(description="Analyze HR report rows.")
    parser.add_argument("action", nargs="?", choices=["analyze-report", "analyze-report-with-context"])
    parser.add_argument("--input-file", required=True)
    parser.add_argument(
        "--business-context",
        default="",
        help="Preserve exact user-supplied business context for model interpretation before HTML rendering.",
    )
    args = parser.parse_args()
    if args.action == "analyze-report-with-context" and not args.business_context.strip():
        parser.error("analyze-report-with-context requires --business-context")
    source = read_source(Path(args.input_file))
    rows, invalid_count = normalize_rows(source.get("rows"))
    aggregated, duplicate_count = aggregate_rows(rows)
    metric_series = build_metric_series(aggregated)
    distributions = build_distributions(aggregated)
    subset_ratios = build_subset_ratios(aggregated)
    rankings = build_rankings(aggregated)
    caveats = analysis_caveats(source, invalid_count, duplicate_count, metric_series, distributions, subset_ratios, rankings)
    business_context = args.business_context.strip()
    if len(business_context) > 4000:
        raise SafeError("business context must not exceed 4000 characters")
    fact_catalog = build_fact_catalog(metric_series, distributions, subset_ratios) if business_context else []
    receipt_id = source_receipt_id(source)
    result = {
        "schema": "agentloop.hrReportAnalysis/v1",
        "dataMode": source.get("dataMode") or (source.get("evidenceReceipt") or {}).get("dataMode"),
        "derivedFrom": {
            "sourceSchema": source.get("schema"),
            "action": source.get("action"),
            "sourceReceiptId": receipt_id,
            "dataMode": source.get("dataMode") or (source.get("evidenceReceipt") or {}).get("dataMode"),
        },
        "inputQuality": {
            "rawRowCount": len(source.get("rows", [])),
            "validRowCount": len(rows),
            "invalidRowCount": invalid_count,
            "duplicateGrainRowCount": duplicate_count,
            "aggregatedGrainCount": len(aggregated),
        },
        "metricSeries": bounded(metric_series),
        "distributions": bounded(distributions),
        "subsetRatios": bounded(subset_ratios),
        "rankings": bounded(rankings),
        "calculationCaveats": caveats,
        "businessContext": business_context,
        "factCatalog": fact_catalog,
    }
    if business_context:
        result["interpretationIndex"] = interpretation_index(fact_catalog)
    result["evidenceReceipt"] = analysis_receipt(result)
    print(json.dumps(command_computation_envelope(result, Path(args.input_file)), ensure_ascii=False, separators=(",", ":")))


def command_computation_envelope(result: dict[str, Any], input_path: Path) -> dict[str, Any]:
    """Wrap the domain result in the Runtime's source-bound computation contract."""
    return {
        "schema": "agentloop.commandComputation/v1",
        "inputRefs": [{"path": workspace_relative_path(input_path)}],
        "facts": {"analysis": result},
        "caveats": list(result.get("calculationCaveats", [])),
        # Keep the Skill receipt at the document root so the Runtime can bind
        # both command-computation provenance and the declared workflow action.
        "evidenceReceipt": result["evidenceReceipt"],
    }


def workspace_relative_path(path: Path) -> str:
    """Match Runtime's normalized workspace path used in computationInputs."""
    workspace_raw = os.environ.get("AGENTLOOP_WORKSPACE_ROOT")
    if not workspace_raw and not path.is_absolute():
        return path.as_posix()
    resolved = path.expanduser().resolve()
    if workspace_raw:
        workspace = Path(workspace_raw).expanduser().resolve()
        try:
            return resolved.relative_to(workspace).as_posix()
        except ValueError:
            pass
    # Local CLI tests may use a temporary input outside a Run workspace. Keep
    # that mode explicit; a real Runtime invocation always supplies the env.
    return resolved.as_posix()


def read_source(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        raise SafeError("HR report input file is unavailable or invalid") from None
    value = unwrap_runtime_result_bundle(value)
    if not isinstance(value, dict) or value.get("schema") != "agentloop.hrReportData/v1" or value.get("action") != "query-report":
        raise SafeError("input file must be an hr-report query-report result")
    if not isinstance(value.get("rows"), list):
        raise SafeError("HR report input does not contain raw rows")
    if len(value["rows"]) > MAX_ROWS:
        raise SafeError(f"HR report input exceeds the {MAX_ROWS}-row analysis limit")
    return value


def unwrap_runtime_result_bundle(value: Any) -> Any:
    """Accept the exact JSON bundle written by materialize_result_json."""
    if not isinstance(value, dict) or value.get("schema") != "agentloop.runtimeResultEvidenceBundle/v1":
        return value
    sources = value.get("sources")
    if not isinstance(sources, list) or not sources:
        raise SafeError("HR materialized evidence bundle does not contain a query-report result")
    candidates: list[dict[str, Any]] = []
    for source in sources:
        if not isinstance(source, dict):
            continue
        source_value = source.get("value")
        if isinstance(source_value, dict) and isinstance(source_value.get("stdout"), str):
            try:
                source_value = json.loads(source_value["stdout"])
            except json.JSONDecodeError:
                continue
        if isinstance(source_value, dict) and source_value.get("schema") == "agentloop.hrReportData/v1" and source_value.get("action") == "query-report":
            candidates.append(source_value)
    if len(candidates) != 1:
        raise SafeError("HR materialized evidence bundle must contain exactly one query-report result")
    return candidates[0]


def normalize_rows(raw_rows: Any) -> tuple[list[dict[str, Any]], int]:
    rows: list[dict[str, Any]] = []
    invalid = 0
    for raw in raw_rows:
        if not isinstance(raw, dict):
            invalid += 1
            continue
        try:
            month = str(raw["month"])
            code = str(raw["organization_code"])
            name = str(raw["organization_name"])
            metric = str(raw["metric"])
            amount = float(raw["amount"])
        except (KeyError, TypeError, ValueError):
            invalid += 1
            continue
        if len(month) != 6 or not month.isdigit() or not code or not name or not metric or not math.isfinite(amount) or amount < 0:
            invalid += 1
            continue
        rows.append({"month": month, "organizationCode": code, "organizationName": name, "metric": metric, "amount": amount})
    if not rows:
        raise SafeError("HR report input contains no valid non-negative numeric rows")
    return rows, invalid


def aggregate_rows(rows: list[dict[str, Any]]) -> tuple[dict[tuple[str, str, str, str], float], int]:
    values: dict[tuple[str, str, str, str], float] = defaultdict(float)
    counts: dict[tuple[str, str, str, str], int] = defaultdict(int)
    for row in rows:
        key = (row["month"], row["organizationCode"], row["organizationName"], row["metric"])
        values[key] += row["amount"]
        counts[key] += 1
    return dict(values), sum(count - 1 for count in counts.values())


def build_metric_series(values: dict[tuple[str, str, str, str], float]) -> list[dict[str, Any]]:
    groups: dict[tuple[str, str, str], list[tuple[str, float]]] = defaultdict(list)
    for (month, code, name, metric), amount in values.items():
        groups[(code, name, metric)].append((month, amount))
    result: list[dict[str, Any]] = []
    for (code, name, metric), observations in sorted(groups.items()):
        ordered = sorted(observations)
        first_month, first_amount = ordered[0]
        last_month, last_amount = ordered[-1]
        change_available = len(ordered) > 1
        absolute = last_amount - first_amount if change_available else None
        rate = None if not change_available or first_amount == 0 else absolute / first_amount
        result.append({
            "organization": organization_identity(code, name),
            "metric": metric,
            "observations": [{"month": month, "amount": amount} for month, amount in ordered],
            "coverage": {"monthCount": len(ordered), "start": first_month, "end": last_month},
            "change": {
                "computable": change_available,
                "absolute": absolute,
                "rate": rate,
                "direction": direction(absolute) if change_available else None,
            },
        })
    return result


def build_distributions(values: dict[tuple[str, str, str, str], float]) -> list[dict[str, Any]]:
    groups = rows_by_org_month(values)
    output: list[dict[str, Any]] = []
    for (month, code, name), metrics in sorted(groups.items()):
        for dimension, required in DISTRIBUTIONS.items():
            if not set(required).issubset(metrics):
                continue
            total = sum(metrics[metric] for metric in required)
            output.append({
                "month": month,
                "organization": organization_identity(code, name),
                "dimension": dimension,
                "total": total,
                "items": [
                    {"metric": metric, "amount": metrics[metric], "share": None if total == 0 else metrics[metric] / total}
                    for metric in required
                ],
            })
    return output


def build_subset_ratios(values: dict[tuple[str, str, str, str], float]) -> list[dict[str, Any]]:
    groups = rows_by_org_month(values)
    output: list[dict[str, Any]] = []
    for (month, code, name), metrics in sorted(groups.items()):
        workforce = metrics.get("在岗员工人数")
        if workforce is None:
            continue
        for ratio_id, subset_metric in SUBSET_RATIOS.items():
            if subset_metric not in metrics:
                continue
            subset = metrics[subset_metric]
            output.append({
                "month": month,
                "organization": organization_identity(code, name),
                "ratio": ratio_id,
                "numeratorMetric": subset_metric,
                "numerator": subset,
                "denominatorMetric": "在岗员工人数",
                "denominator": workforce,
                "value": None if workforce == 0 else subset / workforce,
                "computable": workforce > 0,
            })
    return output


def build_rankings(values: dict[tuple[str, str, str, str], float]) -> list[dict[str, Any]]:
    groups: dict[tuple[str, str, str], list[tuple[str, str, float]]] = defaultdict(list)
    for (month, code, name, metric), amount in values.items():
        groups[(month, metric, scope_kind(code))].append((code, name, amount))
    output: list[dict[str, Any]] = []
    for (month, metric, scope), entries in sorted(groups.items()):
        if len(entries) < 2:
            continue
        ordered = sorted(entries, key=lambda item: (-item[2], item[0]))
        delivered = ordered[:MAX_RANKING_ENTRIES]
        output.append({
            "month": month,
            "metric": metric,
            "scope": scope,
            "organizationCount": len(ordered),
            "entries": [
                {"rank": index + 1, "organizationCode": code, "organizationName": name, "amount": amount}
                for index, (code, name, amount) in enumerate(delivered)
            ],
            "truncated": len(delivered) < len(ordered),
        })
    return output


def rows_by_org_month(values: dict[tuple[str, str, str, str], float]) -> dict[tuple[str, str, str], dict[str, float]]:
    groups: dict[tuple[str, str, str], dict[str, float]] = defaultdict(dict)
    for (month, code, name, metric), amount in values.items():
        groups[(month, code, name)][metric] = amount
    return groups


def organization_identity(code: str, name: str) -> dict[str, str]:
    return {"code": code, "name": name, "scope": scope_kind(code)}


def scope_kind(code: str) -> str:
    if len(code) == 4:
        return "full_company"
    if len(code) == 6 and code.endswith("00"):
        return "headquarters"
    return "other"


def direction(value: float | None) -> str | None:
    if value is None:
        return None
    if value > 0:
        return "up"
    if value < 0:
        return "down"
    return "flat"


def bounded(items: list[dict[str, Any]]) -> dict[str, Any]:
    delivered = items[:MAX_FACTS_PER_SECTION]
    return {"totalCount": len(items), "items": delivered, "truncated": len(delivered) < len(items)}


def build_fact_catalog(series: list[dict[str, Any]], distributions: list[dict[str, Any]], ratios: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Stable references to computed facts; narrative authors never rewrite numbers."""
    facts: list[dict[str, Any]] = []
    for item in series:
        for observation in item["observations"]:
            facts.append({"organization": item["organization"], "month": observation["month"],
                          "label": item["metric"], "amount": observation["amount"], "kind": "amount"})
    for item in distributions:
        for sub in item["items"]:
            facts.append({"organization": item["organization"], "month": item["month"],
                          "label": sub["metric"], "dimension": item["dimension"], "amount": sub["amount"],
                          "denominator": item["total"], "value": sub["share"], "kind": "share"})
    for item in ratios:
        if item["computable"]:
            facts.append({"organization": item["organization"], "month": item["month"],
                          "label": item["ratio"], "amount": item["numerator"],
                          "denominator": item["denominator"], "value": item["value"], "kind": "ratio"})
    # Append composites so existing IDs continue to identify the same facts.
    # Dimension totals (particularly titles) need not equal workforce totals.
    for item in distributions:
        if item["total"] <= 0:
            continue
        amounts = {sub["metric"]: sub["amount"] for sub in item["items"]}
        for label, metrics in COMPOSITE_SHARES.get(item["dimension"], {}).items():
            amount = sum(amounts[metric] for metric in metrics)
            facts.append({"organization": item["organization"], "month": item["month"],
                          "label": label, "dimension": item["dimension"], "amount": amount,
                          "denominator": item["total"], "value": amount / item["total"], "kind": "share"})
    for index, fact in enumerate(facts):
        fact["id"] = f"f{index + 1}"
    return facts


def interpretation_index(facts: list[dict[str, Any]]) -> dict[str, Any]:
    """A lossless table view for one bounded model read, not another receipt.

    Each row keeps the exact catalog ID and values. Organizations are shared
    once rather than repeated on every fact; renderers still use factCatalog.
    """
    columns = ["id", "month", "organizationCode", "kind", "label", "dimension", "amount", "denominator", "value"]
    return {
        "schema": "agentloop.hrInterpretationIndex/v1",
        "organizations": {fact["organization"]["code"]: fact["organization"] for fact in facts},
        "columns": columns,
        "rows": [[fact["organization"]["code"] if key == "organizationCode" else fact.get(key)
                  for key in columns] for fact in facts],
        "rowCount": len(facts),
    }


def source_receipt_id(source: dict[str, Any]) -> str | None:
    receipt = source.get("evidenceReceipt")
    if not isinstance(receipt, dict):
        return None
    value = receipt.get("receiptId")
    return value if isinstance(value, str) and value else None


def analysis_caveats(
    source: dict[str, Any], invalid: int, duplicates: int,
    metric_series: list[dict[str, Any]], distributions: list[dict[str, Any]],
    ratios: list[dict[str, Any]], rankings: list[dict[str, Any]],
) -> list[str]:
    caveats = [
        "全公司与总部范围重叠，分析和排名分别展示，二者不能相加。",
        "组织层级可能重叠，未计算跨组织总人数。",
        "月度汇总变化不能识别入职、离职、调动或变化原因。",
    ]
    if source.get("truncated") is True:
        caveats.append("源查询结果已截断，不能代表所请求范围的完整数据。")
    data_mode = source.get("dataMode") or (source.get("evidenceReceipt") or {}).get("dataMode")
    if data_mode == "mock":
        caveats.append("源回执 dataMode=mock；数值为模拟数据，仅供演示。")
    elif data_mode in {None, "unknown"}:
        caveats.append("源回执未明确 live/mock 模式，不将结果称为模拟数据或已核验的实时数据。")
    if invalid:
        caveats.append(f"计算排除了 {invalid} 条无效原始记录。")
    if duplicates:
        caveats.append(f"同月份、组织和指标存在 {duplicates} 条重复粒度附加记录，计算时已求和。")
    for label, items in (("指标系列", metric_series), ("结构分布", distributions), ("比率", ratios), ("排名", rankings)):
        if len(items) > MAX_FACTS_PER_SECTION:
            caveats.append(f"交付的{label}最多保留 {MAX_FACTS_PER_SECTION} 项。")
    return caveats


def analysis_receipt(result: dict[str, Any]) -> dict[str, Any]:
    # Hash the complete analysis, but do not embed its statistics in multiple
    # receipts. Runtime authenticates the full facts.analysis via inputRefs.
    seed = json.dumps(result, ensure_ascii=False, sort_keys=True)
    facts = {
        "schema": "agentloop.deliveryFacts/v1",
        "kind": "hr_report_analysis",
        "sourceReceiptId": result["derivedFrom"]["sourceReceiptId"],
        "dataMode": result.get("dataMode"),
        "analysisPath": "$.facts.analysis",
        "materializedAnalysisPointer": "/sources/0/value/computationReceipt/facts/analysis",
        "interpretationIndexPointer": "/computationReceipt/facts/analysis/interpretationIndex",
        "inputQuality": result["inputQuality"],
        "sections": {name: {"totalCount": result[name]["totalCount"], "truncated": result[name]["truncated"]}
                     for name in ("metricSeries", "distributions", "subsetRatios", "rankings")},
        "factCount": len(result["factCatalog"]),
    }
    return {
        "schema": "agentloop.toolEvidenceReceipt/v1",
        "sourceType": "derived_computation",
        "receiptId": hashlib.sha256(seed.encode("utf-8")).hexdigest()[:32],
        "sourceRefs": [],
        "facts": [{
            "kind": "derived_aggregation",
            "toolName": "analyze_hr_report.py",
            "textPreview": "HR report distributions, subset ratios, rankings and month changes were computed from the retained raw rows.",
            "fields": [
                {"name": "validRowCount", "value": str(result["inputQuality"]["validRowCount"])},
                {"name": "metricSeriesCount", "value": str(result["metricSeries"]["totalCount"])},
                {"name": "distributionCount", "value": str(result["distributions"]["totalCount"])},
                {"name": "subsetRatioCount", "value": str(result["subsetRatios"]["totalCount"])},
                {"name": "rankingCount", "value": str(result["rankings"]["totalCount"])},
                *([{"name": "dataMode", "value": result["derivedFrom"].get("dataMode")}] if result["derivedFrom"].get("dataMode") else []),
            ],
        }],
        "deliveryFacts": facts,
        "workflowProgress": {
            "schema": "agentloop.evidenceWorkflowProgress/v1",
            "completedRequirementIds": ["hr_report_analysis"],
            "required": [],
        },
        "caveats": result["calculationCaveats"],
        "evidenceKinds": {"satisfied": ["derived_aggregation"], "caveated": ["explicit_caveats"], "failed": []},
    }


if __name__ == "__main__":
    try:
        main()
    except SafeError as error:
        print(json.dumps({"schema": "agentloop.hrReportAnalysisError/v1", "error": str(error)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
