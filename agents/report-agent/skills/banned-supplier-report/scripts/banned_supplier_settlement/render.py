"""禁入供应商结算提示 Markdown 渲染。

当前模板结构稳定、指标已全部由代码聚合，因此先使用确定性渲染，不调用 LLM。
"""
from __future__ import annotations

import re

from .aggregate import _fmt_wan
from .template import load_template

# 正文固定段落：不放入模板，避免模板膨胀或后续接入 LLM 时额外消耗 token。
# 支持占位符 {公司名简称}，渲染时使用 data1 的 COMPANY_INNER_CODE_CNSHORT。
# 插入位置：称呼后的正文第一段（统计段）之前。
FIXED_PARAGRAPH = (
    "根据集团发布的宝武委【2023】184号文件"
    "《关于进一步规范领导人员和管理者及其亲属、其他特定关系人经商办企业行为"
    "及禁入管理的规定》中相关规定（附件1），结合集团要求，"
    "共享中心梳理统计了贵公司近期禁入供应商结算情况如下："
)
ALL_REVIEW_CLOSING = "提请贵公司关注后续禁入供应商结算事项的风险。"
NEED_MATERIAL_CLOSING = (
    "请相关单位配合尽快提供相关材料，并提请关注后续禁入供应商结算事项的风险。"
)

_PLACEHOLDER_RE = re.compile(r"\{\{[^}]*\}\}|\{[A-Za-z_][A-Za-z0-9_]*\}")


def _replace(text, mapping):
    for source, target in mapping.items():
        text = text.replace(source, str(target))
    return text


def _section(template, name):
    start, end = f"{{{{#{name}}}}}", f"{{{{/{name}}}}}"
    pattern = re.compile(re.escape(start) + r"(.*?)" + re.escape(end), re.S)
    match = pattern.search(template)
    if not match:
        raise ValueError(f"模板缺少条件块: {name}")
    return match, match.group(1)


def render_report(aggregated, template_path=None, report_date=None):
    """按聚合 JSON 与模板生成 Markdown。"""
    template = load_template(template_path)
    sub_match, sub_block = _section(template, "contains_sub")
    no_sub_match, no_sub_block = _section(template, "contains_no_sub")

    if not aggregated["contains_no_sub"]:
        lines = []
        for index, item in enumerate(aggregated["subordinates"], 1):
            numeral = "一二三四五六七八九十"[index - 1] if index <= 10 else index
            line = _replace(sub_block, {
                "{序号}": numeral,
                "{下属单位}": item["company_name"],
                "x": item["vendor_count"],
                "y": item["bill_count"],
                "{结算复核表情况}": item["status_text"],
                "w": _fmt_wan(item["intercept_amount_wan"]),
            })
            lines.append(line.strip())
        rendered_block = "\n".join(lines)
    else:
        # contains_no_sub：供应商逐家展示，不合并为“xx公司等n家公司”。
        items = aggregated["suppliers"]
        lines = []
        for index, item in enumerate(items, 1):
            numeral = "一二三四五六七八九十"[index - 1] if index <= 10 else index
            vendor_label = item["vendor_name"]
            status = item["status_text"]
            if not status.endswith(("。", "；")):
                status += "。"
            block = no_sub_block
            rejected_bill_count = item.get("current_rejected_bill_count", 0)
            if rejected_bill_count == item["bill_count"]:
                # 均被驳回时展示当前驳回金额，而非“实际入账金额0.00万元”。
                block = block.replace("、实际入账金额y万元", "、驳回金额y万元")
                amount = _fmt_wan(item["current_rejected_amount_wan"])
            else:
                amount = _fmt_wan(item["complete_amount_wan"])
            line = _replace(block, {
                "{序号}": numeral,
                "{供应商}": vendor_label,
                "x": item["bill_count"],
                "y": amount,
                "{结算复核表情况}": status,
            })
            lines.append(line.strip())
        rendered_block = "\n".join(lines)

    # 两个条件块在模板中占同一段位置，统一替换为命中的渲染结果。
    min_start = min(sub_match.start(), no_sub_match.start())
    max_end = max(sub_match.end(), no_sub_match.end())
    template = template[:min_start] + rendered_block + template[max_end:]

    greeting_name = (
        aggregated["subordinates"][0]["company_name"]
        if aggregated["contains_no_sub"]
        else aggregated["group_name"]
    )
    mapping = {
        "{公司名简称}": greeting_name,
        "{涉及主体}": "贵公司" if aggregated["contains_no_sub"] else "贵公司（含下属单位）",
        "{期间标签}": aggregated["period_label"],
        "A": aggregated["vendor_count"],
        "B": aggregated["bill_count"],
        "C": aggregated["complete_bill_count"],
        "D": _fmt_wan(aggregated["settled_amount_wan"]),
        "E": aggregated["rejected_bill_count"],
        "F": _fmt_wan(aggregated["rejected_amount_wan"]),
    }
    report = _replace(template, mapping)
    # 历史缺料但对应发票已重新提交通过的，不再要求单位补材料。
    if not aggregated.get("unresolved_missing_bill_count", 0):
        if NEED_MATERIAL_CLOSING not in report:
            raise ValueError("模板缺少待替换的结尾提示句")
        report = report.replace(NEED_MATERIAL_CLOSING, ALL_REVIEW_CLOSING)
    # 固定段落作为称呼后的正文第一段，独立成段；DOCX 由该 Markdown 逐行导出，无需重复处理。
    lines = report.splitlines()
    inserted = False
    greeting_seen = False
    for index, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or stripped.startswith("# "):
            continue
        # 先跳过报告称呼（如“欧冶工业品：”），其后的第一个非空段才是统计描述段。
        if not greeting_seen:
            greeting_seen = True
            continue
        fixed_paragraph = FIXED_PARAGRAPH
        lines[index:index] = [fixed_paragraph, ""]
        inserted = True
        break
    if not inserted:
        raise ValueError("未能定位正文第一段，无法插入固定段落")
    report = "\n".join(lines).rstrip() + "\n"

    # 落款统一由 DOCX 导出层生成（页底格式 + 5 行空行），Markdown 不再重复输出。
    leftovers = sorted(set(_PLACEHOLDER_RE.findall(report)))
    if leftovers:
        raise ValueError(f"禁入供应商报告残留模板占位符: {', '.join(leftovers)}")
    return report
