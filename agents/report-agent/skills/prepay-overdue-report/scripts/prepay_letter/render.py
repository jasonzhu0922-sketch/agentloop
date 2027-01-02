"""预付账款超期提示正文确定性渲染。"""
from __future__ import annotations

import re

from .aggregate_prepay import RANKING_TOP_RATIO


_PLACEHOLDER_RE = re.compile(r"\{\{[^}]*\}\}|\{[A-Za-z_][A-Za-z0-9_]*\}")


def chinese_numeral(value: int) -> str:
    """把正整数转换为中文数字，用于正文序号。"""
    value = int(value)
    if value <= 0:
        raise ValueError(f"序号必须是正整数: {value}")
    digits = "零一二三四五六七八九"
    units = ["", "十", "百", "千"]
    result = ""
    for position, digit in enumerate(str(value)[::-1]):
        if digit != "0":
            result = digits[int(digit)] + units[position] + result
        elif not result.startswith(digits[0]):
            result = digits[0] + result
    result = result.rstrip("零") or digits[0]
    if result.startswith("一十"):
        result = result[1:]
    return result


def _money(value) -> str:
    return f"{float(value):.2f}"


def _amount(value, unit="元") -> str:
    """金额展示：>=10000 转“X.XX万{单位}”，<10000 原值“X.XX{单位}”，均带币种单位。"""
    num = float(value)
    if abs(num) >= 10000:
        return f"{num / 10000:.2f}万{unit}"
    return f"{num:.2f}{unit}"


def _currency_unit(currency_code, currency_name) -> str:
    """币种显示单位：人民币用“元”，其他币种用币种名。"""
    code = (currency_code or "").strip().upper()
    if code == "CNY":
        return "元"
    return (currency_name or "").strip() or code or "元"


def _supplier_amounts(supplier: dict):
    """供应商原币金额（新版 acct_amt/ori_amt；旧版回退 rmb_amt_wan/ori_amt_wan 万元）。"""
    ori_amt = float(supplier.get("ori_amt", supplier.get("ori_amt_wan", 0) * 10000))
    acct_amt = float(supplier.get("acct_amt", supplier.get("rmb_amt_wan", 0) * 10000))
    unit = _currency_unit(
        supplier.get("currency_code", "CNY"), supplier.get("currency_name", "人民币"))
    return ori_amt, acct_amt, unit


def _expire_text(supplier: dict) -> str:
    """合同有效期表述（按 expire_status 区分）：

    - none ：全部行“无相关合同备案信息” → “无相关合同备案信息”
    - mixed：部分行有截止日、部分“无相关合同备案信息” → “部分合同有效期至{最新截止日}，部分无相关合同备案信息”
    - normal：其余情况保持“合同有效期最晚至{最新截止日}”
    """
    status = supplier.get("expire_status", "normal")
    latest = supplier["latest_expire"]
    if status == "none":
        return "无相关合同备案信息"
    if status == "mixed":
        return f"部分合同有效期至{latest}，部分无相关合同备案信息"
    return f"合同有效期最晚至{latest}"


def _total_amount_text(aggregated: dict) -> str:
    """全局未核销金额：新版按币种分别汇总，旧版回退 total_rmb_amt_wan。"""
    totals = aggregated.get("currency_totals")
    if not totals:
        totals = [{
            "currency_code": aggregated.get("currency_code", "CNY"),
            "currency_name": aggregated.get("currency_name", "人民币"),
            "total_acct_amt": float(aggregated.get("total_rmb_amt_wan", 0)) * 10000,
        }]
    return "、".join(
        _amount(t.get("total_acct_amt", 0),
                _currency_unit(t.get("currency_code"), t.get("currency_name")))
        for t in totals
    )


def _percent(value) -> str:
    return f"{float(value) * 100:.2f}%"


def _ratio_text(supplier: dict) -> str:
    try:
        minimum = float(supplier["yu_radio_min"])
        maximum = float(supplier["yu_radio_max"])
    except (KeyError, TypeError, ValueError):
        return "未提供比例"
    if minimum != minimum or maximum != maximum:
        return "未提供比例"
    if minimum == maximum:
        return f"{_percent(minimum)}比例"
    return f"{_percent(minimum)}至{_percent(maximum)}不同比例"


def _supplier_line(index: int, supplier: dict) -> str:
    month = supplier.get("_report_month")
    ratio = _ratio_text(supplier)
    period = (
        supplier["fash_start"]
        if supplier["fash_start"] == supplier["fash_end"]
        else f"{supplier['fash_start']}至{supplier['fash_end']}"
    )
    ori_amt, acct_amt, unit = _supplier_amounts(supplier)
    return (
        f"{chinese_numeral(index)}、{supplier['name']}："
        f"{period}间按{ratio}预付{supplier['contract_count']}份合同"
        f"金额{_amount(ori_amt, unit)}，"
        f"{_expire_text(supplier)}，"
        f"截止{month}月末尚余{_amount(acct_amt, unit)}未核销。"
    )


def _fmt_rmb(value) -> str:
    """人民币金额显示：千分位 + 元。"""
    return f"{float(value):,.2f}元"


def _rank_table(title: str, note: str, headers: list[str], rows: list[list[str]]) -> str:
    """渲染一张 markdown 排名表。"""
    if not rows:
        return f"## {title}\n\n（无数据）\n"
    lines = [f"## {title}", ""]
    if note:
        lines.append(f"> {note}")
        lines.append("")
    lines.append("| " + " | ".join(headers) + " |")
    lines.append("|" + "---|" * len(headers))
    lines.extend("| " + " | ".join(row) + " |" for row in rows)
    return "\n".join(lines)


def render_rankings_md(rankings: dict) -> str:
    """渲染批量账套排名 markdown（4 张表，仅前 20%）。

    对比各输入账套的汇总情况（金额/笔数/时间/综合）。不进 DOCX：
    由调用技能的 LLM 在批量回答正文中完整呈现该文件内容，并围绕排名给出简要总结。
    排名口径见 aggregate_prepay.build_rankings。
    """
    r = rankings or {}
    header_note = (
        f"口径：金额排名按账套未核销金额人民币折算；时间排名按“查询月份最后一天-合同截止日”"
        f"天数差取每个账套最长超期记录；综合排名按逐笔金额与超期天数加权求和。"
        f"共 {r.get('total_entities', 0)} 个账套，仅列示前 {r.get('top_n', 0)} 名"
        f"（前 {RANKING_TOP_RATIO * 100:g}%）。"
    )
    sections = [
        "# 账套排名（批量，前 20%）",
        "",
        f"> {header_note}",
        "",
    ]

    sections.append(_rank_table(
        "一、金额排名（按人民币折算未核销金额）", "",
        ["名次", "账套", "未核销金额（人民币）"],
        [
            [str(item["rank"]), item["name"], _fmt_rmb(item["rmb_amt"])]
            for item in r.get("by_amount", [])
        ],
    ))
    sections.append("")

    sections.append(_rank_table(
        "二、笔数排名", "",
        ["名次", "账套", "笔数"],
        [
            [str(item["rank"]), item["name"], str(item["record_count"])]
            for item in r.get("by_count", [])
        ],
    ))
    sections.append("")

    sections.append(_rank_table(
        "三、时间排名（最长超期，查询月份最后一天-截止日天数）", "无合同截止日的账套不进入本表",
        ["名次", "账套", "最长超期天数", "最长超期到期日"],
        [
            [str(item["rank"]), item["name"], str(item["overdue_days"]),
             item.get("expire_date", "")]
            for item in r.get("by_time", [])
        ],
    ))
    sections.append("")

    sections.append(_rank_table(
        "四、综合排名", "无合同截止日的记录超期天数按 0 计",
        ["名次", "账套", "未核销金额（人民币）", "最长超期天数"],
        [
            [str(item["rank"]), item["name"], _fmt_rmb(item["rmb_amt"]),
             str(item["overdue_days"]) if item["overdue_days"] is not None else "0"]
            for item in r.get("overall", [])
        ],
    ))
    return "\n".join(sections).rstrip() + "\n"


def render_report(aggregated: dict, period: str, company_name: str = "") -> str:
    """从聚合结果直接渲染正文，不调用模型。"""
    company_name = company_name or aggregated["company_name"]
    suppliers = aggregated["suppliers"]
    lines = [
        "# 关于预付账款超期提示",
        "",
        f"{company_name}：",
        "",
        "根据集团穿透式管理要求，结合预付账款相关管理规定，共享中心梳理统计了贵公司近期预付账款长账龄情况如下：",
        (
            f"截止{aggregated['period_end_label']}，贵公司"
            f"{aggregated['total_supplier_count']}家集团外供应商"
            f"{aggregated['total_record_count']}笔预付账款超合同有效期未核销，"
            f"金额{_total_amount_text(aggregated)}，主要包括："
        ),
        "",
    ]
    lines.extend(_supplier_line(index, supplier)
                 for index, supplier in enumerate(
                     [{**supplier, "_report_month": int(str(period)[4:])}
                      for supplier in suppliers], 1))
    lines.append("")
    if aggregated["has_ar"]:
        lines.append(
            f"{chinese_numeral(len(suppliers) + 1)}、上述供应商与贵公司有应收往来。"
        )
        lines.append("")
        lines.append("建议贵司尽快核销或清理预付超期挂账，并提请关注与应收关联事项。")
    else:
        lines.append("建议贵司尽快核销或清理预付超期挂账。")
    lines.extend(["", "特此联络。"])
    return "\n".join(lines) + "\n"


def validate_prepared_report(report: str, aggregated: dict, period: str,
                             company_name: str = "") -> None:
    """校验确定性正文中的业务事实，失败即阻止导出 DOCX。"""
    company_name = company_name or aggregated["company_name"]
    suppliers = aggregated["suppliers"]
    errors = []
    leftovers = _PLACEHOLDER_RE.findall(report)
    if leftovers:
        errors.append(f"残留占位符: {', '.join(sorted(set(leftovers)))}")
    if not report.strip():
        errors.append("正文为空")
    if f"{company_name}：" not in report:
        errors.append(f"公司名缺失或不正确: {company_name}")
    if aggregated["period_end"] != str(period) or aggregated["period_end_label"] not in report:
        errors.append(f"期间缺失或不正确: {period}")

    facts = {
        "supplier_count": f"{aggregated['total_supplier_count']}家集团外供应商",
        "record_count": f"{aggregated['total_record_count']}笔预付账款",
        "amount": f"金额{_total_amount_text(aggregated)}",
    }
    for name, expected in facts.items():
        if expected not in report:
            errors.append(f"{name}缺失或不正确，应为 {expected}")

    supplier_lines = [line for line in report.splitlines() if re.match(r"^[一二三四五六七八九十百千零]+、", line)]
    if len(supplier_lines) != len(suppliers) + int(aggregated["has_ar"]):
        errors.append(
            f"序号段数量不正确: 实际 {len(supplier_lines)}，"
            f"应为 {len(suppliers) + int(aggregated['has_ar'])}"
        )
    for index, supplier in enumerate(suppliers, 1):
        prefix = f"{chinese_numeral(index)}、{supplier['name']}："
        if not any(line.startswith(prefix) for line in supplier_lines):
            errors.append(f"第 {index} 家供应商缺失、顺序或名称不正确: {supplier['name']}")
        ori_amt, acct_amt, unit = _supplier_amounts(supplier)
        facts = (
            f"预付{supplier['contract_count']}份合同",
            f"金额{_amount(ori_amt, unit)}",
            f"尚余{_amount(acct_amt, unit)}未核销",
        )
        line = next((line for line in supplier_lines if line.startswith(prefix)), "")
        for fact in facts:
            if fact not in line:
                errors.append(f"{supplier['name']} 关键事实缺失: {fact}")

    if errors:
        raise ValueError("预付账款正文校验失败:\n- " + "\n- ".join(errors))
