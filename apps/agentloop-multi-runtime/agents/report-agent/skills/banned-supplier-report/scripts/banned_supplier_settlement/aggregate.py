"""禁入供应商结算提示数据聚合。

data1：报支拦截明细，一行一张报支单。
data2：报支流程动作明细，一行一个流程动作；同一 BILL_NO 会多行。
data4：智能审单附件上传记录；同一 BILL_NO 能查到记录即视为已提供结算复核表。
data5：智能审单标记；同一 BILL_NO 的 value=1 表示已经过智能审单。
"""
from __future__ import annotations

import json
from pathlib import Path

import pandas as pd

from scripts.reporting.periods import period_range_label
from scripts.reporting.csv_io import read_csv_compat


def _clean_str(value):
    return str(value).strip() if pd.notna(value) else ""


def _num(series):
    numeric = pd.to_numeric(series.replace("", pd.NA), errors="raise")
    return numeric.fillna(0).astype(float)


def _wan(value):
    return round(float(value) / 10000, 2)


def _fmt_wan(value):
    return f"{float(value):.2f}"


def _validate_period(period):
    period = str(period)
    if len(period) != 6 or not period.isdigit() or not 1 <= int(period[4:6]) <= 12:
        raise ValueError(f"期间必须为 YYYYMM，实际为 {period!r}")
    return period


def _month_label(period):
    period = _validate_period(period)
    return f"{period[:4]}年{int(period[4:6]):d}月"


def _is_rejected(row):
    """按 data1 当前报支状态判断是否驳回：BILL_STATUS=21，或状态说明含“驳回”。"""
    raw_status = _clean_str(row.get("BILL_STATUS", ""))
    status = raw_status[:-2] if raw_status.endswith(".0") else raw_status
    status_cn = _clean_str(row.get("BILL_STATUS_CN", ""))
    return status == "21" or "驳回" in status_cn


def _is_posted(row):
    """按报支状态说明判断是否计入“实际入账金额”。"""
    status_cn = _clean_str(row.get("BILL_STATUS_CN", ""))
    return any(
        status in status_cn
        for status in ("复核通过", "部分付款", "全部付款")
    )


def _is_contains_no_sub(bills):
    company_codes = {_clean_str(value) for value in bills["COMPANY_CODE"] if _clean_str(value)}
    if len(company_codes) != 1:
        return False
    company_prefix = next(iter(company_codes))[:4]
    second_codes = {
        _clean_str(value) for value in bills["SECOND_INNER_CODE_GL"] if _clean_str(value)
    }
    return bool(second_codes) and all(code[:4] == company_prefix for code in second_codes)


def _provided_review_bill_nos(data4_path):
    """读取 data4，返回可确认已上传结算复核表的报支单号。"""
    data4_path = Path(data4_path)
    try:
        attachments = read_csv_compat(data4_path, dtype=str).fillna("")
    except pd.errors.EmptyDataError:
        return set()
    if attachments.empty:
        return set()
    lowered_columns = {str(column).lower(): column for column in attachments.columns}
    review_column = next(
        (lowered_columns[candidate] for candidate in ("billno", "bill_no")
         if candidate in lowered_columns),
        None,
    )
    if review_column is None:
        raise ValueError(f"data4 缺少报支单号字段 billNo/BILL_NO: {data4_path}")
    return {
        _clean_str(value) for value in attachments[review_column] if _clean_str(value)
    }


def _audited_bill_nos(data5_path):
    """读取 data5，返回 value=1 的已智能审单报支单号。"""
    data5_path = Path(data5_path)
    try:
        audit_flags = read_csv_compat(data5_path, dtype=str).fillna("")
    except pd.errors.EmptyDataError:
        return set()
    if audit_flags.empty:
        return set()
    lowered_columns = {str(column).lower(): column for column in audit_flags.columns}
    bill_column = next(
        (lowered_columns[candidate] for candidate in ("billno", "bill_no")
         if candidate in lowered_columns),
        None,
    )
    value_column = next(
        (lowered_columns[candidate] for candidate in ("value", "audit_flag")
         if candidate in lowered_columns),
        None,
    )
    if bill_column is None or value_column is None:
        raise ValueError(f"data5 缺少 billNo 或 value 字段: {data5_path}")
    audited = set()
    for bill_no, raw_value in zip(audit_flags[bill_column], audit_flags[value_column]):
        bill_no = _clean_str(bill_no)
        try:
            value = float(_clean_str(raw_value) or 0)
        except ValueError:
            value = 0
        if bill_no and value == 1:
            audited.add(bill_no)
    return audited


def _invoice_key(value):
    return _clean_str(value).upper()


def aggregate_files(data1_path, data2_path, period_start, period_end, output_path=None,
                    *, data4_path=None, data5_path=None):
    """聚合 data1/data2/data4/data5，返回可直接用于模板填充的 JSON dict。"""
    data1_path, data2_path = Path(data1_path), Path(data2_path)
    if not data1_path.exists():
        raise FileNotFoundError(f"报支拦截明细不存在: {data1_path}")
    if not data2_path.exists():
        raise FileNotFoundError(f"报支流程明细不存在: {data2_path}")
    data4_path = Path(data4_path) if data4_path else Path(data1_path).with_name("data4.csv")
    if not data4_path.exists():
        raise FileNotFoundError(f"智能审单附件上传记录不存在: {data4_path}")
    data5_path = Path(data5_path) if data5_path else Path(data1_path).with_name("data5.csv")
    if not data5_path.exists():
        raise FileNotFoundError(f"智能审单标记不存在: {data5_path}")
    provided_review_bill_nos = _provided_review_bill_nos(data4_path)
    audited_bill_nos = _audited_bill_nos(data5_path)
    missing_review_bill_nos = audited_bill_nos - provided_review_bill_nos

    bills = read_csv_compat(data1_path, dtype=str).fillna("")
    actions = read_csv_compat(data2_path, dtype=str).fillna("")
    required1 = {
        "COMPANY_INNER_CODE_CNSHORT", "SECOND_INNER_CODE_GL", "COMPANY_CODE", "COMPANY_CODE_CN",
        "VENDOR_CODE", "VENDOR_NAME", "BILL_NO", "INTERCEPT_TIME",
        "INTERCEPT_AMT", "PAY_AMT", "PAYED_RMB_AMT", "BILL_ALL_AMT",
        "BILL_STATUS", "BILL_STATUS_CN", "APPR_OPINION",
    }
    required2 = {"BILL_NO", "INVOICE_NO", "ACTION_TYPE_DESC", "CREATE_TIME", "MIS_DESC"}
    missing1 = sorted(required1 - set(bills.columns))
    missing2 = sorted(required2 - set(actions.columns))
    if missing1:
        raise ValueError(f"data1 缺少字段: {', '.join(missing1)}")
    if missing2:
        raise ValueError(f"data2 缺少字段: {', '.join(missing2)}")

    # 报支单级去重兜底：data1 应一张单一行；重复会导致笔数和金额虚增。
    before_count = len(bills)
    # data1 口径为一单一行；按 BILL_NO 去重，避免同一单因重复采集导致金额虚增。
    bills = bills.drop_duplicates(subset=["BILL_NO"])
    if len(bills) != before_count:
        print(f"[禁入供应商] data1 去重: {before_count} -> {len(bills)}")

    unknown_bills = set(bills["BILL_NO"]) - set(actions["BILL_NO"])
    if unknown_bills:
        raise ValueError(f"data2 缺少报支单流程动作: {', '.join(sorted(unknown_bills))}")

    # ---- 报支状态 / 结算复核表口径 ----
    # 当前状态：看 data1 的 BILL_STATUS / BILL_STATUS_CN。
    # 复核表完整性只判断“已智能审单但 data4 查不到附件”；未智能审单单独作为数据缺失。
    # 历史缺表驳回、后续补交和重新提交仍通过 data2 动作时间线判断。
    bills["_REJECTED"] = bills.apply(_is_rejected, axis=1)

    actions["_CREATE_TIME"] = actions["CREATE_TIME"].astype(str)
    actions["_REJECT"] = actions["ACTION_TYPE_DESC"].str.contains("驳回", na=False)
    actions["_MISSING_REJECT"] = (
        actions["_REJECT"] & actions["BILL_NO"].isin(missing_review_bill_nos)
    )
    missing_reject_actions = actions[actions["_MISSING_REJECT"]]

    # 同一发票驳回次数按（供应商代码, 发票号）统计：重新提交会生成新的 BILL_NO，
    # 仅按 BILL_NO 统计会漏掉“同一发票跨报支单多次驳回”。
    reject_counts = (
        missing_reject_actions.groupby(["VENDOR_CODE", "INVOICE_NO"]).size().to_dict()
    )
    bill_reject_counts = missing_reject_actions.groupby("BILL_NO").size().to_dict()
    last_reject_time = missing_reject_actions.groupby("BILL_NO")["_CREATE_TIME"].max().to_dict()
    reject_invoices = (
        missing_reject_actions.groupby("BILL_NO")["INVOICE_NO"]
        .apply(lambda x: sorted(set(str(v) for v in x if str(v).strip())))
        .to_dict()
    )

    actions["_PASS"] = actions["ACTION_TYPE_DESC"].str.contains("复核通过", na=False)
    # 规则 1.3 的“同一发票被驳回多次”按同一供应商全部驳回动作计数；
    # 其中某次驳回原因可能不是缺表，但仍反映同一发票反复被驳回的事实。
    all_reject_counts = (
        actions[actions["_REJECT"]].groupby(["VENDOR_CODE", "INVOICE_NO"]).size().to_dict()
    )
    last_reject_by_vendor_invoice = (
        missing_reject_actions.groupby(["VENDOR_CODE", "INVOICE_NO"])["_CREATE_TIME"].max().to_dict()
    )
    # “曾驳回后重新提交通过”只按 data2 完整流程时间线判断；
    # data4 只是复核表当前提供情况，不作为驳回血缘的判定条件。
    last_any_reject_by_vendor_invoice = (
        actions[actions["_REJECT"]]
        .groupby(["VENDOR_CODE", "INVOICE_NO"])["_CREATE_TIME"].max().to_dict()
    )
    passed_after_reject_invoices = set()
    for _, row in actions[actions["_PASS"]].iterrows():
        invoice_key = (_clean_str(row["VENDOR_CODE"]), _clean_str(row["INVOICE_NO"]))
        last_reject = last_any_reject_by_vendor_invoice.get(invoice_key)
        if last_reject and row["_CREATE_TIME"] > last_reject:
            passed_after_reject_invoices.add(invoice_key)
    passed_after_reject_actions = actions[
        actions["_PASS"] & actions.apply(
            lambda row: (_clean_str(row["VENDOR_CODE"]), _clean_str(row["INVOICE_NO"]))
            in passed_after_reject_invoices, axis=1)
    ]
    resubmitted_bill_nos = set(passed_after_reject_actions["BILL_NO"])
    rejected_in_passed_lineage_bill_nos = set(
        actions[actions["_REJECT"] & actions.apply(
            lambda row: (_clean_str(row["VENDOR_CODE"]), _clean_str(row["INVOICE_NO"]))
            in passed_after_reject_invoices, axis=1
        )]["BILL_NO"]
    )
    initially_rejected_bill_nos_by_vendor: dict[str, set[str]] = {}
    for _, row in actions[actions["_REJECT"]].iterrows():
        vendor_key = _clean_str(row["VENDOR_CODE"])
        invoice_key = (vendor_key, _clean_str(row["INVOICE_NO"]))
        if invoice_key not in passed_after_reject_invoices:
            continue
        initially_rejected_bill_nos_by_vendor.setdefault(
            vendor_key, set()).add(_clean_str(row["BILL_NO"]))
    all_reject_counts_by_bill = (
        actions[actions["_REJECT"]].groupby("BILL_NO").size().to_dict()
    )
    invoices_by_bill = (
        actions.groupby("BILL_NO")["INVOICE_NO"]
        .apply(lambda x: set(str(value).strip() for value in x if str(value).strip()))
        .to_dict()
    )

    def bill_flags(row):
        bill_no = row["BILL_NO"]
        count = int(bill_reject_counts.get(bill_no, 0))
        lineage_count = int(all_reject_counts_by_bill.get(bill_no, 0))
        last_time = last_reject_time.get(bill_no, "")
        later = actions[
            (actions["BILL_NO"] == bill_no)
            & (actions["_CREATE_TIME"] > last_time)
        ] if last_time else actions.iloc[0:0]
        vendor_code = _clean_str(row["VENDOR_CODE"])
        passed_after_reject = any(
            (vendor_code, invoice_no) in passed_after_reject_invoices
            for invoice_no in reject_invoices.get(bill_no, [])
        ) if count else False
        passed_after_lineage_reject = any(
            (vendor_code, invoice_no) in passed_after_reject_invoices
            for invoice_no in invoices_by_bill.get(bill_no, [])
        )
        has_followup = bool(count and (passed_after_reject or not later.empty))
        return pd.Series({
            "_MISSING_REJECT_COUNT": count,
            "_AUDITED": bill_no in audited_bill_nos,
            "_REVIEW_PROVIDED": bill_no in provided_review_bill_nos,
            "_MISSING_REVIEW": bill_no in missing_review_bill_nos,
            "_DATA_MISSING": bill_no not in audited_bill_nos,
            "_PASSED_AFTER_MISSING": passed_after_reject,
            "_FINALLY_PASSED": passed_after_lineage_reject,
            "_HAS_FOLLOWUP_AFTER_REJECT": has_followup,
            "_IS_RESUBMITTED": bool(
                bill_no in resubmitted_bill_nos and not row["_REJECTED"]),
            "_REJECTED_IN_PASSED_LINEAGE": bool(
                bill_no in rejected_in_passed_lineage_bill_nos),
        })

    flags = bills.apply(bill_flags, axis=1)
    bills = pd.concat([bills, flags], axis=1)
    bills["_CURRENT_REJECTED"] = bills["_REJECTED"]
    bills["_UNRESOLVED_MISSING"] = (
        bills["_MISSING_REVIEW"] & ~bills["_PASSED_AFTER_MISSING"]
    )
    bills["_COMPLETE"] = bills["_AUDITED"] & bills["_REVIEW_PROVIDED"]
    bills["_POSTED"] = bills.apply(_is_posted, axis=1)
    bills["_INTERCEPT_AMT"] = _num(bills["INTERCEPT_AMT"])
    bills["_BILL_ALL_AMT"] = _num(bills["BILL_ALL_AMT"])
    bills["_PAY_AMT"] = _num(bills["PAY_AMT"])
    bills["_PAYED_AMT"] = _num(bills["PAYED_RMB_AMT"])
    # 开头统计按 data1 当前状态划分：非驳回为“附件完整/已通过”，驳回为“驳回报支”。
    complete = bills[bills["_COMPLETE"]]
    rejected = bills[bills["_REJECTED"] & bills["_MISSING_REVIEW"]]
    current_rejected = bills[bills["_REJECTED"]]
    # 历史缺表驳回仅用于正文事项分组和文案，不作为开头通过/驳回报支笔数口径。
    historical_missing_rejected = bills[bills["_MISSING_REJECT_COUNT"] > 0]
    missing_review = bills[bills["_MISSING_REVIEW"]]
    data_missing = bills[bills["_DATA_MISSING"]]
    no_review_rejected = rejected
    finally_passed = bills[bills["_FINALLY_PASSED"]]
    unresolved_missing = bills[bills["_UNRESOLVED_MISSING"]]
    incomplete_not_rejected = bills[
        bills["_MISSING_REVIEW"] & (bills["_MISSING_REJECT_COUNT"] == 0)
    ]
    start_period = _validate_period(period_start)
    end_period = _validate_period(period_end)
    if start_period > end_period:
        raise ValueError(f"period_start 不能晚于 period_end: {start_period} > {end_period}")

    def repeat_invoice_notes(unresolved):
        """规则 1.3：统计仍未通过的重复驳回发票数量。"""
        unresolved_vendor_codes = {
            _clean_str(row["VENDOR_CODE"]) for _, row in unresolved.iterrows()
        }
        repeated_invoice_keys = {
            (code, _invoice_key(invoice))
            for (code, invoice), count in all_reject_counts.items()
            if code in unresolved_vendor_codes
            and count > 1
            and (code, _invoice_key(invoice)) not in passed_after_reject_invoices
            and _invoice_key(invoice)
        }
        notes = []
        if repeated_invoice_keys:
            notes.append(f"其中{len(repeated_invoice_keys)}张发票被多次驳回")
        return notes

    def review_status_text(group):
        """按 rules.txt 生成 {结算复核表情况}（结尾不带句号，由模板/渲染补）。"""
        missing_rejected = group[group["_MISSING_REJECT_COUNT"] > 0]
        unresolved = group[group["_UNRESOLVED_MISSING"]]
        passed = group[group["_FINALLY_PASSED"]]
        missing_without_reject = group[
            group["_MISSING_REVIEW"] & (group["_MISSING_REJECT_COUNT"] == 0)
        ]
        data_missing = group[group["_DATA_MISSING"]]

        sentences = []
        if not data_missing.empty:
            if len(data_missing) == len(group):
                sentences.append("未能核实结算复核表提供情况")
            else:
                sentences.append(
                    f"其中{len(data_missing)}笔报支未能核实结算复核表提供情况")
        if not missing_rejected.empty:
            # 规则 1：只提及这些因缺表被驳回的报支及其后续流程。
            if not unresolved.empty:
                all_current_rejected = bool(group["_REJECTED"].all())
                if all_current_rejected and len(group) > 1:
                    # 规则 1.1：归并组内当前报支均处于驳回状态；金额按组内当前驳回报支汇总。
                    amount = _wan(group.loc[group["_REJECTED"], "_BILL_ALL_AMT"].sum())
                    sentences.append(
                        f"因未提供结算复核表相关报支均已驳回，"
                        f"涉及金额{_fmt_wan(amount)}万元"
                    )
                else:
                    # 规则 1.2：第一次驳回后尚未补全通过。
                    amount = _wan(unresolved["_BILL_ALL_AMT"].sum())
                    if all_current_rejected and len(group) == 1:
                        sentences.append(
                            f"因未提供结算复核表报支已驳回，"
                            f"涉及金额{_fmt_wan(amount)}万元"
                        )
                    else:
                        sentences.append(
                            f"其中{len(unresolved)}笔报支因未提供结算复核表报支已驳回，"
                            f"涉及金额{_fmt_wan(amount)}万元"
                        )
                # 规则 1.3：同一发票被驳回多次仍未通过，紧随涉及金额之后。
                sentences.extend(repeat_invoice_notes(unresolved))
        if not missing_without_reject.empty:
            sentences.append(
                f"其中{len(missing_without_reject)}笔报支未提供结算复核表"
            )
        if (missing_rejected.empty and missing_without_reject.empty
                and data_missing.empty):
            # 规则 2：全部都有复核表、不存在被驳回的报支。
            if len(group) == 1:
                sentences.append("该笔报支附件完整附有结算复核表")
            else:
                sentences.append("所有报支附件完整均附有结算复核表")
        if not passed.empty:
            group_invoice_keys = {
                (_clean_str(row["VENDOR_CODE"]), _invoice_key(invoice_no))
                for _, row in group.iterrows()
                for invoice_no in invoices_by_bill.get(_clean_str(row["BILL_NO"]), set())
                if _invoice_key(invoice_no)
            }
            passed_after_reject_invoice_keys = (
                group_invoice_keys & passed_after_reject_invoices
            )
            if passed_after_reject_invoice_keys:
                invoice_scope = (
                    "全部"
                if len(passed_after_reject_invoice_keys) == len(group_invoice_keys)
                    else "部分"
                )
                sentences.append(
                    f"{invoice_scope}发票初次提交结算时被驳回，"
                    "后经报支人重新提交复核通过并入账"
                )
        return "。".join(sentences)


    def item_summary(row):
        status = "驳回" if row["_REJECTED"] else "已结算"
        if row["_DATA_MISSING"]:
            review_status = "数据缺失"
        elif row["_MISSING_REVIEW"]:
            review_status = "未提供结算复核表"
        else:
            review_status = "结算复核表完整"
        return {
            "company_code": _clean_str(row["COMPANY_CODE"]),
            "company_name": _clean_str(row["COMPANY_CODE_CN"]),
            "vendor_code": _clean_str(row["VENDOR_CODE"]),
            "vendor_name": _clean_str(row["VENDOR_NAME"]),
            "bill_no": _clean_str(row["BILL_NO"]),
            "intercept_time": _clean_str(row["INTERCEPT_TIME"]),
            "intercept_amt": float(row["_INTERCEPT_AMT"]),
            "bill_all_amt": float(row["_BILL_ALL_AMT"]),
            "pay_amt": float(row["_PAY_AMT"]),
            "payed_amt": float(row["_PAYED_AMT"]),
            "bill_status_code": _clean_str(row["BILL_STATUS"]),
            "bill_status": _clean_str(row["BILL_STATUS_CN"]),
            "settlement_status": status,
            "review_status": review_status,
            "missing_review": bool(row["_MISSING_REVIEW"]),
            "data_missing": bool(row["_DATA_MISSING"]),
            "missing_review_reject_count": int(row["_MISSING_REJECT_COUNT"]),
            "reject_invoice_nos": reject_invoices.get(row["BILL_NO"], []),
            "previously_rejected": bool(row["_REJECTED_IN_PASSED_LINEAGE"]),
            "resubmitted_passed_after_reject": bool(row["_IS_RESUBMITTED"]),
            "has_followup_after_reject": bool(row["_HAS_FOLLOWUP_AFTER_REJECT"]),
            "finally_passed_after_reject": bool(row["_FINALLY_PASSED"]),
        }

    def subordinate_summary(group):
        complete_group = group[group["_COMPLETE"]]
        missing_group = group[group["_MISSING_REVIEW"]]
        data_missing_group = group[group["_DATA_MISSING"]]
        rejected_group = group[group["_REJECTED"] & group["_MISSING_REVIEW"]]
        historical_rejected_group = group[group["_MISSING_REJECT_COUNT"] > 0]
        unresolved_group = group[group["_UNRESOLVED_MISSING"]]
        finally_passed_group = group[group["_FINALLY_PASSED"]]
        complete_count = len(complete_group)
        complete_amt = _wan(
            group.loc[group["_POSTED"], "_PAYED_AMT"].sum())
        rejected_amt = _wan(rejected_group["_BILL_ALL_AMT"].sum())

        return {
            "company_code": _clean_str(group.iloc[0]["COMPANY_CODE"]),
            "company_name": _clean_str(group.iloc[0]["COMPANY_CODE_CN"]),
            "vendor_count": int(group[["VENDOR_CODE", "VENDOR_NAME"]].drop_duplicates().shape[0]),
            "bill_count": int(len(group)),
            "complete_bill_count": int(complete_count),
            "complete_amount_wan": complete_amt,
            "missing_review_bill_count": int(len(missing_group)),
            "data_missing_bill_count": int(len(data_missing_group)),
            "no_review_rejected_bill_count": int(len(rejected_group)),
            "unresolved_missing_bill_count": int(len(unresolved_group)),
            "finally_passed_after_reject_bill_count": int(len(finally_passed_group)),
            "rejected_bill_count": int(len(rejected_group)),
            "rejected_amount_wan": rejected_amt,
            "historical_missing_reject_bill_count": int(len(historical_rejected_group)),
            "historical_missing_reject_amount_wan": _wan(
                historical_rejected_group["_BILL_ALL_AMT"].sum()),
            "intercept_amount_wan": _wan(group["_INTERCEPT_AMT"].sum()),
            "status_text": review_status_text(group),
        }

    # 有驳回事项的单位优先提示，其余按 data1 首次出现顺序保留。
    subordinates = [subordinate_summary(g) for _, g in bills.groupby("COMPANY_CODE", sort=False)]
    subordinates.sort(key=lambda x: (-x["rejected_bill_count"], x["company_code"]))
    contains_no_sub = _is_contains_no_sub(bills)

    vendors = []
    vendor_frames_by_key = {}
    for (vendor_code, vendor_name), group in bills.groupby(
            ["VENDOR_CODE", "VENDOR_NAME"], sort=False):
        complete_group = group[group["_COMPLETE"]]
        missing_group = group[group["_MISSING_REVIEW"]]
        data_missing_group = group[group["_DATA_MISSING"]]
        historical_rejected_group = group[group["_MISSING_REJECT_COUNT"] > 0]
        rejected_group = group[group["_REJECTED"] & group["_MISSING_REVIEW"]]
        if historical_rejected_group.empty:
            # 无缺表驳回报支的供应商不参与归并，保持逐家展示。
            key = ("no_reject", _clean_str(vendor_code), _clean_str(vendor_name))
        elif group["_FINALLY_PASSED"].any():
            # 已有同发票重新提交并通过的供应商归为一组。
            key = ("missing_reject_passed",)
        else:
            # 仍未解决的供应商归为一组；同一发票多次驳回作为补充说明，不拆分组。
            key = ("missing_reject_unresolved",)
        vendor_frames_by_key.setdefault(key, []).append(group)
        vendors.append({
            "vendor_code": _clean_str(vendor_code),
            "vendor_name": _clean_str(vendor_name),
            "company_names": sorted(group["COMPANY_CODE_CN"].unique().tolist()),
            "bill_count": int(len(group)),
            "complete_bill_count": int(len(complete_group)),
            "complete_amount_wan": _wan(
                group.loc[group["_POSTED"], "_PAYED_AMT"].sum()),
            "rejected_bill_count": int(len(rejected_group)),
            "rejected_amount_wan": _wan(rejected_group["_BILL_ALL_AMT"].sum()),
            "historical_missing_reject_bill_count": int(len(historical_rejected_group)),
            "historical_missing_reject_amount_wan": _wan(
                historical_rejected_group["_BILL_ALL_AMT"].sum()),
            "missing_review_bill_count": int(len(missing_group)),
            "data_missing_bill_count": int(len(data_missing_group)),
            "no_review_rejected_bill_count": int(len(rejected_group)),
            "unresolved_missing_bill_count": int(len(group[group["_UNRESOLVED_MISSING"]])),
            "finally_passed_after_reject_bill_count": int(len(group[group["_FINALLY_PASSED"]])),
            "resubmitted_bill_count": int(group["_IS_RESUBMITTED"].sum()),
            "status_text": review_status_text(group),
        })

    # contains_no_sub 渲染用：先按“已补全通过 / 仍未解决”归并供应商；
    # 归并组代表供应商按当前驳回报支金额降序选取。
    vendor_groups = []
    for frames in vendor_frames_by_key.values():
        group = pd.concat(frames, ignore_index=True)
        vendor_rank = (
            group[group["_REJECTED"]]
            .groupby(["VENDOR_CODE", "VENDOR_NAME"])["_BILL_ALL_AMT"].sum()
            .sort_values(ascending=False)
        )
        if vendor_rank.empty:
            vendor_rank = (
                group.groupby(["VENDOR_CODE", "VENDOR_NAME"])["_BILL_ALL_AMT"].sum()
                .sort_values(ascending=False)
            )
        names = [_clean_str(name) for (_code, name) in vendor_rank.index]
        complete_group = group[group["_COMPLETE"]]
        historical_rejected_group = group[group["_MISSING_REJECT_COUNT"] > 0]
        rejected_group = group[group["_REJECTED"] & group["_MISSING_REVIEW"]]
        current_rejected_group = group[group["_REJECTED"]]
        vendor_groups.append({
            "vendor_names": names,
            "vendor_count": len(names),
            "bill_count": int(len(group)),
            "complete_bill_count": int(len(complete_group)),
            "complete_amount_wan": _wan(
                group.loc[group["_POSTED"], "_PAYED_AMT"].sum()),
            "rejected_bill_count": int(len(rejected_group)),
            "rejected_amount_wan": _wan(rejected_group["_BILL_ALL_AMT"].sum()),
            "historical_missing_reject_bill_count": int(len(historical_rejected_group)),
            "historical_missing_reject_amount_wan": _wan(
                historical_rejected_group["_BILL_ALL_AMT"].sum()),
            "current_rejected_bill_count": int(len(current_rejected_group)),
            "current_rejected_amount_wan": _wan(current_rejected_group["_BILL_ALL_AMT"].sum()),
            "unresolved_missing_bill_count": int(group["_UNRESOLVED_MISSING"].sum()),
            "finally_passed_after_reject_bill_count": int(group["_FINALLY_PASSED"].sum()),
            "resubmitted_bill_count": int(group["_IS_RESUBMITTED"].sum()),
            "status_text": review_status_text(group),
        })
    # 归并组按报支总金额降序展示，已补全通过且金额较大的事项自然前置。
    vendor_groups.sort(key=lambda item: (-item["bill_count"], -item["current_rejected_amount_wan"]))

    result = {
        "report_type": "banned_supplier_settlement",
        "group_name": _clean_str(bills.iloc[0]["COMPANY_INNER_CODE_CNSHORT"]),
        "period": end_period,
        "period_start": start_period,
        "period_end": end_period,
        "period_start_label": _month_label(start_period),
        "period_end_label": _month_label(end_period),
        "period_label": period_range_label(start_period, end_period),
        "vendor_count": int(bills[["VENDOR_CODE", "VENDOR_NAME"]].drop_duplicates().shape[0]),
        "bill_count": int(len(bills)),
        "complete_bill_count": int(len(complete)),
        "settled_amount_wan": _wan(
            bills.loc[bills["_POSTED"], "_PAYED_AMT"].sum()),
        "review_complete_bill_count": int(len(complete)),
        "missing_review_bill_count": int(len(missing_review)),
        "data_missing_bill_count": int(data_missing.shape[0]),
        "no_review_rejected_bill_count": int(len(no_review_rejected)),
        "historical_missing_reject_bill_count": int(len(historical_missing_rejected)),
        "historical_missing_reject_amount_wan": _wan(
            historical_missing_rejected["_BILL_ALL_AMT"].sum()),
        "finally_passed_after_reject_bill_count": int(len(finally_passed)),
        "initially_rejected_then_passed_bill_count": sum(
            len(bill_nos) for bill_nos in initially_rejected_bill_nos_by_vendor.values()
        ),
        "resubmitted_passed_after_reject_bill_count": int(
            bills["_IS_RESUBMITTED"].sum()),
        "unresolved_missing_bill_count": int(len(unresolved_missing)),
        "incomplete_not_rejected_bill_count": int(len(incomplete_not_rejected)),
        "current_rejected_bill_count": int(bills["_CURRENT_REJECTED"].sum()),
        "rejected_bill_count": int(len(rejected)),
        "rejected_amount_wan": _wan(rejected["_BILL_ALL_AMT"].sum()),
        "intercept_amount_wan": _wan(bills["_INTERCEPT_AMT"].sum()),
        "subordinate_count": len(subordinates),
        "subordinates": subordinates,
        "contains_no_sub": contains_no_sub,
        "contains_sub": not contains_no_sub,
        "suppliers": vendors,
        "vendor_groups": vendor_groups,
        "bill_details": [item_summary(row) for _, row in bills.iterrows()],
        "classification_rule": {
            "rejected": "开头统计中的未提供复核表驳回报支需同时满足 data1 当前驳回状态且 data4 查不到 BILL_NO",
            "missing_review": "S_BZ_OC_995 data5 标记 value=1 且 S_BZ_OC_996 data4 查不到记录",
            "data_missing": "S_BZ_OC_995 data5 中 value 不为 1 或缺少标记行",
            "finally_passed": "同一供应商同一发票存在驳回→后续复核通过时间线；初次驳回单与重新提交单可为不同 BILL_NO",
            "resubmitted_passed": "本期报支单关联发票曾驳回，且驳回后存在复核通过动作；当前不处于驳回状态",
            "complete": "S_BZ_OC_996 data4 中能查到 BILL_NO 记录；复核表完整仅用于笔数口径",
            "settled_amount": "实际入账金额统计复核通过、部分付款、全部付款状态的 PAYED_RMB_AMT，不要求复核表完整",
            "contains_no_sub": "RPT01 data1 中 COMPANY_CODE 唯一，且其前4位与 SECOND_INNER_CODE_GL 前4位一致；否则按 contains_sub 渲染",
        },
    }

    if output_path:
        output_path = Path(output_path)
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(
            json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return result
