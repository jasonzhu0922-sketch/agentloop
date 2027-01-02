from __future__ import annotations

import html
import os
import re
from pathlib import Path
from typing import Any, Callable

from enterprise_runtime import get_current_datetime, resolve_output_path

SCRIPT_DIR = Path(__file__).resolve().parent
SKILL_PACKAGE_DIR = Path(os.environ.get("SKILL_PACKAGE_DIR") or SCRIPT_DIR.parent).resolve()
REPORT_BODY_FILE = "enterprise_report_body_template.html"
REPORT_STYLE_FILE = "enterprise_report_style.css"
PAGE_SIZE = 20
MAX_INVESTMENTS = 100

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


def _read_first_existing(paths: tuple[Path, ...], label: str) -> str:
    for path in paths:
        if path.exists() and path.is_file():
            return path.read_text(encoding="utf-8")
    searched = ", ".join(str(path) for path in paths)
    raise FileNotFoundError(f"missing investments report {label}; searched: {searched}")


def _report_template() -> str:
    return _read_first_existing(REPORT_BODY_PATH_CANDIDATES, "body html")


def _report_style() -> str:
    return _read_first_existing(REPORT_STYLE_PATH_CANDIDATES, "style css")


def _display_value(value: Any) -> str:
    return "-" if value in (None, "") else str(value)


def _html_escape(value: Any) -> str:
    return html.escape(_display_value(value), quote=True)


def _safe_filename(value: str) -> str:
    sanitized = re.sub(r"[\\/:*?\"<>|\s]+", "_", value.strip())
    return sanitized.strip("._") or "企业"


def _section(title: str, body: str) -> str:
    return f'<div class="section"><h2>{html.escape(title)}</h2>{body}</div>'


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


def _count_investment_statuses(investments: list[Any]) -> tuple[int, int]:
    active = closed = 0
    for item in investments:
        if not isinstance(item, dict):
            continue
        status = _display_value(item.get("invest_status"))
        if any(marker in status for marker in ("存续", "在营", "开业", "正常", "在业")):
            active += 1
        elif any(marker in status for marker in ("注销", "吊销", "撤销", "异常", "失信")):
            closed += 1
    return active, closed


class SafeHtml(str):
    pass


def _table(headers: list[str], rows: list[list[Any]]) -> str:
    if not rows:
        return '<div class="note">未找到对外投资明细。</div>'
    head = "".join(f"<th>{html.escape(header)}</th>" for header in headers)
    body_rows = []
    for row_index, row in enumerate(rows):
        cells = "".join(f"<td>{cell if isinstance(cell, SafeHtml) else _html_escape(cell)}</td>" for cell in row)
        page = row_index // PAGE_SIZE
        body_rows.append(f'<tr data-investment-row="1" data-page="{page}">{cells}</tr>')
    total_pages = (len(rows) + PAGE_SIZE - 1) // PAGE_SIZE
    pager = ""
    if total_pages > 1:
        buttons = "".join(
            f'<button type="button" class="pager-btn" data-page="{page}">{page + 1}</button>'
            for page in range(total_pages)
        )
        pager = (
            '<div class="investment-pager" data-investment-pager="1">'
            '<button type="button" class="pager-btn pager-prev" data-action="prev">上一页</button>'
            f'{buttons}'
            '<button type="button" class="pager-btn pager-next" data-action="next">下一页</button>'
            f'<span class="pager-summary">每页 {PAGE_SIZE} 条，共 {len(rows)} 条</span>'
            '</div>'
        )
    return f'<div class="table-wrap compact-table investments-table"><table><thead><tr>{head}</tr></thead><tbody>{"".join(body_rows)}</tbody></table></div>{pager}'


def _investments_html_style() -> str:
    return """
.investment-pager { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:12px; }
.pager-btn { border:1px solid #d9e2ec; background:#fff; color:#1a3a5c; border-radius:8px; padding:6px 10px; cursor:pointer; font-weight:600; }
.pager-btn:hover { background:#eef5ff; }
.pager-btn.is-active { background:#2d6a9f; color:#fff; border-color:#2d6a9f; }
.pager-btn:disabled { opacity:.45; cursor:not-allowed; }
.pager-summary { color:#7f8c8d; font-size:12px; margin-left:4px; }
""".strip()


def _investments_html_script() -> str:
    return """
(function(){
  const rows = Array.from(document.querySelectorAll('[data-investment-row]'));
  const pager = document.querySelector('[data-investment-pager]');
  if (!rows.length || !pager) return;
  const pageButtons = Array.from(pager.querySelectorAll('[data-page]'));
  const prev = pager.querySelector('[data-action="prev"]');
  const next = pager.querySelector('[data-action="next"]');
  const totalPages = pageButtons.length;
  let currentPage = 0;
  function showPage(page){
    currentPage = Math.max(0, Math.min(page, totalPages - 1));
    rows.forEach(row => { row.style.display = Number(row.dataset.page) === currentPage ? '' : 'none'; });
    pageButtons.forEach(btn => btn.classList.toggle('is-active', Number(btn.dataset.page) === currentPage));
    if (prev) prev.disabled = currentPage === 0;
    if (next) next.disabled = currentPage === totalPages - 1;
  }
  pageButtons.forEach(btn => btn.addEventListener('click', () => showPage(Number(btn.dataset.page))));
  if (prev) prev.addEventListener('click', () => showPage(currentPage - 1));
  if (next) next.addEventListener('click', () => showPage(currentPage + 1));
  showPage(0);
})();
""".strip()


def _investments_payload(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("investments"), dict):
        return value["investments"]
    return value if isinstance(value, dict) else {}


def _investment_rows(payload: dict[str, Any]) -> list[dict[str, Any]]:
    data = payload.get("data")
    return [item for item in data if isinstance(item, dict)] if isinstance(data, list) else []


def _investment_count(payload: dict[str, Any]) -> int | None:
    count = payload.get("count")
    try:
        return int(count)
    except (TypeError, ValueError):
        return None


def fetch_investments(
    name: str,
    call_source: Callable[[str, dict[str, Any]], dict[str, Any]],
    unwrap_response: Callable[[Any], Any],
) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    offsets: list[int] = []
    total_count: int | None = None

    max_pages = MAX_INVESTMENTS // PAGE_SIZE
    for offset in range(max_pages):
        page = unwrap_response(call_source("investments", {"busiName": name, "offset": offset}))
        payload = _investments_payload(page)
        page_rows = _investment_rows(payload)
        offsets.append(offset)
        if total_count is None:
            total_count = _investment_count(payload)
        rows.extend(page_rows)
        if not page_rows:
            break
        if total_count is not None and len(rows) >= total_count:
            break
        if len(rows) >= MAX_INVESTMENTS:
            break

    rows = rows[:MAX_INVESTMENTS]
    truncated = total_count is not None and total_count > len(rows)
    return {
        "query_name": name,
        "source_operations": ["investments"],
        "total_count": total_count,
        "fetched_count": len(rows),
        "page_size": PAGE_SIZE,
        "max_fetch_count": MAX_INVESTMENTS,
        "offsets": offsets,
        "truncated": truncated,
        "investments": rows,
    }


def render_investments_report_html(*, name: str, data: dict[str, Any]) -> str:
    rows = []
    for index, item in enumerate(data.get("investments") or [], start=1):
        if not isinstance(item, dict):
            continue
        rows.append([
            index,
            item.get("invest_name"),
            SafeHtml(_status_badge(item.get("invest_status"))),
            item.get("invest_oper_name"),
            item.get("invest_regist_capi"),
            item.get("invest_start_date"),
        ])

    total_count = data.get("total_count")
    fetched_count = data.get("fetched_count")
    truncated = data.get("truncated")
    enterprise_count = total_count if total_count is not None else fetched_count
    active_count, closed_count = _count_investment_statuses(data.get("investments") or [])
    stat_html = (
        '<div class="stat-row">'
        f'<div class="stat-card"><div class="num">{_html_escape(enterprise_count)}</div><div class="label">对外投资企业</div></div>'
        f'<div class="stat-card"><div class="num">{_html_escape(active_count)}</div><div class="label">存续 / 在营</div></div>'
        f'<div class="stat-card"><div class="num">{_html_escape(closed_count)}</div><div class="label">注销 / 吊销</div></div>'
        '</div>'
    )
    notice = ""
    if truncated:
        notice = f'<div class="note">对外投资企业共 {_html_escape(total_count)} 家，本报告仅展示前 {MAX_INVESTMENTS} 家。</div>'
    table = _table(["序号", "被投资企业", "经营状态", "法定代表人", "注册资本", "成立日期"], rows)
    sections = [_section("一、对外投资概览", stat_html + notice), _section("二、对外投资明细", table)]

    body = _report_template()
    body = body.replace("{{REPORT_TITLE}}", _html_escape(f"{name} 对外投资"))
    body = body.replace("{{REPORT_SUBTITLE}}", "被投资企业的经营状态、法定代表人、注册资本与成立日期")
    body = body.replace("{{SECTIONS}}", "\n\n  ".join(sections))
    body = body.replace("{{GENERATED_AT}}", _html_escape(get_current_datetime()))
    return "\n".join([
        "<!DOCTYPE html>",
        '<html lang="zh-CN">',
        "<head>",
        '<meta charset="UTF-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
        f"<title>{_html_escape(name)} — 对外投资报告</title>",
        "<style>",
        _report_style(),
        _investments_html_style(),
        "</style>",
        "</head>",
        "<body>",
        body,
        "<script>",
        _investments_html_script(),
        "</script>",
        "</body>",
        "</html>",
    ])


def write_investments_report_html(*, name: str, data: dict[str, Any]) -> Path:
    path = resolve_output_path(f"{_safe_filename(name)}_对外投资报告.html")
    path.write_text(render_investments_report_html(name=name, data=data), encoding="utf-8")
    return path
