from __future__ import annotations

from datetime import datetime
import html
import os
import re
from pathlib import Path
from typing import Any

from enterprise_runtime import get_current_datetime, resolve_output_path

SCRIPT_DIR = Path(__file__).resolve().parent
SKILL_PACKAGE_DIR = Path(os.environ.get("SKILL_PACKAGE_DIR") or SCRIPT_DIR.parent).resolve()
REPORT_BODY_FILE = "enterprise_report_body_template.html"
REPORT_STYLE_FILE = "enterprise_report_style.css"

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

DETAIL_PAYLOAD_KEY = "detailAndContactByName"

DETAIL_BASE_FIELDS = [
    ("企业名称", "name"),
    ("统一社会信用代码", "credit_no"),
    ("注册号", "reg_no"),
    ("组织机构代码", "org_no"),
    ("法定代表人", "oper_name"),
    ("企业类型", "econ_kind"),
    ("注册资本", "regist_capi"),
    ("实缴资本", "actual_capi"),
    ("成立日期", "start_date"),
    ("经营状态", "status"),
    ("是否上市", "quoted_status"),
    ("登记机关", "belong_org"),
    ("注册地址", "address"),
    ("联系电话", "telephone"),
    ("电子邮箱", "email"),
    ("所属行业（大类）", "industry_l2"),
    ("所属行业（小类）", "industry_l3"),
    ("核准日期", "check_date"),
    ("经营期限", "business_term"),
]
PARTNER_TABLE_FIELDS = [
    ("序号", "__index"),
    ("股东名称", "name"),
    ("股东类型", "stock_type"),
    ("证照类型", "identify_type"),
    ("证照号码", "identify_no"),
    ("出资比例", "stock_percent"),
    ("认缴出资总额", "total_should_capi"),
    ("实缴出资总额", "total_real_capi"),
]
PARTNER_SHOULD_CAPI_FIELDS = [
    ("序号", "__index"),
    ("股东名称", "partner_name"),
    ("认缴出资额", "shoud_capi"),
    ("认缴出资方式", "invest_type"),
    ("认缴出资日期", "should_capi_date"),
]
PARTNER_REAL_CAPI_FIELDS = [
    ("序号", "__index"),
    ("股东名称", "partner_name"),
    ("实缴出资额", "real_capi"),
    ("实缴出资方式", "invest_type"),
    ("实缴出资日期", "real_capi_date"),
]
BRANCH_TABLE_FIELDS = [("序号", "__index"), ("分支机构名称", "name")]
EMPLOYEE_BLOCK_KEYS = (
    "employees",
    "employeeList",
    "staff",
    "staffList",
    "members",
    "memberList",
    "personnel",
    "personList",
    "keyPersons",
    "keyPersonList",
)
EMPLOYEE_NAME_KEYS = ("name", "person_name", "personName", "employee_name", "employeeName")
EMPLOYEE_TITLE_KEYS = ("job_title", "jobTitle", "title", "position", "positionName", "duty")
QUOTED_TYPE_LABELS = {"1": "新三板", "6": "沪深市", "9": "香港上市"}
def _display_value(value: Any) -> str:
    if value in (None, ""):
        return "-"
    if isinstance(value, list):
        parts = []
        for item in value:
            if isinstance(item, dict):
                parts.append("；".join(f"{key}: {_display_value(val)}" for key, val in item.items() if val not in (None, "")))
            else:
                parts.append(_display_value(item))
        return "\n".join(part for part in parts if part) or "-"
    if isinstance(value, dict):
        return "；".join(f"{key}: {_display_value(val)}" for key, val in value.items() if val not in (None, "")) or "-"
    return str(value)


def _html_escape(value: Any) -> str:
    return html.escape(_display_value(value), quote=True)


def _safe_filename(value: str) -> str:
    sanitized = re.sub(r"[\\/:*?\"<>|\s]+", "_", value.strip())
    return sanitized.strip("._") or "企业"


def _read_first_existing(paths: tuple[Path, ...], label: str) -> str:
    for path in paths:
        if path.exists() and path.is_file():
            return path.read_text(encoding="utf-8")
    searched = ", ".join(str(path) for path in paths)
    raise FileNotFoundError(f"missing enterprise report {label}; searched: {searched}")


def _report_template() -> str:
    return _read_first_existing(REPORT_BODY_PATH_CANDIDATES, "body html")


def _report_style() -> str:
    return _read_first_existing(REPORT_STYLE_PATH_CANDIDATES, "style css")


def _item(label: str, value: Any) -> str:
    return f'<div class="item"><span class="label">{html.escape(label)}</span><span class="value">{_html_escape(value)}</span></div>'


def _tag(value: Any) -> str:
    return f'<span class="tag">{_html_escape(value)}</span>'


def _badge(value: Any, badge_class: str = "badge-blue") -> str:
    return f'<span class="badge {badge_class}">{_html_escape(value)}</span>'


def _section(title: str, body: str) -> str:
    return f'<div class="section"><h2>{html.escape(title)}</h2>{body}</div>'


def _table(headers: list[str], rows: list[list[Any]]) -> str:
    if not rows:
        return '<div class="note">未找到该项明细。</div>'
    head = "".join(f"<th>{html.escape(header)}</th>" for header in headers)
    body_rows = []
    for row in rows:
        cells = "".join(f"<td>{_html_escape(cell)}</td>" for cell in row)
        body_rows.append(f"<tr>{cells}</tr>")
    return f'<div class="table-wrap compact-table"><table><thead><tr>{head}</tr></thead><tbody>{"".join(body_rows)}</tbody></table></div>'


def _find_key_recursive(value: Any, keys: tuple[str, ...]) -> Any:
    if isinstance(value, dict):
        for key in keys:
            if key in value:
                return value[key]
        for item in value.values():
            found = _find_key_recursive(item, keys)
            if found is not None:
                return found
    elif isinstance(value, list):
        for item in value:
            found = _find_key_recursive(item, keys)
            if found is not None:
                return found
    return None


def _detail_payload(data: Any) -> dict[str, Any]:
    if isinstance(data, dict) and isinstance(data.get(DETAIL_PAYLOAD_KEY), dict):
        return data[DETAIL_PAYLOAD_KEY]
    return data if isinstance(data, dict) else {}


def _company_name_from_detail(data: Any, fallback: str) -> str:
    detail = _detail_payload(data)
    return str(detail.get("name") or detail.get("format_name") or fallback)


def _contact_value(detail: dict[str, Any], key: str) -> Any:
    contact = detail.get("contact")
    return contact.get(key) if isinstance(contact, dict) else None


def _format_industry_major(detail: dict[str, Any]) -> str:
    industry = detail.get("industry_code")
    if not isinstance(industry, dict):
        return ""
    first = industry.get("indu_l1")
    second = industry.get("indu_l2")
    second_code = industry.get("indu_code_l2")
    if first and second and second_code:
        return f"{first} / {second}（{second_code}）"
    if first and second:
        return f"{first} / {second}"
    if second and second_code:
        return f"{second}（{second_code}）"
    return str(first or second or "")


def _format_industry_minor(detail: dict[str, Any]) -> str:
    industry = detail.get("industry_code")
    if not isinstance(industry, dict):
        return ""
    third = industry.get("indu_l3")
    fourth = industry.get("indu_l4")
    fourth_code = industry.get("indu_code_l4")
    if third and fourth and fourth_code:
        return f"{third} / {fourth}（{fourth_code}）"
    if third and fourth:
        return f"{third} / {fourth}"
    if fourth and fourth_code:
        return f"{fourth}（{fourth_code}）"
    return str(third or fourth or "")


def _format_business_term(detail: dict[str, Any]) -> str:
    start = str(detail.get("term_start") or "").strip()
    end = str(detail.get("term_end") or "").strip()
    if start and (not end or end == "-"):
        return f"{start} 起（长期）"
    if start and end:
        return f"{start} 至 {end}"
    if end:
        return f"至 {end}"
    return ""


def _format_quoted_status(detail: dict[str, Any]) -> str:
    is_quoted = str(detail.get("is_quoted") or "").strip()
    if is_quoted == "0":
        return "未上市"
    if is_quoted != "1":
        return ""
    quoted_type = detail.get("quoted_type")
    if not isinstance(quoted_type, list):
        quoted_type = [quoted_type] if quoted_type not in (None, "") else []
    labels = [QUOTED_TYPE_LABELS.get(str(item).strip(), str(item).strip()) for item in quoted_type if str(item).strip()]
    return f"上市（{'、'.join(labels)}）" if labels else "上市"


def _detail_value(detail: dict[str, Any], key: str) -> Any:
    if key == "address":
        return detail.get("address") or _contact_value(detail, "address")
    if key in ("telephone", "email"):
        return _contact_value(detail, key)
    if key == "industry_l2":
        return _format_industry_major(detail)
    if key == "industry_l3":
        return _format_industry_minor(detail)
    if key == "business_term":
        return _format_business_term(detail)
    if key == "quoted_status":
        return _format_quoted_status(detail)
    return detail.get(key)


def _status_badge(value: Any) -> str:
    text = _display_value(value)
    if text == "-":
        return text
    if any(marker in text for marker in ("存续", "在营", "开业", "正常")):
        return _badge(text, "badge-green")
    if any(marker in text for marker in ("注销", "吊销", "撤销", "异常", "失信")):
        return _badge(text, "badge-red")
    return _badge(text, "badge-orange")


def _ratio_numeric(value: Any) -> float | None:
    if value in (None, ""):
        return None
    text = str(value).strip().replace(",", "")
    match = re.search(r"-?\d+(?:\.\d+)?", text)
    if not match:
        return None
    number = float(match.group(0))
    if "%" in text:
        return number
    if 0 <= number <= 1:
        return number * 100
    return number


def _format_ratio(value: Any) -> str:
    if value in (None, ""):
        return ""
    text = str(value).strip()
    if "%" in text:
        return text
    numeric = _ratio_numeric(text)
    if numeric is None or numeric <= 0:
        return text
    return f"{numeric:g}%"


def _detail_partners(detail: dict[str, Any]) -> list[dict[str, Any]]:
    partners = detail.get("partners")
    if not isinstance(partners, list):
        partners = _find_key_recursive(detail, ("partners", "shareholders", "shareholderList", "partnerList"))
    if not isinstance(partners, list):
        return []
    return [item for item in partners if isinstance(item, dict)]


def _partner_value(partner: dict[str, Any], key: str) -> Any:
    if key == "stock_percent":
        return _format_ratio(partner.get(key))
    return partner.get(key)


def _partner_rows(detail: dict[str, Any]) -> list[list[Any]]:
    return [
        [index if key == "__index" else _partner_value(partner, key) for _, key in PARTNER_TABLE_FIELDS]
        for index, partner in enumerate(_detail_partners(detail), start=1)
    ]


def _partner_item_rows(detail: dict[str, Any], items_key: str, fields: list[tuple[str, str]]) -> list[list[Any]]:
    rows: list[list[Any]] = []
    row_index = 1
    for partner in _detail_partners(detail):
        items = partner.get(items_key)
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict):
                continue
            row = []
            for _, key in fields:
                if key == "__index":
                    row.append(row_index)
                elif key == "partner_name":
                    row.append(partner.get("name"))
                else:
                    row.append(item.get(key))
            rows.append(row)
            row_index += 1
    return rows


def _partner_ratio_bars(detail: dict[str, Any]) -> str:
    rows = [item for item in _detail_partners(detail) if item.get("name")]
    if not rows:
        return ""
    bars = []
    for partner in rows:
        numeric = _ratio_numeric(partner.get("stock_percent"))
        width = max(0.0, min(float(numeric or 0), 100.0))
        label = _format_ratio(partner.get("stock_percent")) or "比例未披露"
        bars.append(
            '<div class="bar-container">'
            f'<div class="bar-label">{_html_escape(partner.get("name"))}</div>'
            '<div class="bar-track">'
            f'<div class="bar-fill" style="width:{width:g}%; background:#2d6a9f;">{_html_escape(label)}</div>'
            '</div></div>'
        )
    return f'<h3>股东出资比例</h3><div class="shareholder-chart">{"".join(bars)}</div>'


def _branch_rows(detail: dict[str, Any]) -> list[list[Any]]:
    branches = detail.get("branches")
    if not isinstance(branches, list):
        branches = _find_key_recursive(detail, ("branches", "branchList"))
    if not isinstance(branches, list):
        return []
    return [[index if key == "__index" else branch.get(key) for _, key in BRANCH_TABLE_FIELDS] for index, branch in enumerate([item for item in branches if isinstance(item, dict)], start=1)]


def _detail_employees(detail: dict[str, Any]) -> list[dict[str, Any]]:
    employees = None
    for key in EMPLOYEE_BLOCK_KEYS:
        value = detail.get(key)
        if isinstance(value, list):
            employees = value
            break
    if not isinstance(employees, list):
        employees = _find_key_recursive(detail, EMPLOYEE_BLOCK_KEYS)
    if not isinstance(employees, list):
        return []
    return [item for item in employees if isinstance(item, dict)]


def _pick_direct_first(value: dict[str, Any], keys: tuple[str, ...]) -> Any:
    for key in keys:
        if key in value and value[key] not in (None, ""):
            return value[key]
    return None


def _employee_groups(detail: dict[str, Any]) -> list[tuple[str, list[Any]]]:
    groups: dict[str, list[Any]] = {}
    order: list[str] = []
    for employee in _detail_employees(detail):
        title = str(_pick_direct_first(employee, EMPLOYEE_TITLE_KEYS) or "职务未披露").strip() or "职务未披露"
        name = _pick_direct_first(employee, EMPLOYEE_NAME_KEYS)
        if name in (None, ""):
            continue
        if title not in groups:
            groups[title] = []
            order.append(title)
        groups[title].append(name)
    return [(title, groups[title]) for title in order]


def _branch_personnel_section(detail: dict[str, Any]) -> str:
    branch_rows = _branch_rows(detail)
    branch_body = _table([label for label, _ in BRANCH_TABLE_FIELDS], branch_rows)
    employee_groups = _employee_groups(detail)
    if employee_groups:
        cards = []
        for title, names in employee_groups:
            tags = "".join(_tag(name) for name in names)
            cards.append(
                '<div class="personnel-group">'
                f'<div class="personnel-title">{_html_escape(title)}<span>{len(names)}人</span></div>'
                f'<div class="personnel-tags">{tags}</div>'
                '</div>'
            )
        personnel_body = f'<div class="personnel-grid">{"".join(cards)}</div>'
    else:
        personnel_body = '<div class="note">未找到主要人员明细。</div>'
    return f'<h3>分支机构</h3>{branch_body}<h3>主要人员</h3>{personnel_body}'


def _latest_websites(detail: dict[str, Any], limit: int = 5) -> list[dict[str, Any]]:
    websites = detail.get("websites")
    if not isinstance(websites, list):
        return []
    rows = [row for row in websites if isinstance(row, dict) and str(row.get("web_url") or "").strip()]
    return rows[:limit]


def _website_section(detail: dict[str, Any]) -> str:
    websites = _latest_websites(detail)
    if not websites:
        return ""
    links = []
    for row in websites:
        url = str(row.get("web_url") or "").strip()
        if not url:
            continue
        href = url if re.match(r"^[a-z][a-z0-9+.-]*://", url, flags=re.IGNORECASE) else f"https://{url}"
        name = str(row.get("web_name") or "").strip()
        title = name if name and name != "-" else url
        links.append(
            '<a class="website-chip" '
            f'href="{html.escape(href, quote=True)}" target="_blank" rel="noopener noreferrer">'
            f'<b>{_html_escape(title)}</b><span class="website-url">{_html_escape(url)}</span></a>'
        )
    return f'<div class="website-block"><div class="website-title">相关网站</div><div class="website-list">{"".join(links)}</div></div>' if links else ""


def _credit_payload(data: Any) -> dict[str, Any]:
    if isinstance(data, dict):
        if isinstance(data.get("data"), dict):
            return data["data"]
        if isinstance(data.get("result"), dict):
            return data["result"]
        return data
    return {}


def _response_success(payload: dict[str, Any]) -> bool:
    status = payload.get("responseStatus")
    if isinstance(status, dict) and status.get("success") is False:
        return False
    return not (isinstance(status, dict) and status.get("errorCode") == 1)


def _latest_by_key(rows: list[dict[str, Any]], key: str) -> dict[str, Any] | None:
    valid = [row for row in rows if isinstance(row, dict)]
    return max(valid, key=lambda row: str(row.get(key) or "")) if valid else None


def _format_epoch_millis(value: Any) -> str:
    if value in (None, ""):
        return "-"
    try:
        number = int(value)
    except (TypeError, ValueError):
        return _display_value(value)
    return datetime.fromtimestamp(number / 1000).strftime("%Y-%m-%d") if number > 0 else "-"


def _credit_score_record(data: Any) -> dict[str, Any] | None:
    payload = _credit_payload(data)
    if not _response_success(payload):
        return None
    rows = payload.get("creditScore")
    return _latest_by_key([item for item in rows if isinstance(item, dict)], "row_update_time") if isinstance(rows, list) else None


def _credit_rating_record(data: Any) -> dict[str, Any] | None:
    payload = _credit_payload(data)
    if not _response_success(payload):
        return None
    rating_payload = payload.get("entCreditRating")
    if not isinstance(rating_payload, dict):
        return None
    rows = rating_payload.get("data")
    return _latest_by_key([item for item in rows if isinstance(item, dict)], "noticedate") if isinstance(rows, list) else None


def _credit_fact(label: str, value: Any) -> str:
    return f'<div class="credit-fact"><span>{html.escape(label)}</span><b>{_html_escape(value)}</b></div>'


def _credit_panel(panel_class: str, title: str, body: str) -> str:
    return f'<div class="credit-panel {html.escape(panel_class)}"><div class="credit-panel-head"><h3>{html.escape(title)}</h3></div>{body}</div>'


def _credit_score_panel(data: Any) -> str:
    record = _credit_score_record(data)
    if not record:
        return _credit_panel("credit-score-panel", "启信分", '<div class="note">未找到启信分结果。</div>')
    lower = record.get("score_level_lower")
    upper = record.get("score_level_upper")
    level = record.get("score_level")
    level_range = f"{lower}-{upper}" if lower not in (None, "") and upper not in (None, "") else ""
    level_label = f"{level}（{level_range}）" if level and level_range else level
    facts = "".join([
        _credit_fact("企业名称", record.get("name")),
        _credit_fact("更新时间", _format_epoch_millis(record.get("row_update_time"))),
    ])
    description = record.get("score_level_description")
    description_html = f'<div class="note"><b>等级说明：</b>{_html_escape(description)}</div>' if description else ""
    body = (
        '<div class="credit-hero">'
        f'<div class="credit-score-num">{_html_escape(record.get("score"))}</div>'
        f'<div class="credit-score-level">{_html_escape(level_label)}</div>'
        '</div>'
        f'<div class="credit-facts">{facts}</div>{description_html}'
    )
    return _credit_panel("credit-score-panel", "启信分", body)


def _credit_rating_panel(data: Any) -> str:
    record = _credit_rating_record(data)
    if not record:
        return _credit_panel("credit-rating-panel", "主体信用评级", '<div class="note">未找到评级结果。</div>')
    facts = "".join([
        _credit_fact("企业名称", record.get("name")),
        _credit_fact("评级机构", record.get("creditname")),
        _credit_fact("评级日期", record.get("ratingdate")),
        _credit_fact("评级类型", record.get("ratetype")),
        _credit_fact("评级展望", record.get("ratefwd")),
    ])
    body = (
        '<div class="credit-hero">'
        f'<div class="credit-rating-num">{_html_escape(record.get("rating"))}</div>'
        f'<div class="credit-rating-date">公告日期 {_html_escape(record.get("noticedate"))}</div>'
        '</div>'
        f'<div class="credit-facts">{facts}</div>'
    )
    return _credit_panel("credit-rating-panel", "主体信用评级", body)


def _detail_sections(detail_data: Any) -> list[str]:
    detail = _detail_payload(detail_data)
    base_items = []
    for label, key in DETAIL_BASE_FIELDS:
        value = _detail_value(detail, key)
        if key in ("status", "new_status"):
            base_items.append(f'<div class="item"><span class="label">{html.escape(label)}</span><span class="value">{_status_badge(value)}</span></div>')
        else:
            base_items.append(_item(label, value))
    scope = f'<div class="note"><b>经营范围：</b>{_html_escape(detail.get("scope"))}</div>'
    shareholder_body = (
        "<h3>股东列表</h3>"
        f"{_table([label for label, _ in PARTNER_TABLE_FIELDS], _partner_rows(detail))}"
        f"{_partner_ratio_bars(detail)}"
        "<h3>认缴出资明细</h3>"
        f"{_table([label for label, _ in PARTNER_SHOULD_CAPI_FIELDS], _partner_item_rows(detail, 'should_capi_items', PARTNER_SHOULD_CAPI_FIELDS))}"
        "<h3>实缴出资明细</h3>"
        f"{_table([label for label, _ in PARTNER_REAL_CAPI_FIELDS], _partner_item_rows(detail, 'real_capi_items', PARTNER_REAL_CAPI_FIELDS))}"
    )
    return [
        _section("一、工商基础信息", f'<div class="info-grid">{"".join(base_items)}</div>{scope}{_website_section(detail)}'),
        _section("二、股东信息", shareholder_body),
        _section("三、分支机构与主要人员", _branch_personnel_section(detail)),
    ]


def _credit_sections(score_data: Any | None = None, rating_data: Any | None = None, caveats: list[str] | None = None) -> list[str]:
    note = "" if not caveats else f'<div class="note">信用信息说明：{_html_escape("；".join(caveats))}</div>'
    body = note + '<div class="credit-layout">' + _credit_score_panel(score_data) + _credit_rating_panel(rating_data) + '</div>'
    return [_section("四、信用情况", body)]


def render_enterprise_report_html(
    *,
    name: str,
    mode: str,
    detail_data: Any | None = None,
    credit_score_data: Any | None = None,
    credit_rating_data: Any | None = None,
    credit_caveats: list[str] | None = None,
) -> str:
    detail = _detail_payload(detail_data)
    company_name = _company_name_from_detail(detail_data, name) if detail_data is not None else name
    subtitle_parts = []
    credit_no = detail.get("credit_no") if detail_data is not None else None
    status = detail.get("status") or detail.get("new_status") if detail_data is not None else None
    if credit_no:
        subtitle_parts.append(f"统一社会信用代码：{credit_no}")
    if status:
        subtitle_parts.append(f"登记状态：{status}")
    subtitle = " · ".join(subtitle_parts) or "企业信息报告"

    sections: list[str] = []
    if detail_data is not None:
        sections.extend(_detail_sections(detail_data))
    if mode in ("detail", "credit") or credit_score_data is not None or credit_rating_data is not None:
        sections.extend(_credit_sections(credit_score_data, credit_rating_data, credit_caveats))
    if not sections:
        sections.append(_section("接口返回", f'<pre class="raw-block">{_html_escape({})}</pre>'))

    body = _report_template()
    body = body.replace("{{REPORT_TITLE}}", _html_escape(company_name))
    body = body.replace("{{REPORT_SUBTITLE}}", _html_escape(subtitle))
    body = body.replace("{{SECTIONS}}", "\n\n  ".join(sections))
    body = body.replace("{{GENERATED_AT}}", _html_escape(get_current_datetime()))
    return "\n".join([
        "<!DOCTYPE html>",
        '<html lang="zh-CN">',
        "<head>",
        '<meta charset="UTF-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
        f"<title>{_html_escape(company_name)} — 企业信息报告</title>",
        "<style>",
        _report_style(),
        "</style>",
        "</head>",
        "<body>",
        body,
        "</body>",
        "</html>",
    ])


def _report_output_name(name: str, mode: str) -> str:
    suffix = "企业信息报告" if mode == "detail" else "信用报告"
    return f"{_safe_filename(name)}_{suffix}.html"


def write_enterprise_report_html(
    *,
    name: str,
    mode: str,
    detail_data: Any | None = None,
    credit_score_data: Any | None = None,
    credit_rating_data: Any | None = None,
    credit_caveats: list[str] | None = None,
) -> Path:
    path = resolve_output_path(_report_output_name(name, mode))
    path.write_text(
        render_enterprise_report_html(
            name=name,
            mode=mode,
            detail_data=detail_data,
            credit_score_data=credit_score_data,
            credit_rating_data=credit_rating_data,
            credit_caveats=credit_caveats,
        ),
        encoding="utf-8",
    )
    return path

