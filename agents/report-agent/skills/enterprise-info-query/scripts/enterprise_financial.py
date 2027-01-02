from __future__ import annotations

import html
import json
import os
import re
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable

from enterprise_runtime import get_current_datetime, resolve_output_path

SCRIPT_DIR = Path(__file__).resolve().parent
SKILL_PACKAGE_DIR = Path(os.environ.get("SKILL_PACKAGE_DIR") or SCRIPT_DIR.parent).resolve()
REPORT_BODY_FILE = "enterprise_report_body_template.html"
REPORT_STYLE_FILE = "enterprise_report_style.css"
ANNUAL_FIELD_MAP_FILE = "annual_reportListByName_field_map.json"
BALANCE_FIELD_MAP_FILE = "financial_zCFZBList_field_map.json"
ZYCW_FIELD_MAP_FILE = "zYCWZBList_field_map.json"

REPORT_BODY_PATH_CANDIDATES = (
    SCRIPT_DIR / REPORT_BODY_FILE,
    SKILL_PACKAGE_DIR / "scripts" / REPORT_BODY_FILE,
    SKILL_PACKAGE_DIR / "references" / REPORT_BODY_FILE,
)
REPORT_STYLE_PATH_CANDIDATES = (
    SCRIPT_DIR / REPORT_STYLE_FILE,
    SKILL_PACKAGE_DIR / "scripts" / REPORT_STYLE_FILE,
    SKILL_PACKAGE_DIR / "references" / REPORT_STYLE_FILE,
)
ANNUAL_FIELD_MAP_PATH_CANDIDATES = (
    SCRIPT_DIR / ANNUAL_FIELD_MAP_FILE,
    SKILL_PACKAGE_DIR / "scripts" / ANNUAL_FIELD_MAP_FILE,
    SKILL_PACKAGE_DIR / "references" / ANNUAL_FIELD_MAP_FILE,
)
BALANCE_FIELD_MAP_PATH_CANDIDATES = (
    SCRIPT_DIR / BALANCE_FIELD_MAP_FILE,
    SKILL_PACKAGE_DIR / "scripts" / BALANCE_FIELD_MAP_FILE,
    SKILL_PACKAGE_DIR / "references" / BALANCE_FIELD_MAP_FILE,
)
ZYCW_FIELD_MAP_PATH_CANDIDATES = (
    SCRIPT_DIR / ZYCW_FIELD_MAP_FILE,
    SKILL_PACKAGE_DIR / "scripts" / ZYCW_FIELD_MAP_FILE,
    SKILL_PACKAGE_DIR / "references" / ZYCW_FIELD_MAP_FILE,
)

ANNUAL_BASE_FIELDS = [
    ("报告年度", "report_year"),
    ("报告名称", "report_name"),
    ("发布日期", "report_date"),
    ("企业名称", "name"),
    ("统一社会信用代码", "credit_no"),
    ("注册号", "reg_no"),
    ("经营状态", "status"),
    ("注册地址", "address"),
    ("联系电话", "telephone"),
    ("电子邮箱", "email"),
]
ANNUAL_FINANCE_FIELDS = [
    ("营业总收入", "sale_income"),
    ("服务营业收入", "serv_fare_income"),
    ("利润总额", "profit_total"),
    ("净利润", "profit_reta"),
    ("纳税总额", "tax_total"),
    ("所有者权益合计", "total_equity"),
    ("负债总额", "debit_amount"),
    ("资产总额", "net_amount"),
    ("从业人数", "collegues_num"),
    ("女性从业人数", "female_collegues_num"),
    ("参保人数", "prac_person_num"),
]
ANNUAL_TIMELINE_FIELDS = [
    ("年度", "report_year"),
    ("发布日期", "report_date"),
    ("状态", "status"),
    ("营业总收入", "sale_income"),
    ("利润总额", "profit_total"),
    ("纳税总额", "tax_total"),
    ("从业人数", "collegues_num"),
]
PARTNER_FIELDS = [
    ("序号", "__index"),
    ("股东名称", "stock_name"),
    ("股东类型", "stock_type"),
    ("持股比例", "stock_percent"),
    ("证照号码", "identify_no"),
]
WEBSITE_FIELDS = [("序号", "__index"), ("网站名称", "web_name"), ("网站类型", "web_type"), ("网址", "web_url")]
INVEST_FIELDS = [("序号", "__index"), ("投资企业", "invest_name"), ("统一社会信用代码", "credit_no"), ("注册号", "reg_no")]
GUARANTEE_FIELDS = [("序号", "__index"), ("债权人", "creditor"), ("债务人", "debitor"), ("主债权种类", "debit_type"), ("主债权数额", "debit_amount")]
STOCK_CHANGE_FIELDS = [("序号", "__index"), ("股东", "name"), ("变更前比例", "before_percent"), ("变更后比例", "after_percent"), ("发布日期", "public_date"), ("变更日期", "change_date")]

BALANCE_DISPLAY_LIMIT = 6
ZYCW_PERCENT_KEYS = {
    "cwfxzb": {"ldchj", "zcfzl", "jyxjecld"},
    "cznlzb": {"tystz", "sjlktz", "sjltz", "jlrtbzcl", "tsatz", "yltz", "nsatz", "jlrczsr"},
    "ylzlzb": {"jcsxjecys", "xtlxjcys", "avglrzz", "avgzbzz"},
    "ylnlzb": {"zzcjll", "roetb", "roejq", "xsmll", "xsjll", "yltz", "jlrtbzcl", "roa"},
}


class SafeHtml(str):
    pass


def _read_first_existing(paths: tuple[Path, ...], label: str) -> str:
    for path in paths:
        if path.exists() and path.is_file():
            return path.read_text(encoding="utf-8")
    searched = ", ".join(str(path) for path in paths)
    raise FileNotFoundError(f"missing financial report {label}; searched: {searched}")


def _report_template() -> str:
    return _read_first_existing(REPORT_BODY_PATH_CANDIDATES, "body html")


def _report_style() -> str:
    return _read_first_existing(REPORT_STYLE_PATH_CANDIDATES, "style css")


@lru_cache(maxsize=None)
def _field_map(paths: tuple[Path, ...]) -> dict[str, list[str]]:
    content = _read_first_existing(paths, "field map")
    mapping: dict[str, list[str]] = {}
    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line or ":" not in line:
            continue
        key, value = line.split(":", 1)
        key = key.strip()
        value = value.strip()
        if not key or not value:
            continue
        mapping.setdefault(key, [])
        if value not in mapping[key]:
            mapping[key].append(value)
    return mapping


def _mapped_label(paths: tuple[Path, ...], key: str, fallback: str | None = None) -> str:
    labels = _field_map(paths).get(key) or []
    if fallback and fallback in labels:
        return fallback
    return labels[0] if labels else (fallback or key)


@lru_cache(maxsize=None)
def _annual_field_schema(paths: tuple[Path, ...]) -> dict[str, Any]:
    return json.loads(_read_first_existing(paths, "field map"))


def _annual_schema() -> dict[str, Any]:
    return _annual_field_schema(ANNUAL_FIELD_MAP_PATH_CANDIDATES)


def _annual_label(key: str, fallback: str | None = None) -> str:
    def scan_fields(fields: Any) -> str | None:
        if not isinstance(fields, list):
            return None
        for field in fields:
            if isinstance(field, dict) and field.get("key") == key:
                return str(field.get("label") or fallback or key)
        return None

    schema = _annual_schema()
    for field in (schema.get("trend") or {}).get("fields", []):
        if isinstance(field, dict) and field.get("key") == key:
            return str(field.get("label") or fallback or key)
    for section in schema.get("latest_sections", []):
        if not isinstance(section, dict):
            continue
        found = scan_fields(section.get("fields"))
        if found:
            return found
        for nested in section.get("nested_tables", []) or []:
            if isinstance(nested, dict):
                found = scan_fields(nested.get("fields"))
                if found:
                    return found
    return fallback or key


@lru_cache(maxsize=None)
def _balance_field_schema(paths: tuple[Path, ...]) -> dict[str, Any]:
    return json.loads(_read_first_existing(paths, "field map"))


def _balance_fntype_schema(fntype: Any) -> dict[str, Any]:
    schema = _balance_field_schema(BALANCE_FIELD_MAP_PATH_CANDIDATES)
    fntypes = schema.get("fntypes") if isinstance(schema, dict) else {}
    return fntypes.get(str(fntype or ""), {}) if isinstance(fntypes, dict) else {}


def _balance_fntype_label(fntype: Any) -> str:
    key = str(fntype or "")
    label = _balance_fntype_schema(key).get("label")
    return f"{label}（{key}）" if label else (key or "-")


def _balance_group_order_for_fntype(fntype: Any) -> list[dict[str, Any]]:
    fntype_schema = _balance_fntype_schema(fntype)
    groups = fntype_schema.get("groups")
    if not isinstance(groups, list):
        return []
    clean_groups = [group for group in groups if isinstance(group, dict)]
    display_order = fntype_schema.get("display_order")
    if isinstance(display_order, list):
        order_index = {str(key): index for index, key in enumerate(display_order)}
        return sorted(clean_groups, key=lambda group: (order_index.get(str(group.get("key") or ""), len(order_index)), group.get("order") or 9999))
    return sorted(clean_groups, key=lambda group: group.get("order") or 9999)


def _balance_path_label(path: tuple[str, str], fntype: Any = None, fallback: str | None = None) -> str:
    for group in _balance_group_order_for_fntype(fntype):
        if group.get("key") != path[0]:
            continue
        fields = group.get("fields")
        if not isinstance(fields, list):
            continue
        for field in fields:
            if isinstance(field, dict) and field.get("key") == path[1]:
                return str(field.get("label") or fallback or path[1])
    return fallback or path[1]


def _display_value(value: Any) -> str:
    if value in (None, ""):
        return "-"
    if isinstance(value, list):
        return "；".join(_display_value(item) for item in value if item not in (None, "")) or "-"
    if isinstance(value, dict):
        return "；".join(f"{key}: {_display_value(val)}" for key, val in value.items() if val not in (None, "")) or "-"
    return str(value)


def _html_escape(value: Any) -> str:
    return html.escape(_display_value(value), quote=True)


def _safe_filename(value: str) -> str:
    sanitized = re.sub(r"[\\/:*?\"<>|\s]+", "_", value.strip())
    return sanitized.strip("._") or "企业"


def _section(title: str, body: str) -> str:
    return f'<div class="section"><h2>{html.escape(title)}</h2>{body}</div>'


def _item(label: str, value: Any) -> str:
    return f'<div class="item"><span class="label">{html.escape(label)}</span><span class="value">{_html_escape(value)}</span></div>'


def _label_value_items(fields: list[tuple[str, Any]]) -> str:
    return '<div class="info-grid">' + "".join(_item(label, value) for label, value in fields) + "</div>"


def _status_badge(value: Any) -> str:
    text = _display_value(value)
    if text == "-":
        return text
    if any(marker in text for marker in ("存续", "在营", "开业", "正常", "在业")):
        badge_class = "badge-green"
    elif any(marker in text for marker in ("注销", "吊销", "撤销", "异常", "失信")):
        badge_class = "badge-red"
    else:
        badge_class = "badge-orange"
    return f'<span class="badge {badge_class}">{_html_escape(text)}</span>'


def _table(headers: list[str], rows: list[list[Any]], empty_text: str = "未披露相关数据。") -> str:
    if not rows:
        return f'<div class="note">{html.escape(empty_text)}</div>'
    head = "".join(f"<th>{html.escape(header)}</th>" for header in headers)
    body_rows = []
    for row in rows:
        cells = "".join(f"<td>{cell if isinstance(cell, SafeHtml) else _html_escape(cell)}</td>" for cell in row)
        body_rows.append(f"<tr>{cells}</tr>")
    return f'<div class="table-wrap compact-table"><table><thead><tr>{head}</tr></thead><tbody>{"".join(body_rows)}</tbody></table></div>'


def _annual_payload(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("reportListByName"), dict):
        return value["reportListByName"]
    return value if isinstance(value, dict) else {}


def _balance_payload(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("zCFZBList"), dict):
        return value["zCFZBList"]
    return value if isinstance(value, dict) else {}


def _items(payload: dict[str, Any]) -> list[dict[str, Any]]:
    items = payload.get("items")
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


def _sort_annual(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(items, key=lambda item: (str(item.get("report_year") or ""), str(item.get("report_date") or "")), reverse=True)


def _sort_balance(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(items, key=lambda item: str(item.get("reportdate") or item.get("format_reportdate") or ""), reverse=True)


def _nested_value(item: dict[str, Any], path: tuple[str, str]) -> Any:
    group = item.get(path[0])
    return group.get(path[1]) if isinstance(group, dict) else None


def _count(payload: dict[str, Any], items: list[dict[str, Any]]) -> int:
    total = payload.get("total")
    try:
        return int(total)
    except (TypeError, ValueError):
        return len(items)


def _fetch_one(
    operation: str,
    name: str,
    call_source: Callable[[str, dict[str, Any]], dict[str, Any]],
    unwrap_response: Callable[[Any], Any],
) -> tuple[Any | None, str | None]:
    try:
        return unwrap_response(call_source(operation, {"busiName": name, "offset": 0})), None
    except Exception as exc:  # keep partial financial report available when one source fails
        return None, str(exc)


def fetch_financial(
    name: str,
    call_source: Callable[[str, dict[str, Any]], dict[str, Any]],
    unwrap_response: Callable[[Any], Any],
    *,
    include_annual: bool = True,
    include_balance: bool = True,
    include_ycw: bool = False,
) -> dict[str, Any]:
    annual_raw, annual_error = _fetch_one("reportListByName", name, call_source, unwrap_response) if include_annual else (None, None)
    balance_raw, balance_error = _fetch_one("zCFZBList", name, call_source, unwrap_response) if include_balance else (None, None)
    ycw_raw, ycw_error = _fetch_one("zYCWZBList", name, call_source, unwrap_response) if include_ycw else (None, None)

    annual_payload = _annual_payload(annual_raw) if include_annual else {}
    balance_payload = _balance_payload(balance_raw) if include_balance else {}
    ycw_payload = _zycw_payload(ycw_raw) if include_ycw else {}
    annual_items = _sort_annual(_items(annual_payload)) if include_annual else []
    balance_items = _sort_balance(_items(balance_payload)) if include_balance else []
    ycw_items = _zycw_sort_items(_zycw_items(ycw_payload)) if include_ycw else []

    errors = {}
    if annual_error:
        errors["reportListByName"] = annual_error
    if balance_error:
        errors["zCFZBList"] = balance_error
    if ycw_error:
        errors["zYCWZBList"] = ycw_error

    source_operations = []
    if include_annual:
        source_operations.append("reportListByName")
    if include_balance:
        source_operations.append("zCFZBList")
    if include_ycw:
        source_operations.append("zYCWZBList")

    limitations = []
    if include_balance:
        limitations.append("zCFZBList 为 A 股资产负债表数据。")
    if include_annual:
        limitations.append("reportListByName 为工商年报披露数据；工商年报不属于财务查询范畴。")
    if include_ycw:
        limitations.append("zYCWZBList 为主要财务指标数据；百分比字段统一按两位小数显示。")
    limitations.extend([
        "字段值按接口返回原样展示；'-' 表示未披露或接口未返回，不按 0 处理。",
        "本报告不做单位换算、缺失值推断或财务审计判断。",
    ])

    return {
        "query_name": name,
        "source_operations": source_operations,
        "source_errors": errors,
        "annual_report": {
            "total_count": _count(annual_payload, annual_items),
            "fetched_count": len(annual_items),
            "latest_report_year": annual_items[0].get("report_year") if annual_items else None,
            "latest_report_date": annual_items[0].get("report_date") if annual_items else None,
            "items": annual_items,
        },
        "balance_sheet": {
            "total_count": _count(balance_payload, balance_items),
            "fetched_count": len(balance_items),
            "latest_report_period": balance_items[0].get("format_reportdate") if balance_items else None,
            "latest_report_date": balance_items[0].get("reportdate") if balance_items else None,
            "items": balance_items,
        },
        "zycw_report": {
            "total_count": _count(ycw_payload, ycw_items),
            "fetched_count": len(ycw_items),
            "latest_report_period": ycw_items[0].get("format_reportdate") if ycw_items else None,
            "latest_report_date": ycw_items[0].get("reportdate") if ycw_items else None,
            "items": ycw_items,
        },
        "limitations": limitations,
    }


def _headers(fields: list[tuple[str, str]], label_func: Callable[[str, str | None], str]) -> list[str]:
    headers = []
    for fallback, key in fields:
        headers.append(fallback if key == "__index" else label_func(key, fallback))
    return headers


def _annual_field_entries(item: dict[str, Any], fields: Any) -> list[tuple[str, Any]]:
    if not isinstance(fields, list):
        return []
    entries = []
    for field in fields:
        if not isinstance(field, dict):
            continue
        key = str(field.get("key") or "")
        if not key:
            continue
        entries.append((str(field.get("label") or _annual_label(key)), item.get(key)))
    return entries


def _annual_table_headers(fields: Any) -> list[str]:
    headers = ["序号"]
    if isinstance(fields, list):
        headers.extend(str(field.get("label") or field.get("key") or "") for field in fields if isinstance(field, dict))
    return headers


def _annual_table_rows(items: Any, fields: Any) -> list[list[Any]]:
    if not isinstance(items, list):
        return []
    field_defs = [field for field in fields if isinstance(field, dict)] if isinstance(fields, list) else []
    rows = []
    for index, item in enumerate(items, start=1):
        if not isinstance(item, dict):
            continue
        rows.append([index, *[item.get(str(field.get("key") or "")) for field in field_defs]])
    return rows


def _annual_trend_table(items: list[dict[str, Any]]) -> str:
    trend = _annual_schema().get("trend")
    if not isinstance(trend, dict):
        return ""
    limit = int(trend.get("limit") or 3)
    periods = items[:limit]
    fields = [field for field in trend.get("fields", []) if isinstance(field, dict)] if isinstance(trend.get("fields"), list) else []
    if not periods or not fields:
        return ""
    headers = ["指标", *[_display_value(item.get("report_year") or item.get("report_date")) for item in periods]]
    rows = []
    for field in fields:
        key = str(field.get("key") or "")
        rows.append([str(field.get("label") or _annual_label(key)), *[item.get(key) for item in periods]])
    return "<h3>近3年关键指标变化</h3>" + _table(headers, rows)


def _annual_contribution_detail_table(item: dict[str, Any], nested_tables: list[dict[str, Any]]) -> str:
    headers = ["类型", "序号", "出资额", "出资时间", "出资方式"]
    rows = []
    for nested in nested_tables:
        title = str(nested.get("title") or nested.get("key") or "出资")
        contribution_type = title.replace("出资信息", "") or title
        nested_items = item.get(str(nested.get("key") or ""))
        if not isinstance(nested_items, list):
            continue
        field_defs = [field for field in nested.get("fields", []) if isinstance(field, dict)] if isinstance(nested.get("fields"), list) else []
        amount_key = next((str(field.get("key")) for field in field_defs if "额" in str(field.get("label") or "")), "")
        date_key = next((str(field.get("key")) for field in field_defs if "时间" in str(field.get("label") or "")), "")
        method_key = next((str(field.get("key")) for field in field_defs if "方式" in str(field.get("label") or "")), "")
        for index, nested_item in enumerate(nested_items, start=1):
            if not isinstance(nested_item, dict):
                continue
            rows.append([contribution_type, index, nested_item.get(amount_key), nested_item.get(date_key), nested_item.get(method_key)])
    return _table(headers, rows)


def _annual_expandable_table(items: Any, section: dict[str, Any]) -> str:
    if not isinstance(items, list):
        return _table(_annual_table_headers(section.get("fields")), [])
    fields = [field for field in section.get("fields", []) if isinstance(field, dict)] if isinstance(section.get("fields"), list) else []
    nested_tables = [nested for nested in section.get("nested_tables", []) if isinstance(nested, dict)] if isinstance(section.get("nested_tables"), list) else []
    headers = ["", "序号", *[str(field.get("label") or field.get("key") or "") for field in fields]]
    if not items:
        return _table(headers, [])
    head = "".join(f"<th>{html.escape(header)}</th>" for header in headers)
    body_rows = []
    for index, item in enumerate(items, start=1):
        if not isinstance(item, dict):
            continue
        row_id = f"annual-partner-{index}"
        button = SafeHtml(f'<button type="button" class="annual-expand-btn" data-annual-toggle="{row_id}" aria-expanded="false" title="查看出资明细" aria-label="查看出资明细"><svg class="annual-expand-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg></button>')
        cells = [button, index, *[item.get(str(field.get("key") or "")) for field in fields]]
        body_rows.append(
            f'<tr class="annual-expand-row" data-annual-toggle="{row_id}">'
            + "".join(f"<td>{cell if isinstance(cell, SafeHtml) else _html_escape(cell)}</td>" for cell in cells)
            + "</tr>"
        )
        detail_html = _annual_contribution_detail_table(item, nested_tables)
        body_rows.append(
            f'<tr class="annual-expand-detail" id="{row_id}"><td colspan="{len(headers)}"><div class="annual-expand-content">{detail_html}</div></td></tr>'
        )
    return f'<div class="table-wrap compact-table"><table class="annual-expand-table"><thead><tr>{head}</tr></thead><tbody>{"".join(body_rows)}</tbody></table></div>'


def _annual_configured_scalar_keys() -> set[str]:
    keys: set[str] = set()
    for section in _annual_schema().get("latest_sections", []):
        if isinstance(section, dict) and section.get("type") == "fields":
            for field in section.get("fields", []) or []:
                if isinstance(field, dict) and field.get("key"):
                    keys.add(str(field["key"]))
    return keys


def _annual_other_scalar_section(latest: dict[str, Any]) -> str:
    configured = _annual_configured_scalar_keys()
    rows = []
    for key in sorted(latest):
        value = latest.get(key)
        if key in configured or key in {"report_year", "report_name", "report_date"} or isinstance(value, (dict, list)):
            continue
        rows.append((_annual_label(key), value))
    if not rows:
        return ""
    return "<h3>九、其他字段</h3>" + _label_value_items(rows)


def _annual_latest_full(latest: dict[str, Any]) -> str:
    sections = []
    title = _display_value(latest.get("report_name") or "最新年报完整信息")
    date = _display_value(latest.get("report_date"))
    heading = f"<h3>最新年报完整信息：{_html_escape(title)}</h3>"
    if date != "-":
        heading += f'<div class="note annual-latest-meta">发布日期：{_html_escape(date)}</div>'
    for section in _annual_schema().get("latest_sections", []):
        if not isinstance(section, dict):
            continue
        title = str(section.get("title") or section.get("key") or "年报信息")
        section_type = section.get("type")
        if section_type == "fields":
            sections.append(f"<h3>{html.escape(title)}</h3>" + _label_value_items(_annual_field_entries(latest, section.get("fields"))))
            continue
        if section_type == "table":
            source = str(section.get("source") or section.get("key") or "")
            source_items = latest.get(source)
            if isinstance(section.get("nested_tables"), list):
                sections.append(f"<h3>{html.escape(title)}</h3>" + _annual_expandable_table(source_items, section))
            else:
                sections.append(f"<h3>{html.escape(title)}</h3>" + _table(_annual_table_headers(section.get("fields")), _annual_table_rows(source_items, section.get("fields"))))
    sections.append(_annual_other_scalar_section(latest))
    return heading + "".join(sections)


def _annual_section(data: dict[str, Any]) -> str:
    annual = data.get("annual_report") if isinstance(data.get("annual_report"), dict) else {}
    items = annual.get("items") if isinstance(annual, dict) else []
    items = [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []
    latest = items[0] if items else {}

    if not latest:
        error = (data.get("source_errors") or {}).get("reportListByName") if isinstance(data.get("source_errors"), dict) else None
        message = f"工商年报接口未返回可展示数据。{_html_escape(error)}" if error else "工商年报接口未返回可展示数据。"
        return _section("一、工商年报", f'<div class="note">{message}</div>')

    body = _annual_trend_table(items) + _annual_latest_full(latest)
    return _section("一、工商年报", body)


def _balance_value(item: dict[str, Any], group_key: str, field_key: str) -> Any:
    return _nested_value(item, (group_key, field_key))


def _is_present(value: Any) -> bool:
    return _display_value(value) not in ("-", "")


def _balance_year(item: dict[str, Any]) -> int | None:
    value = str(item.get("reportdate") or item.get("format_reportdate") or "")
    match = re.search(r"(20\d{2}|19\d{2})", value)
    return int(match.group(1)) if match else None


def _latest_complete_balance(items: list[dict[str, Any]]) -> dict[str, Any]:
    for item in items:
        if any(isinstance(value, dict) and any(_is_present(cell) for cell in value.values()) for value in item.values()):
            return item
    return items[0] if items else {}


def _recent_balance_items(items: list[dict[str, Any]], latest: dict[str, Any]) -> list[dict[str, Any]]:
    if not latest:
        return []
    selected = []
    seen = set()
    for item in items:
        period_key = str(item.get("format_reportdate") or item.get("reportdate") or len(seen))
        if period_key in seen:
            continue
        seen.add(period_key)
        selected.append(item)
        if len(selected) >= BALANCE_DISPLAY_LIMIT:
            break
    return selected


def _period_heading(item: dict[str, Any]) -> str:
    main = _display_value(item.get("format_reportdate") or item.get("reportdate"))
    sub = _display_value(item.get("reportdate"))
    if sub != "-" and sub != main:
        return f'<span class="balance-period-main">{_html_escape(main)}</span><span class="balance-period-sub">{_html_escape(sub)}</span>'
    return f'<span class="balance-period-main">{_html_escape(main)}</span>'


def _balance_field_meta(group: dict[str, Any], field_key: str) -> dict[str, Any]:
    fields = group.get("fields")
    if isinstance(fields, list):
        for field in fields:
            if isinstance(field, dict) and field.get("key") == field_key:
                return field
    return {}


def _balance_group_fields(items: list[dict[str, Any]], group: dict[str, Any]) -> list[str]:
    group_key = str(group.get("key") or "")
    schema_fields = group.get("fields")
    ordered_fields = [str(field.get("key")) for field in schema_fields if isinstance(field, dict) and field.get("key")] if isinstance(schema_fields, list) else []
    fields = set(ordered_fields)
    for item in items:
        group_value = item.get(group_key)
        if not isinstance(group_value, dict):
            continue
        for field_key, value in group_value.items():
            if any(_is_present(_balance_value(period, group_key, field_key)) for period in items):
                fields.add(field_key)
    return sorted(fields, key=lambda field_key: (ordered_fields.index(field_key) if field_key in ordered_fields else len(ordered_fields), field_key))


def _balance_table_rows(items: list[dict[str, Any]], fntype: Any) -> str:
    rows = []
    group_order = _balance_group_order_for_fntype(fntype)
    if not group_order:
        group_order = [{"key": key, "label": key, "fields": []} for key in dict.fromkeys(group_key for item in items for group_key, value in item.items() if isinstance(value, dict))]
    for group in group_order:
        group_key = str(group.get("key") or "")
        group_title = str(group.get("label") or group_key)
        fields = _balance_group_fields(items, group)
        if not fields:
            continue
        rows.append(
            f'<tr class="balance-section-row"><th colspan="{len(items) + 1}">{html.escape(group_title)}</th></tr>'
        )
        for field_key in fields:
            meta = _balance_field_meta(group, field_key)
            label = _balance_path_label((group_key, field_key), fntype)
            row_class = ' class="balance-total-row"' if meta.get("role") in {"subtotal", "total"} else ""
            values = "".join(f'<td class="balance-value">{_html_escape(_balance_value(item, group_key, field_key))}</td>' for item in items)
            rows.append(f'<tr{row_class}><td class="balance-item-name">{html.escape(label)}</td>{values}</tr>')
    return "".join(rows)


def _balance_statement_table(items: list[dict[str, Any]], fntype: Any) -> str:
    headers = "".join(f"<th>{_period_heading(item)}</th>" for item in items)
    body = _balance_table_rows(items, fntype)
    return (
        '<div class="table-wrap balance-table-wrap"><table class="balance-sheet-table">'
        f"<thead><tr><th>项目</th>{headers}</tr></thead>"
        f"<tbody>{body}</tbody></table></div>"
    )


def _parse_money(value: Any) -> float | None:
    text = _display_value(value).replace(",", "").strip()
    if text in ("-", ""):
        return None
    match = re.search(r"-?\d+(?:\.\d+)?", text)
    if not match:
        return None
    number = float(match.group(0))
    if "万亿" in text:
        return number * 1_000_000_000_000
    if "亿" in text:
        return number * 100_000_000
    if "万" in text:
        return number * 10_000
    return number


def _balance_check_entry(item: dict[str, Any], entry: Any, fntype: Any) -> tuple[str, Any, float | None] | None:
    if not isinstance(entry, dict):
        return None
    group_key = str(entry.get("group") or "")
    field_key = str(entry.get("field") or "")
    if not group_key or not field_key:
        return None
    label = str(entry.get("label") or _balance_path_label((group_key, field_key), fntype))
    value = _balance_value(item, group_key, field_key)
    return label, value, _parse_money(value)


def _balance_check_rows(item: dict[str, Any], entries: Any, fntype: Any) -> list[tuple[str, Any, float | None]]:
    if not isinstance(entries, list):
        return []
    rows = []
    for entry in entries:
        parsed = _balance_check_entry(item, entry, fntype)
        if parsed:
            rows.append(parsed)
    return rows


def _balance_check_status(left_total: tuple[str, Any, float | None] | None, right_rows: list[tuple[str, Any, float | None]], right_total: tuple[str, Any, float | None] | None) -> tuple[str, str]:
    right_values = [value for _, _, value in right_rows]
    if not left_total or left_total[2] is None:
        return "无法自动校验", "资产方合计缺失或金额不可解析。"
    left_value = left_total[2]
    compare_right = right_total[2] if right_total and right_total[2] is not None else None
    formula = "资产总计 = 负债及权益总计"
    if compare_right is None:
        total_like_right = [value for value in right_values if value is not None]
        if not total_like_right:
            return "无法自动校验", "负债及权益方金额缺失或金额不可解析。"
        compare_right = total_like_right[-1]
        formula = "资产总计 = 负债及权益方列示合计"
    tolerance = max(abs(left_value), abs(compare_right), 1.0) * 0.000001
    diff = left_value - compare_right
    status = "平衡" if abs(diff) <= tolerance else "不平衡"
    if status == "平衡":
        return status, formula
    return status, f"{formula}；差额约 {diff:,.2f}。"


def _balance_check_panel(latest: dict[str, Any], fntype: Any) -> str:
    config = _balance_fntype_schema(fntype).get("balance_check")
    if not isinstance(config, dict):
        return ""
    left_rows = _balance_check_rows(latest, config.get("left"), fntype)
    left_total = _balance_check_entry(latest, config.get("left_total"), fntype)
    right_rows = _balance_check_rows(latest, config.get("right"), fntype)
    right_total = _balance_check_entry(latest, config.get("right_total"), fntype)
    status, detail = _balance_check_status(left_total, right_rows, right_total)

    def render_side(rows: list[tuple[str, Any, float | None]], final_total: tuple[str, Any, float | None] | None = None) -> str:
        final_key = final_total[:2] if final_total else None

        def item_html(label: str, value: Any) -> str:
            item_key = (label, value)
            item_class = "balance-check-item balance-check-total" if item_key == final_key else "balance-check-item"
            return f'<div class="{item_class}"><span>{html.escape(label)}</span><strong>{_html_escape(value)}</strong></div>'

        rendered = [item_html(label, value) for label, value, _ in rows]
        if final_total and final_key not in [(label, value) for label, value, _ in rows]:
            label, value, _ = final_total
            rendered.append(item_html(label, value))
        return "".join(rendered) or '<div class="note">未返回可展示数据。</div>'

    status_class = "ok" if status == "平衡" else "warn" if status == "无法自动校验" else "bad"
    return "".join([
        "<h3>最新报告期平衡校验</h3>",
        '<div class="balance-check-panel">',
        '<div class="balance-check-side"><div class="balance-check-title">资产方</div>',
        render_side(left_rows, left_total),
        "</div>",
        '<div class="balance-check-side"><div class="balance-check-title">负债及权益方</div>',
        render_side(right_rows, right_total),
        "</div>",
        f'<div class="balance-check-status balance-check-{status_class}"><strong>{html.escape(status)}</strong><span>{html.escape(detail)}</span></div>',
        "</div>",
    ])


def _balance_section(data: dict[str, Any]) -> str:
    balance = data.get("balance_sheet") if isinstance(data.get("balance_sheet"), dict) else {}
    items = balance.get("items") if isinstance(balance, dict) else []
    items = [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []
    latest = _latest_complete_balance(items)

    if not latest:
        error = (data.get("source_errors") or {}).get("zCFZBList") if isinstance(data.get("source_errors"), dict) else None
        message = f"资产负债表接口未返回可展示数据。{_html_escape(error)}" if error else "资产负债表接口未返回可展示数据。"
        return _section("资产负债表", f'<div class="note">{message}</div>')

    recent_items = _recent_balance_items(items, latest)
    fntype = latest.get("fntype") or balance.get("fntype")
    period_note = (
        '<div class="note balance-note">'
        f'本报告展示最近 {len(recent_items)} 个报告期。'
        f'类型：{_html_escape(_balance_fntype_label(fntype))}；"-" 表示未披露或接口未返回，不按 0 处理，不做单位换算。'
        "</div>"
    )
    body = (
        f"{_balance_check_panel(latest, fntype)}"
        f"{period_note}"
        f"<h3>资产负债表</h3>{_balance_statement_table(recent_items, fntype)}"
    )
    return _section("资产负债表", body)


def _zycw_payload(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        payload = value.get("zYCWZBList")
        if isinstance(payload, dict):
            return payload
        if isinstance(payload, list):
            return next((item for item in payload if isinstance(item, dict)), {})
        return value
    if isinstance(value, list):
        return next((item for item in value if isinstance(item, dict)), {})
    return {}


def _zycw_schema() -> dict[str, Any]:
    return _balance_field_schema(ZYCW_FIELD_MAP_PATH_CANDIDATES)


def _zycw_items(payload: dict[str, Any]) -> list[dict[str, Any]]:
    items = payload.get("items")
    if not isinstance(items, list):
        return []
    return [item for item in items if isinstance(item, dict)]


def _zycw_sort_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(items, key=lambda item: str(item.get("reportdate") or item.get("format_reportdate") or ""), reverse=True)


def _zycw_period_label(item: dict[str, Any]) -> str:
    parts = [str(item.get("format_reportdate") or "").strip(), str(item.get("reportdate") or "").strip()]
    parts = [part for part in parts if part]
    return " / ".join(parts) if parts else "-"


def _zycw_parse_number(value: Any) -> float | None:
    text = _display_value(value).replace(",", "").strip()
    if text in ("-", ""):
        return None
    match = re.search(r"-?\d+(?:\.\d+)?", text)
    if not match:
        return None
    return float(match.group(0))


def _zycw_field_meta(group: dict[str, Any], field_key: str) -> dict[str, Any]:
    fields = group.get("fields")
    if isinstance(fields, list):
        for field in fields:
            if isinstance(field, dict) and str(field.get("key") or "") == field_key:
                return field
    return {}


def _zycw_is_percent_field(group_key: str, field_key: str, field: dict[str, Any]) -> bool:
    if not isinstance(field, dict):
        field = {}
    if field.get("display") == "percent":
        return True
    if field.get("percent_mode") in {"direct", "ratio"}:
        return True
    return field_key in ZYCW_PERCENT_KEYS.get(group_key, set())


def _zycw_format_value(group_key: str, field_key: str, field: dict[str, Any], value: Any) -> Any:
    if not _zycw_is_percent_field(group_key, field_key, field):
        return value
    number = _zycw_parse_number(value)
    if number is None:
        return value
    if abs(number) <= 1:
        number *= 100
    return f"{number:.2f}%"


def _zycw_group_rows(items: list[dict[str, Any]], group: dict[str, Any]) -> list[list[Any]]:
    group_key = str(group.get("key") or "")
    fields = [field for field in group.get("fields", []) if isinstance(field, dict)] if isinstance(group.get("fields"), list) else []
    rows = []
    for field in fields:
        field_key = str(field.get("key") or "")
        if not field_key:
            continue
        values = []
        present = False
        for item in items:
            group_value = item.get(group_key)
            raw_value = group_value.get(field_key) if isinstance(group_value, dict) else None
            value = _zycw_format_value(group_key, field_key, field, raw_value)
            values.append(value)
            if _display_value(value) != "-":
                present = True
        if present:
            rows.append([str(field.get("label") or field_key), *values])
    return rows


def _zycw_group_section(items: list[dict[str, Any]], group: dict[str, Any]) -> str:
    rows = _zycw_group_rows(items, group)
    if not rows:
        return ""
    headers = ["指标", *[_zycw_period_label(item) for item in items]]
    title = str(group.get("label") or group.get("key") or "财务指标")
    return _section(title, _table(headers, rows, empty_text="未找到该组指标。"))


def _zycw_section(data: dict[str, Any]) -> str:
    payload = _zycw_payload(data.get("zycw_report") or data.get("zycw") or data.get("zYCWZBList"))
    items = _zycw_sort_items(_zycw_items(payload))
    if not items:
        error = (data.get("source_errors") or {}).get("zYCWZBList") if isinstance(data.get("source_errors"), dict) else None
        message = f"zYCWZBList 接口未返回可展示数据。{_html_escape(error)}" if error else "zYCWZBList 接口未返回可展示数据。"
        return _section("财务指标", f'<div class="note">{message}</div>')

    schema = _zycw_schema()
    groups = schema.get("groups") if isinstance(schema, dict) else []
    group_sections = []
    if isinstance(groups, list) and groups:
        for group in groups:
            if isinstance(group, dict):
                section = _zycw_group_section(items, group)
                if section:
                    group_sections.append(section)
    else:
        first_item = items[0]
        for group_key, group_value in first_item.items():
            if not isinstance(group_value, dict):
                continue
            rows = []
            for field_key in group_value:
                values = []
                present = False
                for item in items:
                    group_row = item.get(group_key)
                    raw_value = group_row.get(field_key) if isinstance(group_row, dict) else None
                    value = _zycw_format_value(group_key, field_key, {"key": field_key, "label": field_key}, raw_value)
                    values.append(value)
                    if _display_value(value) != "-":
                        present = True
                if present:
                    rows.append([field_key, *values])
            if rows:
                headers = ["指标", *[_zycw_period_label(item) for item in items]]
                group_sections.append(_section(str(group_key), _table(headers, rows, empty_text="未找到该组指标。")))

    note = '<div class="note balance-note zycw-note">' + f'本报告展示最近 {len(items)} 个报告期。' + '百分比字段已按两位小数显示；"-" 表示未披露或接口未返回，不按 0 处理，不做单位换算。' + '</div>'
    return _section("财务指标", note + ''.join(group_sections))


def _financial_html_style() -> str:
    return """
.header .subtitle:empty { display:none; }
.financial-nav { padding:0 40px; background:#fff; border-bottom:1px solid #eef0f4; }
.financial-tabs { display:flex; gap:30px; align-items:flex-end; }
.financial-tab { position:relative; border:0; background:transparent; color:#7f8c8d; padding:18px 0 14px; cursor:pointer; font-weight:700; font-size:15px; line-height:1.2; }
.financial-tab::after { content:""; position:absolute; left:0; right:0; bottom:-1px; height:3px; border-radius:3px 3px 0 0; background:transparent; }
.financial-tab.is-active { color:#1a3a5c; }
.financial-tab.is-active::after { background:#2d6a9f; }
.financial-panel { display:none; }
.financial-panel.is-active { display:block; }
.financial-panel .section:first-child { border-top:0; }
.annual-subtable { margin:0; }
.annual-subtable .table-wrap { border:1px solid #e8edf2; border-radius:8px; background:#fff; }
.annual-subtable table { margin:0; min-width:520px; }
.annual-subtable th { background:#f8fafc; border-bottom:1px solid #e1e8f0; color:#5b6b7a; font-size:12px; }
.annual-subtable td { background:#fff; }
.annual-expand-table > thead > tr > th:first-child, .annual-expand-table > tbody > tr.annual-expand-row > td:first-child { width:34px; min-width:34px; text-align:center; padding:0; vertical-align:middle; }
.annual-expand-row { cursor:pointer; }
.annual-expand-row:hover td { background:#f8fafc; }
.annual-expand-btn { width:20px; height:20px; display:inline-flex; align-items:center; justify-content:center; border:0; border-radius:4px; background:transparent; color:#7f8c8d; padding:0; cursor:pointer; vertical-align:middle; }
.annual-expand-icon { width:14px; height:14px; display:block; overflow:visible; }
.annual-expand-icon path { fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }
.annual-expand-row:hover .annual-expand-btn { color:#2d6a9f; background:#eef5fb; }
.annual-expand-row.is-open .annual-expand-btn { color:#2d6a9f; background:#eef5fb; }
.annual-expand-row.is-open .annual-expand-icon { transform:rotate(90deg); transform-origin:50% 50%; }
.annual-expand-detail { display:none; }
.annual-expand-detail.is-open { display:table-row; }
.annual-expand-detail > td { background:#fbfcfe; border-bottom:1px solid #e8edf2; padding:0; }
.annual-expand-content { margin:0 0 8px 34px; padding:10px 12px; border-left:3px solid #d6e1ea; background:linear-gradient(90deg,#fbfcfe,#fff); }
.annual-expand-content .table-wrap { border:1px solid #e8edf2; border-radius:8px; background:#fff; }
.annual-expand-content table { margin:0; min-width:640px; }
.annual-expand-content th { background:#f8fafc; border-bottom:1px solid #e1e8f0; color:#5b6b7a; font-size:12px; text-align:left; }
.annual-expand-content td { background:#fff; text-align:left; padding:7px 12px; }
.balance-stat-row { margin: 8px 0 14px; }
.balance-note { line-height:1.7; }
.balance-check-panel { display:grid; grid-template-columns:1fr 1fr; gap:14px; margin:8px 0 14px; }
.balance-check-side { border:1px solid #e1e8f0; border-radius:10px; background:#fff; overflow:hidden; }
.balance-check-title { padding:10px 14px; background:#f0f4f8; color:#1a3a5c; font-weight:800; border-bottom:1px solid #e1e8f0; }
.balance-check-item { display:flex; align-items:center; justify-content:space-between; gap:16px; padding:10px 14px; border-bottom:1px solid #eef0f4; color:#34495e; }
.balance-check-item:last-child { border-bottom:0; }
.balance-check-item strong { color:#1a3a5c; white-space:nowrap; font-variant-numeric:tabular-nums; }
.balance-check-total { background:#f8fafc; font-weight:800; }
.balance-check-status { grid-column:1 / -1; display:flex; align-items:center; gap:12px; padding:10px 14px; border-radius:10px; line-height:1.6; }
.balance-check-status strong { white-space:nowrap; }
.balance-check-ok { background:#eaf7ef; color:#1f7a3f; }
.balance-check-warn { background:#fff6e5; color:#8a5a00; }
.balance-check-bad { background:#fdecec; color:#a33a3a; }
.balance-table-wrap { margin-top:10px; border:1px solid #e8edf2; border-radius:10px; background:#fff; }
.balance-sheet-table { min-width:960px; margin:0; font-variant-numeric: tabular-nums; }
.balance-sheet-table th, .balance-sheet-table td { border-bottom:1px solid #eef0f4; }
.balance-sheet-table thead th { position:sticky; top:0; z-index:2; background:#f0f4f8; color:#1a3a5c; text-align:right; }
.balance-sheet-table thead th:first-child { left:0; z-index:3; text-align:left; min-width:240px; }
.balance-sheet-table tbody td:first-child, .balance-section-row th { position:sticky; left:0; z-index:1; }
.balance-item-name { min-width:240px; background:#fff; color:#34495e; font-weight:500; text-align:left; }
.balance-value { text-align:right; white-space:nowrap; color:#2c3e50; }
.balance-period-main { display:block; font-weight:700; }
.balance-period-sub { display:block; margin-top:2px; color:#7f8c8d; font-size:11px; font-weight:500; }
.balance-section-row th { background:#e8f0fb; color:#1a3a5c; font-size:13px; text-align:left; border-top:1px solid #d6e1ea; border-bottom:1px solid #d6e1ea; }
.balance-total-row td { background:#f8fafc; color:#1a3a5c; font-weight:800; }
.balance-total-row .balance-item-name { background:#f8fafc; color:#1a3a5c; }
.zycw-note { line-height:1.7; margin-bottom:12px; }
.zycw-group table { min-width:760px; }
@media (max-width: 640px) { .financial-nav { padding:0 20px; overflow-x:auto; } .financial-tabs { width:max-content; gap:24px; } .financial-tab { white-space:nowrap; font-size:14px; padding:16px 0 12px; } .balance-check-panel { grid-template-columns:1fr; } .balance-check-status { grid-column:auto; align-items:flex-start; flex-direction:column; gap:4px; } .balance-sheet-table { min-width:820px; } .balance-sheet-table thead th:first-child, .balance-item-name { min-width:180px; } .zycw-group table { min-width:640px; } }
""".strip()


def _financial_html_script() -> str:
    return """
(function(){
  const tabs = Array.from(document.querySelectorAll('[data-financial-tab]'));
  const panels = Array.from(document.querySelectorAll('[data-financial-panel]'));
  if (tabs.length && panels.length) {
    function show(target){
      tabs.forEach(tab => tab.classList.toggle('is-active', tab.dataset.financialTab === target));
      panels.forEach(panel => panel.classList.toggle('is-active', panel.dataset.financialPanel === target));
    }
    tabs.forEach(tab => tab.addEventListener('click', () => show(tab.dataset.financialTab)));
    show(tabs[0].dataset.financialTab);
  }
  document.addEventListener('click', event => {
    const row = event.target.closest('[data-annual-toggle]');
    if (!row) return;
    const id = row.dataset.annualToggle;
    const detail = document.getElementById(id);
    const mainRow = row.closest('tr.annual-expand-row') || row;
    if (!detail) return;
    const isOpen = detail.classList.toggle('is-open');
    mainRow.classList.toggle('is-open', isOpen);
    const button = mainRow.querySelector('.annual-expand-btn');
    if (button) {
      button.setAttribute('aria-expanded', String(isOpen));
    }
  });
})();
""".strip()


def _tabbed_sections(balance_html: str, annual_html: str, *, include_balance: bool = True, include_annual: bool = True) -> str:
    if include_balance and include_annual:
        return "".join([
            '<div class="financial-nav">',
            '<div class="financial-tabs" role="tablist">',
            '<button type="button" class="financial-tab is-active" data-financial-tab="balance">资产负债表</button>',
            '<button type="button" class="financial-tab" data-financial-tab="annual">工商年报</button>',
            '</div>',
            '</div>',
            '<div class="financial-content">',
            '<div class="financial-panel is-active" data-financial-panel="balance">',
            balance_html,
            '</div>',
            '<div class="financial-panel" data-financial-panel="annual">',
            annual_html,
            '</div>',
            '</div>',
        ])
    return (balance_html if include_balance else "") + (annual_html if include_annual else "")


def render_financial_report_html(*, name: str, data: dict[str, Any], include_annual: bool = True, include_balance: bool = True) -> str:
    sections = []
    if include_balance:
        sections.append(_balance_section(data))
    if data.get("zycw_report"):
        sections.append(_zycw_section(data))
    if include_annual:
        sections.append(_annual_section(data))
    report_title = "财务数据"
    if include_balance and not include_annual and not data.get("zycw_report"):
        report_title = "资产负债表"
    elif include_annual and not include_balance and not data.get("zycw_report"):
        report_title = "工商年报"
    elif data.get("zycw_report") and not include_balance and not include_annual:
        report_title = "财务指标"

    body = _report_template()
    body = body.replace("{{REPORT_TITLE}}", _html_escape(f"{name} {report_title}"))
    body = body.replace("{{REPORT_SUBTITLE}}", "")
    body = body.replace("{{SECTIONS}}", "\n\n  ".join(sections))
    body = body.replace("{{GENERATED_AT}}", _html_escape(get_current_datetime()))
    return "\n".join([
        "<!DOCTYPE html>",
        '<html lang="zh-CN">',
        "<head>",
        '<meta charset="UTF-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
        f"<title>{_html_escape(name)} — {html.escape(report_title)}</title>",
        "<style>",
        _report_style(),
        _financial_html_style(),
        "</style>",
        "</head>",
        "<body>",
        body,
        "<script>",
        _financial_html_script(),
        "</script>",
        "</body>",
        "</html>",
    ])


def write_financial_report_html(*, name: str, data: dict[str, Any], include_annual: bool = True, include_balance: bool = True) -> Path:
    suffix = "财务数据报告"
    if data.get("zycw_report") and not include_balance and not include_annual:
        suffix = "财务指标报告"
    elif include_balance and not include_annual and not data.get("zycw_report"):
        suffix = "资产负债表报告"
    elif include_annual and not include_balance and not data.get("zycw_report"):
        suffix = "工商年报报告"
    path = resolve_output_path(f"{_safe_filename(name)}_{suffix}.html")
    path.write_text(render_financial_report_html(name=name, data=data, include_annual=include_annual, include_balance=include_balance), encoding="utf-8")
    return path
