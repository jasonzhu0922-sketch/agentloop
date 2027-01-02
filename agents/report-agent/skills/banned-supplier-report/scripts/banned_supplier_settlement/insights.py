"""生成禁入供应商报告追问所需的固定结构洞察文件。"""
from __future__ import annotations

import json
import math
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

from scripts.reporting.periods import period_range_label


SCHEMA_VERSION = 1


def _definitions():
    return {
        "bill_amount": "BILL_ALL_AMT 汇总，报支/结算单金额",
        "pay_amount": "PAY_AMT 汇总，支付金额；空值按 0 计",
        "booked_amount": "PAYED_RMB_AMT 汇总，入账金额；空值按 0 计",
        "rejected": "settlement_status 为驳回",
        "missing_review": "data5 标记经过智能审单，但 data4 中对应报支单号无附件上传记录",
        "data_missing": "data5 中对应报支单号未标记经过智能审单",
        "resubmission_after_reject": "同一供应商+发票存在驳回→后续复核通过时间线；初次驳回单与重新提交入账单可不同",
    }


def _money(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    return round(number, 2) if math.isfinite(number) else 0.0


def _group_sum(rows, key):
    total = 0.0
    for row in rows:
        try:
            value = float(row.get(key) or 0)
        except (TypeError, ValueError):
            continue
        if math.isfinite(value):
            total += value
    return _money(total)


def _counts(rows, key):
    counts = defaultdict(int)
    for row in rows:
        counts[str(row.get(key) or "未知")] += 1
    return dict(sorted(counts.items()))


def _wan_text(value):
    return f"{float(value or 0) / 10000:.2f}"


def _summary_text(summary):
    review = summary.get("review") or {}
    rejected = summary.get("rejected") or {}
    settled = summary.get("settled") or {}
    parts = [
        f"涉及禁入供应商{int(summary.get('vendor_count') or 0)}家、"
        f"标财拦截报支{int(summary.get('bill_count') or 0)}笔",
        f"结算复核表完整{int(review.get('provided_bill_count') or 0)}笔，"
        f"实际入账{_wan_text(settled.get('amount'))}万元",
    ]
    rejected_text = f"驳回{int(rejected.get('bill_count') or 0)}笔"
    if int(rejected.get('bill_count') or 0):
        rejected_text += f"，金额{_wan_text(rejected.get('bill_amount'))}万元"
    parts.append(rejected_text)
    if int(review.get('missing_bill_count') or 0):
        parts.append(
            f"{int(review['missing_bill_count'])}笔未提供结算复核表")
    if int(review.get('data_missing_bill_count') or 0):
        parts.append(
            f"另有{int(review['data_missing_bill_count'])}笔"
            "未能核实结算复核表提供情况")
    return "；".join(parts) + "。"


def _conclusion(name, period_start, period_end, summary):
    label = period_range_label(str(period_start), str(period_end))
    return f"{label}，{str(name or '').strip()}{_summary_text(summary)}"


def _base_summary(rows):
    vendors = {}
    companies = {}
    for row in rows:
        vendor_key = str(row.get("vendor_code") or "")
        company_key = str(row.get("company_code") or "")
        if vendor_key:
            vendors.setdefault(vendor_key, str(row.get("vendor_name") or ""))
        if company_key:
            companies.setdefault(company_key, str(row.get("company_name") or ""))

    rejected = [row for row in rows if row.get("settlement_status") == "驳回"]
    missing = [row for row in rows if row.get("missing_review")]
    missing_rejected = [
        row for row in missing if row.get("settlement_status") == "驳回"
    ]
    data_missing = [row for row in rows if row.get("data_missing")]
    settled_rows = [
        row for row in rows
        if any(status in str(row.get("bill_status") or "")
                for status in ("复核通过", "部分付款", "全部付款"))
    ]
    return {
        "vendor_count": len(vendors),
        "company_count": len(companies),
        "bill_count": len(rows),
        "amounts": {
            "bill": _group_sum(rows, "bill_all_amt"),
            "intercept": _group_sum(rows, "intercept_amt"),
            "pay": _group_sum(rows, "pay_amt"),
            "booked": _group_sum(rows, "payed_amt"),
        },
        "bill_status_counts": _counts(rows, "bill_status"),
        "rejected": {
            "bill_count": len(rejected),
            "bill_amount": _group_sum(rejected, "bill_all_amt"),
            "pay_amount": _group_sum(rejected, "pay_amt"),
        },
        "settled": {
            "bill_count": len(settled_rows),
            "amount": _group_sum(settled_rows, "payed_amt"),
        },
        "review": {
            "provided_bill_count": len(rows) - len(missing) - len(data_missing),
            "missing_bill_count": len(missing),
            "missing_bill_amount": _group_sum(missing, "bill_all_amt"),
            "missing_rejected_bill_count": len(missing_rejected),
            "missing_rejected_bill_amount": _group_sum(
                missing_rejected, "bill_all_amt"),
            "data_missing_bill_count": len(data_missing),
            "data_missing_bill_amount": _group_sum(data_missing, "bill_all_amt"),
        },
    }


def _company_summaries(rows):
    grouped = defaultdict(list)
    for row in rows:
        grouped[str(row.get("company_code") or "未知")].append(row)

    result = []
    for code, company_rows in grouped.items():
        item = {
            "company_code": code,
            "company_name": str(
                company_rows[0].get("company_name") or ""),
            **_base_summary(company_rows),
        }
        result.append(item)
    return sorted(
        result,
        key=lambda item: (-item["amounts"]["bill"], item["company_code"]),
    )


def _vendor_summaries(rows):
    grouped = defaultdict(list)
    for row in rows:
        grouped[str(row.get("vendor_code") or "未知")].append(row)

    result = []
    for code, vendor_rows in grouped.items():
        companies = {}
        for row in vendor_rows:
            company_code = str(row.get("company_code") or "")
            if company_code:
                companies[company_code] = str(
                    row.get("company_name") or "")
        item = {
            "vendor_code": code,
            "vendor_name": str(vendor_rows[0].get("vendor_name") or ""),
            "company_codes": sorted(companies),
            "company_names": [companies[key] for key in sorted(companies)],
            **_base_summary(vendor_rows),
        }
        result.append(item)

    return sorted(
        result,
        key=lambda item: (-item["amounts"]["bill"], item["vendor_code"]),
    )


def build_insights(aggregated, scope_code="", scope_name=""):
    """从聚合结果生成稳定的追问洞察结构。"""
    rows = list(aggregated.get("bill_details") or [])
    vendors = _vendor_summaries(rows)
    period_start = str(aggregated.get("period_start") or "")
    period_end = str(aggregated.get("period_end") or "")
    summary = _base_summary(rows)
    conclusion = _conclusion(
        scope_name or aggregated.get("group_name") or "",
        period_start,
        period_end,
        summary,
    )
    return {
        "schema_version": SCHEMA_VERSION,
        "report_type": "banned_supplier_settlement",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "scope": {
            "code": str(scope_code or aggregated.get("scope_code") or ""),
            "name": str(scope_name or aggregated.get("group_name") or ""),
            "period_start": period_start,
            "period_end": period_end,
        },
        "summary": summary,
        "conclusion": conclusion,
        "company_summary": _company_summaries(rows),
        "vendor_summary": vendors,
        "cross_company_vendors": [
            item for item in vendors if len(item["company_codes"]) > 1
        ],
        "bills": rows,
        "resubmission_after_reject": {
            "initially_rejected_bill_count": int(
                aggregated.get("initially_rejected_then_passed_bill_count") or 0),
            "resubmitted_passed_bill_count": int(
                aggregated.get("resubmitted_passed_after_reject_bill_count") or 0),
        },
        "definitions": _definitions(),
    }


def insights_filename(period_start, period_end):
    if str(period_start) == str(period_end):
        period = str(period_start)
    else:
        period = f"{period_start}_{period_end}"
    return f"禁入供应商结算洞察_{period}.json"


def batch_insights_filename(period_start=None, period_end=None):
    if period_start and period_end:
        period = period_start
        if str(period_start) != str(period_end):
            period = f"{period_start}_{period_end}"
        return f"insights_batch_{period}.json"
    return "insights_batch.json"


def _merge_base_summaries(summaries):
    result = {
        "bill_count": 0,
        "amounts": {"bill": 0, "intercept": 0, "pay": 0, "booked": 0},
        "bill_status_counts": defaultdict(int),
        "rejected": {
            "bill_count": 0, "bill_amount": 0, "pay_amount": 0,
        },
        "settled": {"bill_count": 0, "amount": 0},
        "review": {
            "provided_bill_count": 0, "missing_bill_count": 0,
            "missing_bill_amount": 0, "missing_rejected_bill_count": 0,
            "missing_rejected_bill_amount": 0,
            "data_missing_bill_count": 0,
            "data_missing_bill_amount": 0,
        },
    }
    for summary in summaries:
        result["bill_count"] += int(summary.get("bill_count") or 0)
        for key in result["amounts"]:
            result["amounts"][key] += _money(
                (summary.get("amounts") or {}).get(key))
        for key, value in (summary.get("bill_status_counts") or {}).items():
            result["bill_status_counts"][str(key)] += int(value or 0)
        for section in ("rejected", "review", "settled"):
            for key, value in result[section].items():
                result[section][key] += _money(
                    (summary.get(section) or {}).get(key))
    result["amounts"] = {
        key: _money(value) for key, value in result["amounts"].items()
    }
    for section in ("rejected", "review"):
        result[section] = {
            key: _money(value) if key.endswith("amount") else int(value)
            for key, value in result[section].items()
        }
    result["bill_status_counts"] = dict(sorted(result["bill_status_counts"].items()))
    return result


def _merge_company_summaries(summaries):
    grouped = {}
    for summary in summaries:
        code = str(summary.get("company_code") or "未知")
        if code not in grouped:
            grouped[code] = {
                "company_code": code,
                "company_name": str(summary.get("company_name") or ""),
            }
        grouped[code].update(_merge_base_summaries([grouped[code], summary]))
    result = list(grouped.values())
    result.sort(key=lambda item: (-item["amounts"]["bill"], item["company_code"]))
    return result


def _merge_vendor_summaries(summaries):
    grouped = {}
    for summary in summaries:
        code = str(summary.get("vendor_code") or "未知")
        if code not in grouped:
            grouped[code] = {
                "vendor_code": code,
                "vendor_name": str(summary.get("vendor_name") or ""),
                "company_codes": [],
                "company_names": [],
            }
        item = grouped[code]
        companies = dict(zip(
            item["company_codes"], item["company_names"]))
        for company_code, company_name in zip(
                summary.get("company_codes") or [],
                summary.get("company_names") or []):
            companies[str(company_code)] = str(company_name or "")
        item["company_codes"] = sorted(companies)
        item["company_names"] = [companies[code] for code in item["company_codes"]]
        item.update(_merge_base_summaries([item, summary]))
    result = list(grouped.values())
    result.sort(key=lambda item: (-item["amounts"]["bill"], item["vendor_code"]))
    return result


def _company_status(result):
    return {
        "company_code": str(result.get("company_code") or ""),
        "company_name": str(result.get("company_name") or ""),
        "status": str(result.get("status") or ""),
        "error": str(result.get("error") or ""),
        "warnings": list(result.get("warnings") or []),
        "workdir": str(result.get("workdir") or ""),
        "insights_path": str((result.get("outputs") or {}).get("insights") or ""),
    }


def build_batch_insights(results, period_start, period_end):
    """合并各公司洞察摘要，生成不含报支明细的批量追问索引。"""
    payloads = []
    company_statuses = []
    unavailable = []
    for result in sorted(
            results, key=lambda item: str(item.get("company_code") or "")):
        company_statuses.append(_company_status(result))
        path = Path(str((result.get("outputs") or {}).get("insights") or ""))
        if not path:
            continue
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("insights root must be an object")
            scope = payload.get("scope") or {}
            payload_start = str(scope.get("period_start") or "")
            payload_end = str(scope.get("period_end") or "")
            if payload_start and payload_start != str(period_start):
                raise ValueError(
                    f"insight period mismatch: {payload_start} != {period_start}")
            if payload_end and payload_end != str(period_end):
                raise ValueError(
                    f"insight period mismatch: {payload_end} != {period_end}")
            payloads.append(payload)
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            unavailable.append({
                "company_code": str(result.get("company_code") or ""),
                "insights_path": str(path),
                "error": f"{type(exc).__name__}: {exc}",
            })

    companies = _merge_company_summaries([
        item for payload in payloads for item in payload.get("company_summary") or []
    ])
    vendors = _merge_vendor_summaries([
        item for payload in payloads for item in payload.get("vendor_summary") or []
    ])
    summary = _merge_base_summaries([
        payload.get("summary") or {} for payload in payloads
    ])
    summary["company_count"] = len(companies)
    summary["vendor_count"] = len(vendors)
    resubmission = {
        key: sum(int((payload.get("resubmission_after_reject") or {}).get(key) or 0)
                 for payload in payloads)
        for key in (
            "initially_rejected_bill_count",
            "resubmitted_passed_bill_count",
        )
    }
    statuses = [str(result.get("status") or "") for result in results]
    batch = {
        "company_count": len(results),
        "success_count": statuses.count("success"),
        "skipped_count": statuses.count("skipped"),
        "failed_count": statuses.count("failed"),
        "insight_loaded_count": len(payloads),
        "company_statuses": company_statuses,
        "unavailable_insights": unavailable,
    }
    name = (
        f"批量共{batch['company_count']}家公司，"
        f"成功{batch['success_count']}家、失败{batch['failed_count']}家"
    )
    if batch["skipped_count"]:
        name += f"、跳过{batch['skipped_count']}家"
    conclusion = (
        f"{period_range_label(str(period_start), str(period_end))}，{name}；"
        + _summary_text(summary)
    )
    return {
        "schema_version": SCHEMA_VERSION,
        "report_type": "banned_supplier_settlement_batch",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "scope": {
            "code": "",
            "name": "批量",
            "period_start": str(period_start),
            "period_end": str(period_end),
        },
        "batch": batch,
        "summary": summary,
        "conclusion": conclusion,
        "company_summary": companies,
        "vendor_summary": vendors,
        "cross_company_vendors": [
            item for item in vendors if len(item["company_codes"]) > 1
        ],
        "resubmission_after_reject": resubmission,
        "definitions": _definitions(),
    }


def write_insights(aggregated, output_path, scope_code="", scope_name=""):
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    payload = build_insights(aggregated, scope_code=scope_code, scope_name=scope_name)
    output_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return output_path


def write_batch_insights(results, output_path, period_start, period_end):
    output_path = Path(output_path)
    payload = build_batch_insights(results, period_start, period_end)
    output_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return output_path
