#!/usr/bin/env python3
"""Render a verified HR analysis result or Markdown into a self-contained HTML report."""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import math
import os
import re
import sys
from pathlib import Path
from typing import Any

MAX_INPUT_BYTES = 8 * 1024 * 1024
MAX_OUTPUT_BYTES = 16 * 1024 * 1024
SKILL_ROOT = Path(__file__).resolve().parent.parent
TEMPLATE_PATH = Path(__file__).with_name("hr_report_body_template.html")
STYLE_PATH = Path(__file__).with_name("hr_report_style.css")


class SafeError(Exception):
    """Error text is safe to expose without revealing credentials."""


def main() -> None:
    parser = argparse.ArgumentParser(description="Render HR analysis or Markdown as HTML.")
    parser.add_argument("action", choices=["render-report", "render-report-with-interpretation"])
    parser.add_argument("--input-file", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--interpretation-file")
    parser.add_argument("--validated-interpretation-sha256")
    args = parser.parse_args()
    if args.action == "render-report-with-interpretation" and not args.interpretation_file:
        raise SafeError("render-report-with-interpretation 必须提供 --interpretation-file")
    if args.action == "render-report-with-interpretation" and not args.validated_interpretation_sha256:
        raise SafeError("render-report-with-interpretation 必须提供 --validated-interpretation-sha256")
    if args.validated_interpretation_sha256 and not re.fullmatch(r"[0-9a-f]{64}", args.validated_interpretation_sha256):
        raise SafeError("validated interpretation sha256 格式无效")
    input_path = Path(args.input_file).expanduser().resolve()
    source_kind, source, title, subtitle, body = render_input(
        input_path,
        Path(args.interpretation_file) if args.interpretation_file else None,
        args.validated_interpretation_sha256,
    )
    output_path = output_path_for(args.output)
    write_html(output_path, title, subtitle, body)
    receipt_id = hashlib.sha256(output_path.read_bytes()).hexdigest()[:32]
    source_receipt_id = None
    source_data_mode = None
    if isinstance(source, dict):
        source_data_mode = source.get("dataMode")
        evidence = source.get("evidenceReceipt")
        if isinstance(evidence, dict) and isinstance(evidence.get("receiptId"), str):
            source_receipt_id = evidence["receiptId"]
        if source_data_mode is None and isinstance(evidence, dict):
            source_data_mode = evidence.get("dataMode")
        if source_data_mode is None and isinstance(source.get("derivedFrom"), dict):
            source_data_mode = source["derivedFrom"].get("dataMode")
    result = {
        "schema": "agentloop.hrReportHtmlDelivery/v1",
        "status": "success",
        "sourceKind": source_kind,
        "sourceSchema": source.get("schema") if isinstance(source, dict) else None,
        "sourceReceiptId": source_receipt_id,
        "dataMode": source_data_mode,
        "interpretationTopics": [item["topic"] for item in source.get("businessInterpretation", {}).get("sections", [])] if isinstance(source, dict) else [],
        "artifact": {
            "path": str(output_path),
            "sha256": hashlib.sha256(output_path.read_bytes()).hexdigest(),
            "bytes": output_path.stat().st_size,
            "mimeType": "text/html",
        },
        "evidenceReceipt": {
            "schema": "agentloop.toolEvidenceReceipt/v1",
            "sourceType": "rendered_artifact",
            "receiptId": receipt_id,
            "sourceRefs": ([{"receiptId": source_receipt_id, "kind": "hr_report_analysis"}] if source_receipt_id else []),
            "facts": [{
                "kind": "structured_extraction_artifact",
                "toolName": "render_hr_report.py",
                "textPreview": "A self-contained HTML HR report was rendered from the verified analysis result.",
                "fields": [
                    {"name": "sourceKind", "value": source_kind},
                    {"name": "mimeType", "value": "text/html"},
                    *([{"name": "dataMode", "value": source_data_mode}] if source_data_mode else []),
                ],
            }],
            "workflowProgress": {
                "schema": "agentloop.evidenceWorkflowProgress/v1",
                "completedRequirementIds": ["hr_report_html_render"],
                "required": [],
            },
            "caveats": [
                "HTML 展示输入分析结果和明确标注的解释，不新增或重算业务事实。",
            ],
            "evidenceKinds": {"satisfied": ["structured_extraction_artifact"], "caveated": ["explicit_caveats"], "failed": []},
        },
    }
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


def output_path_for(value: str) -> Path:
    workspace_raw = os.environ.get("AGENTLOOP_WORKSPACE_ROOT")
    raw = Path(value).expanduser()
    if workspace_raw:
        workspace = Path(workspace_raw).resolve()
        path = (workspace / raw if not raw.is_absolute() else raw).resolve()
        try:
            relative = path.relative_to(workspace)
        except ValueError:
            raise SafeError("HTML 输出路径必须位于当前工作区") from None
        if not relative.parts or any(part.startswith(".") for part in relative.parts):
            raise SafeError("HTML 输出路径不能使用隐藏目录")
    else:
        path = raw.resolve()
    if path.suffix.lower() not in {".html", ".htm"}:
        raise SafeError("HTML 输出路径必须使用 .html 或 .htm")
    if path.exists():
        raise SafeError("输出文件已存在，请使用新路径")
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def render_input(
    path: Path,
    interpretation_path: Path | None = None,
    validated_interpretation_sha256: str | None = None,
) -> tuple[str, dict[str, Any] | str, str, str, str]:
    try:
        if not path.is_file():
            raise SafeError("HR 分析输入文件不存在")
        if path.stat().st_size > MAX_INPUT_BYTES:
            raise SafeError(f"HR 分析输入文件超过 {MAX_INPUT_BYTES} 字节限制")
        text = path.read_text(encoding="utf-8")
    except SafeError:
        raise
    except (OSError, UnicodeError):
        raise SafeError("HR 分析输入文件不可读") from None
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        value = None
    value = unwrap_runtime_result_bundle(value)
    if isinstance(value, dict):
        if value.get("schema") == "agentloop.commandComputation/v1":
            facts = value.get("facts")
            analysis = facts.get("analysis") if isinstance(facts, dict) else None
            if not isinstance(analysis, dict) or analysis.get("schema") != "agentloop.hrReportAnalysis/v1":
                raise SafeError("command computation 输入缺少 hr-report 分析结果")
            attach_interpretation(analysis, interpretation_path, validated_interpretation_sha256)
            title, subtitle, body = render_analysis(analysis)
            return "command_computation", analysis, title, subtitle, body
        if value.get("schema") != "agentloop.hrReportAnalysis/v1":
            raise SafeError("JSON 输入必须是 hr-report analyze-report 结果")
        attach_interpretation(value, interpretation_path, validated_interpretation_sha256)
        title, subtitle, body = render_analysis(value)
        return "analysis_json", value, title, subtitle, body
    if path.suffix.lower() not in {".md", ".markdown", ".txt"}:
        raise SafeError("输入必须是 hr-report 分析 JSON 或 Markdown 文件")
    title, subtitle, body = render_markdown(text)
    return "markdown", text, title, subtitle, body


def unwrap_runtime_result_bundle(value: Any) -> Any:
    """Accept a materialized Runtime Result containing an analysis stdout."""
    if not isinstance(value, dict) or value.get("schema") != "agentloop.runtimeResultEvidenceBundle/v1":
        return value
    sources = value.get("sources")
    candidates: list[dict[str, Any]] = []
    if isinstance(sources, list):
        for source in sources:
            if not isinstance(source, dict):
                continue
            source_value = source.get("value")
            if isinstance(source_value, dict) and isinstance(source_value.get("stdout"), str):
                try:
                    source_value = json.loads(source_value["stdout"])
                except json.JSONDecodeError:
                    continue
            if isinstance(source_value, dict) and source_value.get("schema") in {"agentloop.commandComputation/v1", "agentloop.hrReportAnalysis/v1"}:
                candidates.append(source_value)
    if len(candidates) != 1:
        raise SafeError("HR materialized evidence bundle must contain exactly one analysis result")
    return candidates[0]


def render_analysis(value: dict[str, Any]) -> tuple[str, str, str]:
    series = section_items(value.get("metricSeries"))
    distributions = section_items(value.get("distributions"))
    ratios = section_items(value.get("subsetRatios"))
    rankings = section_items(value.get("rankings"))
    organizations = collect_organizations(series, distributions, ratios, rankings)
    months = collect_months(series, distributions, ratios, rankings)
    title = "人力资源分析报告"
    subtitle = "；".join(filter(None, ["组织：" + "、".join(organizations) if organizations else None, "期间：" + month_range(months) if months else None]))
    if not subtitle:
        subtitle = "基于已核验人力资源法人汇总报表分析结果"

    latest = latest_series(series)
    ratio_cards = "".join(
        f'<div class="stat-card"><div class="num">{format_percent(item.get("value"))}</div>'
        f'<div class="label">{html.escape(ratio_label(item.get("ratio")))} · {html.escape(organization_name(item))}</div></div>'
        for item in ratios
    )
    workforce = next((item for item in latest if item.get("metric") == "在岗员工人数"), None)
    summary_cards = []
    if workforce is not None:
        latest_obs = latest_observation(workforce)
        summary_cards.append(stat_card("在岗员工人数", format_amount(latest_obs.get("amount") if latest_obs else None)))
    summary_cards.append(stat_card("分析指标系列", str(len(series))))
    summary_cards.append(stat_card("完整结构维度", str(len(distributions))))
    summary_cards.append(stat_card("可计算比率", str(sum(1 for item in ratios if item.get("computable")))))
    if ratio_cards:
        summary_cards.append(ratio_cards)
    body = [section("核心概览", '<div class="stat-row">' + "".join(summary_cards) + "</div>")]
    body.append(section("指标与月度变化", render_series_table(series)))
    body.append(section("人员结构分布", render_distributions(distributions)))
    body.append(section("青年员工与党员比率", render_ratio_table(ratios)))
    body.append(section("组织排名", render_rankings(rankings)))
    body.append(section("数据来源与真实性", render_data_mode(value.get("derivedFrom"), value.get("dataMode"))))
    interpretation = value.get("businessInterpretation")
    if isinstance(interpretation, dict):
        body.append(section("业务背景解读", render_business_interpretation(interpretation)))
    quality = value.get("inputQuality")
    if isinstance(quality, dict):
        body.append(section("输入质量", render_quality(quality)))
    caveats = value.get("calculationCaveats")
    if isinstance(caveats, list):
        body.append(section("口径与限制", render_list([str(item) for item in caveats])))
    return title, subtitle, "".join(body)


def render_data_mode(derived_from: Any, explicit_mode: Any) -> str:
    mode = explicit_mode
    if mode is None and isinstance(derived_from, dict):
        mode = derived_from.get("dataMode")
    if mode == "mock":
        return '<div class="note">数据模式：模拟数据，仅供演示。</div>'
    if mode == "live":
        return '<div class="note">数据模式：live；数据来自受控 Eplat 人力资源月报查询。</div>'
    return '<div class="note">来源：受控 Eplat 人力资源月报查询；原回执未提供 live/mock 标记。</div>'


def section_items(value: Any) -> list[dict[str, Any]]:
    if isinstance(value, dict) and isinstance(value.get("items"), list):
        return [item for item in value["items"] if isinstance(item, dict)]
    return []


def collect_organizations(*groups: list[dict[str, Any]]) -> list[str]:
    found: dict[str, None] = {}
    for group in groups:
        for item in group:
            identity = item.get("organization")
            if isinstance(identity, dict) and isinstance(identity.get("name"), str):
                found[identity["name"]] = None
            for entry in item.get("entries", []) if isinstance(item.get("entries"), list) else []:
                if isinstance(entry, dict) and isinstance(entry.get("organizationName"), str):
                    found[entry["organizationName"]] = None
    return sorted(found)


def collect_months(*groups: list[dict[str, Any]]) -> list[str]:
    found: set[str] = set()
    for group in groups:
        for item in group:
            month = item.get("month")
            if isinstance(month, str):
                found.add(month)
            coverage = item.get("coverage")
            if isinstance(coverage, dict):
                for key in ("start", "end"):
                    if isinstance(coverage.get(key), str):
                        found.add(coverage[key])
            for observation in item.get("observations", []) if isinstance(item.get("observations"), list) else []:
                if isinstance(observation, dict) and isinstance(observation.get("month"), str):
                    found.add(observation["month"])
    return sorted(found)


def month_range(months: list[str]) -> str:
    if not months:
        return "未识别"
    if len(months) == 1:
        return month_label(months[0])
    return f"{month_label(months[0])}至{month_label(months[-1])}"


def month_label(value: str) -> str:
    return f"{value[:4]}年{value[4:]}月" if len(value) == 6 and value.isdigit() else value


def latest_series(series: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [item for item in series if latest_observation(item) is not None]


def latest_observation(item: dict[str, Any]) -> dict[str, Any] | None:
    observations = item.get("observations")
    if not isinstance(observations, list) or not observations:
        return None
    values = [x for x in observations if isinstance(x, dict) and isinstance(x.get("month"), str)]
    return sorted(values, key=lambda x: x["month"])[-1] if values else None


def organization_name(item: dict[str, Any]) -> str:
    identity = item.get("organization")
    return str(identity.get("name", "")) if isinstance(identity, dict) else ""


def render_series_table(items: list[dict[str, Any]]) -> str:
    if not items:
        return note("没有可展示的指标系列。")
    rows = []
    for item in items:
        latest = latest_observation(item)
        change = item.get("change") if isinstance(item.get("change"), dict) else {}
        rows.append("<tr>" + "".join([
            f"<td>{html.escape(organization_name(item))}</td>",
            f"<td>{html.escape(str(item.get('metric', '')))}</td>",
            f"<td>{html.escape(month_label(latest.get('month', '')) if latest else '未识别')}</td>",
            f"<td>{format_amount(latest.get('amount') if latest else None)}</td>",
            f"<td>{format_change(change)}</td>",
        ]) + "</tr>")
    return table(["组织", "指标", "最新月份", "最新人数", "首末变化"], rows)


def render_distributions(items: list[dict[str, Any]]) -> str:
    if not items:
        return note("没有取得完整的性别、学历、技能等级、职称或岗位类型子项，因此未计算结构占比。")
    cards = []
    for item in items:
        rows = []
        for sub in item.get("items", []) if isinstance(item.get("items"), list) else []:
            if not isinstance(sub, dict):
                continue
            rows.append("<tr>" + f"<td>{html.escape(str(sub.get('metric', '')))}</td>" + f"<td>{format_amount(sub.get('amount'))}</td>" + f"<td>{format_percent(sub.get('share'))}</td></tr>")
        cards.append(f'<article class="card"><h3>{html.escape(dimension_label(item.get("dimension")))} <span class="badge">{html.escape(month_label(str(item.get("month", ""))))}</span></h3><p class="meta">{html.escape(organization_name(item))} · 维度合计 {format_amount(item.get("total"))}</p>{table(["类别", "人数", "占比"], rows)}</article>')
    return '<div class="cards">' + "".join(cards) + "</div>"


def render_ratio_table(items: list[dict[str, Any]]) -> str:
    if not items:
        return note("缺少同组织、同月份的在岗员工人数或子集指标，未计算比率。")
    rows = []
    for item in items:
        rows.append("<tr>" + "".join([
            f"<td>{html.escape(ratio_label(item.get('ratio')))}</td>",
            f"<td>{html.escape(organization_name(item))}</td>",
            f"<td>{html.escape(month_label(str(item.get('month', ''))))}</td>",
            f"<td>{format_amount(item.get('numerator'))}</td>",
            f"<td>{format_amount(item.get('denominator'))}</td>",
            f"<td>{format_percent(item.get('value')) if item.get('computable') else '未计算'}</td>",
        ]) + "</tr>")
    return table(["比率", "组织", "月份", "分子", "在岗人数", "结果"], rows)


def render_rankings(items: list[dict[str, Any]]) -> str:
    if not items:
        return note("未取得同一月份、同一指标下的两个以上组织，未形成排名。")
    blocks = []
    for item in items:
        rows = []
        for entry in item.get("entries", []) if isinstance(item.get("entries"), list) else []:
            if not isinstance(entry, dict):
                continue
            rows.append("<tr>" + f"<td>{format_amount(entry.get('rank'))}</td><td>{html.escape(str(entry.get('organizationName', '')))}</td><td>{format_amount(entry.get('amount'))}</td></tr>")
        blocks.append(f'<article class="card"><h3>{html.escape(str(item.get("metric", "")))} · {html.escape(scope_label(item.get("scope")))} <span class="badge">{html.escape(month_label(str(item.get("month", ""))))}</span></h3>{table(["排名", "组织", "人数"], rows)}</article>')
    return '<div class="cards">' + "".join(blocks) + "</div>"


def render_quality(value: dict[str, Any]) -> str:
    fields = [("原始行数", value.get("rawRowCount")), ("有效行数", value.get("validRowCount")), ("无效行数", value.get("invalidRowCount")), ("重复粒度附加行数", value.get("duplicateGrainRowCount")), ("聚合粒度数", value.get("aggregatedGrainCount"))]
    return '<div class="stat-row">' + "".join(stat_card(label, format_amount(amount)) for label, amount in fields) + "</div>"


def attach_interpretation(analysis: dict[str, Any], path: Path | None, validated_sha256: str | None) -> None:
    context = analysis.get("businessContext", "")
    if path is None:
        if context:
            raise SafeError("分析要求业务背景解读：请撰写解读 JSON 并通过 --interpretation-file 传入，不能仅交付统计表")
        # Legacy/unbound prose must not silently become a verified interpretation.
        if analysis.get("businessInterpretation"):
            raise SafeError("业务解读必须由 --interpretation-file 绑定当前分析回执")
        return
    try:
        if path.stat().st_size > MAX_INPUT_BYTES:
            raise SafeError("业务解读文件过大")
        raw = path.read_bytes()
        text = raw.decode("utf-8")
    except SafeError:
        raise
    except (OSError, UnicodeError):
        raise SafeError("业务解读文件不可读") from None
    if validated_sha256 is None:
        raise SafeError("业务解读缺少结构化校验 SHA-256")
    if hashlib.sha256(raw).hexdigest() != validated_sha256:
        raise SafeError("业务解读文件已在结构化校验后发生变化，请重新校验")
    try:
        value = json.loads(text)
    except json.JSONDecodeError as error:
        raise SafeError(f"业务解读 JSON 语法错误：第 {error.lineno} 行第 {error.colno} 列") from None
    if not isinstance(value, dict) or value.get("schema") != "agentloop.hrReportInterpretation/v1":
        raise SafeError("业务解读 schema 必须为 agentloop.hrReportInterpretation/v1")
    receipt_id = (analysis.get("evidenceReceipt") or {}).get("receiptId")
    if not receipt_id or value.get("analysisReceiptId") != receipt_id:
        raise SafeError("业务解读未绑定当前分析回执")
    if not context or value.get("businessContext") != context:
        raise SafeError("业务解读的 businessContext 必须保留分析输入中的用户背景原文")
    sections = value.get("sections")
    if not isinstance(sections, list) or not 1 <= len(sections) <= 24:
        raise SafeError("业务解读必须包含非空 sections")
    catalog = {fact["id"]: fact for fact in analysis.get("factCatalog", [])}
    seen: set[str] = set()
    for item in sections:
        if not isinstance(item, dict):
            raise SafeError("业务解读章节必须是对象")
        for key in ("topic", "interpretation", "recommendation", "limitation"):
            if not isinstance(item.get(key), str) or not item[key].strip() or len(item[key]) > 8000:
                raise SafeError(f"业务解读章节缺少有效 {key}")
        if item["topic"] in seen:
            raise SafeError("业务解读主题重复")
        seen.add(item["topic"])
        refs = item.get("factIds")
        if not isinstance(refs, list) or not refs or any(not isinstance(ref, str) or ref not in catalog for ref in refs):
            raise SafeError("业务解读引用了不存在的统计事实 factIds")
        item["verifiedFacts"] = [catalog[ref] for ref in refs]
    analysis["businessInterpretation"] = value


def render_business_interpretation(value: dict[str, Any]) -> str:
    blocks = [note("业务背景由用户提供；以下为模型基于统计结果的分析判断与管理建议，区别于源表直接事实。")]
    blocks.append('<p class="meta">用户提供的业务背景：' + html.escape(value["businessContext"]) + '</p>')
    for item in value["sections"]:
        rows = []
        for fact in item["verifiedFacts"]:
            label = ratio_label(fact["label"]) if fact["kind"] == "ratio" else fact["label"]
            number = format_amount(fact["amount"]) + "人"
            if fact["kind"] != "amount":
                denominator_label = "在岗人数" if fact["kind"] == "ratio" else "维度合计"
                number += " / " + denominator_label + " " + format_amount(fact["denominator"]) + "人 = " + format_percent(fact["value"])
            rows.append("<tr><td>" + html.escape(fact["id"]) + "</td><td>" + html.escape(fact["organization"]["name"]) + "</td><td>" + html.escape(month_label(fact["month"])) + "</td><td>" + html.escape(label) + "</td><td>" + number + "</td></tr>")
        blocks.append('<article class="card"><h3>' + html.escape(item["topic"]) + '</h3>' + table(["事实引用", "组织口径", "月份", "指标", "数值及分母"], rows)
                      + '<p><strong>业务含义（待核验推断）：</strong>' + html.escape(item["interpretation"]) + '</p>'
                      + '<p><strong>管理建议：</strong>' + html.escape(item["recommendation"]) + '</p>'
                      + '<p class="meta"><strong>判断边界：</strong>' + html.escape(item["limitation"]) + '</p></article>')
    return "".join(blocks)


def stat_card(label: str, value: str) -> str:
    return f'<div class="stat-card"><div class="num">{html.escape(value)}</div><div class="label">{html.escape(label)}</div></div>'


def format_change(change: dict[str, Any]) -> str:
    if not change.get("computable"):
        return "未计算"
    direction = {"up": "上升", "down": "下降", "flat": "持平"}.get(change.get("direction"), "变化")
    return f"{direction} {format_amount(change.get('absolute'))}（{format_percent(change.get('rate'))}）"


def format_amount(value: Any) -> str:
    if value is None:
        return "未披露"
    try:
        number = float(value)
    except (TypeError, ValueError):
        return html.escape(str(value))
    if not math.isfinite(number):
        return "未披露"
    if number.is_integer():
        return f"{int(number):,}"
    return f"{number:,.2f}".rstrip("0").rstrip(".")


def format_percent(value: Any) -> str:
    if value is None:
        return "未计算"
    try:
        number = float(value)
    except (TypeError, ValueError):
        return "未计算"
    if not math.isfinite(number):
        return "未计算"
    return f"{number * 100:.2f}%"


def dimension_label(value: Any) -> str:
    return {"gender": "性别", "education": "学历", "skill_level": "技能等级", "professional_title": "职称", "job_type": "岗位类型"}.get(str(value), str(value or "未命名维度"))


def ratio_label(value: Any) -> str:
    return {"youth_share": "青年员工率", "party_member_share": "党员率"}.get(str(value), str(value or "未命名比率"))


def scope_label(value: Any) -> str:
    return {"full_company": "全公司", "headquarters": "总部", "other": "其他口径"}.get(str(value), str(value or "未标注口径"))


def section(title: str, body: str) -> str:
    return f'<section class="section"><h2>{html.escape(title)}</h2>{body}</section>'


def table(headers: list[str], rows: list[str]) -> str:
    head = "".join(f"<th>{html.escape(item)}</th>" for item in headers)
    return '<div class="table-wrap"><table><thead><tr>' + head + '</tr></thead><tbody>' + ("".join(rows) or '<tr><td colspan="%d">暂无数据</td></tr>' % len(headers)) + '</tbody></table></div>'


def render_list(items: list[str]) -> str:
    return "<ul>" + "".join(f"<li>{html.escape(item)}</li>" for item in items) + "</ul>"


def note(value: str) -> str:
    return f'<div class="note">{html.escape(value)}</div>'


def render_markdown(text: str) -> tuple[str, str]:
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    title = "人力资源分析报告"
    output: list[str] = ['<div class="markdown-body">']
    paragraph: list[str] = []
    list_type: str | None = None
    in_code = False
    code_lines: list[str] = []

    def flush_paragraph() -> None:
        if paragraph:
            output.append("<p>" + inline_markdown(" ".join(paragraph)) + "</p>")
            paragraph.clear()

    def close_list() -> None:
        nonlocal list_type
        if list_type:
            output.append(f"</{list_type}>")
            list_type = None

    index = 0
    while index < len(lines):
        line = lines[index]
        if line.strip().startswith("```"):
            flush_paragraph(); close_list()
            if in_code:
                output.append("<pre><code>" + html.escape("\n".join(code_lines)) + "</code></pre>")
                code_lines.clear()
            in_code = not in_code
            index += 1
            continue
        if in_code:
            code_lines.append(line); index += 1; continue
        if not line.strip():
            flush_paragraph(); close_list(); index += 1; continue
        heading = re.match(r"^(#{1,3})\s+(.+?)\s*$", line)
        if heading:
            flush_paragraph(); close_list()
            level = len(heading.group(1)); heading_text = heading.group(2)
            if level == 1 and title == "人力资源分析报告": title = re.sub(r"[*_`]+", "", heading_text)
            output.append(f"<h{level}>{inline_markdown(heading_text)}</h{level}>")
            index += 1; continue
        if re.match(r"^\s*[-*]\s+", line):
            flush_paragraph()
            if list_type != "ul": close_list(); output.append("<ul>"); list_type = "ul"
            output.append("<li>" + inline_markdown(re.sub(r"^\s*[-*]\s+", "", line)) + "</li>")
            index += 1; continue
        ordered = re.match(r"^\s*\d+[.)]\s+", line)
        if ordered:
            flush_paragraph()
            if list_type != "ol": close_list(); output.append("<ol>"); list_type = "ol"
            output.append("<li>" + inline_markdown(re.sub(r"^\s*\d+[.)]\s+", "", line)) + "</li>")
            index += 1; continue
        if "|" in line and index + 1 < len(lines) and re.match(r"^\s*\|?\s*:?-{3,}", lines[index + 1]):
            flush_paragraph(); close_list()
            headers = [cell.strip() for cell in line.strip().strip("|").split("|")]
            index += 2
            rows = []
            while index < len(lines) and "|" in lines[index] and lines[index].strip():
                cells = [cell.strip() for cell in lines[index].strip().strip("|").split("|")]
                rows.append("<tr>" + "".join(f"<td>{inline_markdown(cell)}</td>" for cell in cells) + "</tr>")
                index += 1
            output.append(table(headers, rows)); continue
        paragraph.append(line.strip()); index += 1
    if in_code: output.append("<pre><code>" + html.escape("\n".join(code_lines)) + "</code></pre>")
    flush_paragraph(); close_list(); output.append("</div>")
    return title, "Markdown 分析内容 · 仅作已提供结果的 HTML 展示", "".join(output)


def inline_markdown(value: str) -> str:
    escaped = html.escape(value, quote=True)
    escaped = re.sub(r"`([^`]+)`", r"<code>\1</code>", escaped)
    escaped = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", escaped)
    escaped = re.sub(r"__([^_]+)__", r"<strong>\1</strong>", escaped)
    return escaped


def write_html(path: Path, title: str, subtitle: str, body: str) -> None:
    try:
        template = TEMPLATE_PATH.read_text(encoding="utf-8")
        style = STYLE_PATH.read_text(encoding="utf-8")
    except OSError:
        raise SafeError("HR HTML 模板或样式不可用") from None
    html_text = template.replace("{{REPORT_TITLE}}", html.escape(title)).replace("{{REPORT_SUBTITLE}}", html.escape(subtitle)).replace("{{STYLE}}", style).replace("{{BODY}}", body)
    encoded = html_text.encode("utf-8")
    if len(encoded) > MAX_OUTPUT_BYTES:
        raise SafeError(f"HTML 输出超过 {MAX_OUTPUT_BYTES} 字节限制")
    try:
        path.write_bytes(encoded)
    except OSError:
        raise SafeError("HTML 输出文件无法写入") from None


if __name__ == "__main__":
    try:
        main()
    except SafeError as error:
        print(json.dumps({"schema": "agentloop.hrReportHtmlDeliveryError/v1", "status": "failed", "error": str(error)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
