from __future__ import annotations

import html
import json
import os
import re
from pathlib import Path
from typing import Any

WRITE_ROOT_ENV_VARS = ("OUTPUT_DIR", "TEMP_DIR")
WRITE_ZONE_ENV_VARS = {
    "runtime_output": "OUTPUT_DIR",
    "sandbox_temp": "TEMP_DIR",
}
STOCK_REPORT_LEVEL_KEYS = (
    "stock_holder_one",
    "stock_holder_two",
    "stock_holder_three",
    "stock_holder_four",
    "stock_holder_five",
    "stock_holder_six",
    "stock_holder_seven",
    "stock_holder_eight",
    "stock_holder_nine",
    "stock_holder_ten",
)


def _resolve_output_path(path: str) -> Path:
    raw = str(path or "").strip()
    if not raw:
        raw = "enterprise_equity_graph.html"
    zone_match = re.match(r"^(runtime_output|sandbox_temp):(.*)$", raw)
    if zone_match:
        env_name = WRITE_ZONE_ENV_VARS[zone_match.group(1)]
        root = os.environ.get(env_name)
        if not root:
            raise ValueError(f"write zone {zone_match.group(1)} requires {env_name}")
        return (Path(root) / zone_match.group(2).lstrip("/")).resolve()
    output_path = Path(raw)
    if output_path.is_absolute():
        return output_path
    for env_name in WRITE_ROOT_ENV_VARS:
        root = os.environ.get(env_name)
        if root:
            return (Path(root) / output_path).resolve()
    return output_path.resolve()


def _safe_output_name(name: str) -> str:
    safe = re.sub(r'[\\/:*?"<>|\s]+', "_", str(name or "")).strip("_") or "enterprise"
    return f"{safe}_上游股权穿透图.html"


def _html_escape(value: Any) -> str:
    return html.escape(str(value or ""), quote=True)


def _normalize_match_text(value: Any) -> str:
    return re.sub(r"\s+", "", str(value or "").strip()).lower()


def _parse_stock_invest_path(value: Any) -> list[dict[str, str]]:
    text = str(value or "").strip()
    if not text:
        return []
    parts = [part.strip() for part in re.split(r"(?:——>|->|→)", text) if part.strip()]
    nodes: list[dict[str, str]] = []
    for part in parts:
        name = part
        percent = ""
        match = re.match(r"^(.*?)[（(]([^()（）]+%)[）)]$", part)
        if match:
            name = match.group(1).strip()
            percent = match.group(2).strip()
        nodes.append({"name": name, "percent": percent})
    return [node for node in nodes if node.get("name")]


def _stock_amount(holder: dict[str, Any]) -> str:
    amount = str(holder.get("amount") or "").strip()
    unit = str(holder.get("unit") or "").strip()
    return f"{amount}{unit}" if amount else ""


def build_upstream_stock_report_workbench_model(stock_report: dict[str, Any], fallback_name: str = "") -> dict[str, Any]:
    enterprise = stock_report.get("enterprise") if isinstance(stock_report.get("enterprise"), dict) else {}
    root_name = str(enterprise.get("name") or fallback_name or "目标企业").strip()
    nodes: dict[str, dict[str, Any]] = {}
    edges: dict[str, dict[str, Any]] = {}
    routes: list[dict[str, Any]] = []

    def ensure_node(name: str, level: int, **attrs: Any) -> dict[str, Any] | None:
        name = str(name or "").strip()
        if not name:
            return None
        node = nodes.setdefault(
            name,
            {
                "id": name,
                "name": name,
                "level": level,
                "levels": [],
                "_levelSet": set(),
                "appearances": 0,
                "isRoot": name == root_name,
                "isMain": False,
                "entType": "",
                "stockType": "",
                "summary": "",
                "creditNo": "",
                "status": "",
                "operator": "",
                "regCapital": "",
            },
        )
        node.setdefault("_levelSet", set()).add(level)
        node["levels"] = sorted(node["_levelSet"])
        node["level"] = max(node["levels"])
        node["appearances"] = int(node.get("appearances") or 0) + 1
        for key, value in attrs.items():
            if value not in (None, "", "-") and not node.get(key):
                node[key] = str(value)
        return node

    def add_edge(source: str, target: str, **attrs: Any) -> dict[str, Any] | None:
        source = str(source or "").strip()
        target = str(target or "").strip()
        if not source or not target or source == target:
            return None
        edge_id = f"{source}→{target}"
        edge = edges.setdefault(
            edge_id,
            {
                "id": edge_id,
                "source": source,
                "target": target,
                "percent": "",
                "amount": "",
                "investType": "",
                "routes": 0,
                "isMain": False,
                "pathRefs": [],
            },
        )
        edge["routes"] = int(edge.get("routes") or 0) + 1
        for key, value in attrs.items():
            if value in (None, "", "-"):
                continue
            if key == "pathRef":
                edge.setdefault("pathRefs", []).append(str(value))
            elif not edge.get(key):
                edge[key] = str(value)
        return edge

    ensure_node(
        root_name,
        0,
        entType=enterprise.get("econ_kind"),
        creditNo=enterprise.get("credit_no"),
        status=enterprise.get("status"),
        operator=enterprise.get("oper_name"),
        regCapital=enterprise.get("regist_capi"),
    )

    for level, level_key in enumerate(STOCK_REPORT_LEVEL_KEYS, start=1):
        rows = stock_report.get(level_key)
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict):
                continue
            chain = _parse_stock_invest_path(row.get("invest_path") or row.get("name"))
            if not chain:
                continue
            route_id = f"R{len(routes) + 1:02d}"
            routes.append(
                {
                    "id": route_id,
                    "level": level,
                    "anchor": row.get("name") or chain[0].get("name"),
                    "chain": chain,
                    "summary": row.get("summary_text") or "",
                }
            )
            chain_len = len(chain)
            row_name = str(row.get("name") or "").strip()
            for index, item in enumerate(chain):
                name = str(item.get("name") or "").strip()
                attrs: dict[str, Any] = {}
                if _normalize_match_text(name) == _normalize_match_text(row_name):
                    attrs = {"entType": row.get("ent_type"), "summary": row.get("summary_text")}
                ensure_node(name, chain_len - 1 - index, **attrs)
                if index < chain_len - 1:
                    add_edge(name, str(chain[index + 1].get("name") or ""), percent=item.get("percent"), pathRef=route_id)
            for holder in row.get("stock_holder") or []:
                if not isinstance(holder, dict):
                    continue
                holder_name = str(holder.get("name") or "").strip()
                if not holder_name:
                    continue
                ensure_node(holder_name, chain_len, stockType=holder.get("stock_type"))
                add_edge(
                    holder_name,
                    str(chain[0].get("name") or ""),
                    percent=holder.get("percent"),
                    amount=_stock_amount(holder),
                    investType=holder.get("invest_type"),
                    pathRef=route_id,
                )

    main_chain = _parse_stock_invest_path(stock_report.get("actual_invest_path"))
    main_names = [str(item.get("name") or "").strip() for item in main_chain if item.get("name")]
    for index, name in enumerate(main_names):
        node = ensure_node(name, len(main_names) - 1 - index)
        if node:
            node["isMain"] = True
        if index < len(main_names) - 1:
            edge = add_edge(name, main_names[index + 1], percent=main_chain[index].get("percent"))
            if edge:
                edge["isMain"] = True

    for node in nodes.values():
        node["levels"] = sorted(node.get("_levelSet") or set(node.get("levels") or []))
        node["levelText"] = "-" if not node["levels"] else "、".join(str(item) for item in node["levels"])
        node.pop("_levelSet", None)

    for edge in edges.values():
        edge["pathRefs"] = sorted(set(edge.get("pathRefs") or []))

    return {
        "company": root_name,
        "enterprise": enterprise,
        "actualPath": stock_report.get("actual_invest_path") or "",
        "mainNames": main_names,
        "nodes": list(nodes.values()),
        "edges": list(edges.values()),
        "routes": routes,
        "source": "stockReport.stock_holder_one..stock_holder_ten",
    }


TEMPLATE_PATH = Path(__file__).with_name('upstream_equity_graph_template.html')
_HTML_TEMPLATE_CACHE: str | None = None


def _load_html_template() -> str:
    global _HTML_TEMPLATE_CACHE
    if _HTML_TEMPLATE_CACHE is None:
        _HTML_TEMPLATE_CACHE = TEMPLATE_PATH.read_text(encoding='utf-8')
    return _HTML_TEMPLATE_CACHE


def render_upstream_stock_report_html(*, name: str, stock_report: dict[str, Any]) -> str:
    model = build_upstream_stock_report_workbench_model(stock_report, name)
    title = f"{model.get('company') or name}-股权穿透图"
    data_json = json.dumps(model, ensure_ascii=False).replace("</", "<\\/")
    return _load_html_template().replace("__TITLE__", _html_escape(title)).replace("__DATA__", data_json)


def write_upstream_stock_report_html(*, name: str, stock_report: dict[str, Any], output: str | None = None) -> Path:
    model = build_upstream_stock_report_workbench_model(stock_report, name)
    graph_name = str(model.get("company") or name)
    path = _resolve_output_path(output) if output else _resolve_output_path(_safe_output_name(graph_name))
    path.write_text(render_upstream_stock_report_html(name=name, stock_report=stock_report), encoding="utf-8")
    return path
