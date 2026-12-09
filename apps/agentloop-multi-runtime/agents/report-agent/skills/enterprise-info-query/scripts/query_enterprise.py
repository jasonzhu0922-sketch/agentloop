#!/usr/bin/env python3
"""Query enterprise information via enterprise-info connector."""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from connectors import call_connector
from enterprise_credit import query_credit as query_credit_module
from enterprise_financial import fetch_financial, write_financial_report_html
from enterprise_investments import fetch_investments, write_investments_report_html
from enterprise_runtime import resolve_output_path
from enterprise_report import write_enterprise_report_html
from upstream_equity_graph import write_upstream_stock_report_html

CONNECTOR_ID = "enterprise-info"


def unwrap_connector_response(result: Any) -> Any:
    return result.get("data", result) if isinstance(result, dict) else result


def call_enterprise_info(operation: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return call_connector(
        connector_id=CONNECTOR_ID,
        operation=operation,
        arguments=arguments,
        timeout=30,
    )


def query_search(name: str, match_type: str = "", region: str = "", offset: int = 0) -> dict[str, Any]:
    return call_enterprise_info(
        "search",
        {
            "busiName": name,
            "matchType": match_type,
            "region": region,
            "offset": offset,
        },
    )


def query_detail(name: str, match_type: str = "", region: str = "", offset: int = 0) -> dict[str, Any]:
    return call_enterprise_info(
        "detail",
        {
            "busiName": name,
            "offset": offset,
        },
    )


def query_credit(name: str) -> dict[str, Any]:
    return query_credit_module(name, call_enterprise_info, unwrap_connector_response)


def stock_report_payload(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("stockReport"), dict):
        return value["stockReport"]
    return value if isinstance(value, dict) else {}


def query_equity_graph(name: str, output: str | None = None) -> dict[str, Any]:
    stock_result = call_enterprise_info("stockReport", {"busiName": name, "offset": 0})
    stock_report = stock_report_payload(unwrap_connector_response(stock_result))
    html_path = write_upstream_stock_report_html(name=name, stock_report=stock_report, output=output)
    return {
        "query_name": name,
        "source_operations": ["stockReport"],
        "equity_graph_output": str(html_path.resolve()),
        "upstream_graph_output": str(html_path.resolve()),
        "upstream_summary": {
            "source_path": "stockReport.stock_holder_one..stock_holder_ten",
            "output_format": "html",
        },
        "limitations": [
            "股权穿透仅指上游股东穿透，不包含下游或对外投资。",
            "股权穿透图调用 stockReport，使用 stock_holder_one 至 stock_holder_ten 构图，输出 HTML。",
        ],
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Query enterprise information via enterprise-info connector.")
    parser.add_argument(
        "--mode",
        choices=["search", "detail", "credit", "equity-graph", "investments", "financial", "annual-report", "balance-sheet"],
        required=True,
        help="Query mode: search=fuzzy search, detail=enterprise detail HTML plus credit, credit=creditScore+entCreditRating, equity-graph=upstream shareholder stockReport HTML, investments=outbound investment HTML, financial=balance sheet + financial indicators HTML, annual-report=工商年报 only (not financial scope), balance-sheet=资产负债表 only.",
    )
    parser.add_argument("--busiName", dest="busi_name", required=True, help="Enterprise busiName. Use exact full name except search mode.")
    parser.add_argument("--match-type", default="", help="Search/detail match type filter.")
    parser.add_argument("--region", default="", help="Search/detail region filter.")
    parser.add_argument("--offset", type=int, default=0, help="Search/detail result offset.")
    parser.add_argument("--graph-output", help="Equity-graph HTML output path.")
    parser.add_argument("--output", help="Write result JSON to this file. Prints JSON to stdout when omitted.")
    return parser


def run(args: argparse.Namespace) -> Any:
    if args.mode == "search":
        payload = unwrap_connector_response(query_search(args.busi_name, args.match_type, args.region, args.offset))
        if isinstance(payload, dict) and isinstance(payload.get("advSearchNew"), dict):
            return payload["advSearchNew"]
        return payload
    if args.mode == "credit":
        data = query_credit(args.busi_name)
        report_path = write_enterprise_report_html(
            name=args.busi_name,
            mode="credit",
            credit_score_data=data["credit_score"],
            credit_rating_data=data["credit_rating"],
            credit_caveats=data.get("credit_caveats"),
        )
        return {**data, "html_report_output": str(report_path.resolve())}
    if args.mode == "equity-graph":
        return query_equity_graph(args.busi_name, args.graph_output)
    if args.mode == "investments":
        data = fetch_investments(args.busi_name, call_enterprise_info, unwrap_connector_response)
        report_path = write_investments_report_html(name=args.busi_name, data=data)
        return {**data, "html_report_output": str(report_path.resolve())}
    if args.mode in {"financial", "annual-report", "balance-sheet"}:
        include_annual = args.mode in {"annual-report"}
        include_balance = args.mode in {"financial", "balance-sheet"}
        include_ycw = args.mode == "financial"
        data = fetch_financial(args.busi_name, call_enterprise_info, unwrap_connector_response, include_annual=include_annual, include_balance=include_balance, include_ycw=include_ycw)
        report_path = write_financial_report_html(name=args.busi_name, data=data, include_annual=include_annual, include_balance=include_balance)
        return {**data, "html_report_output": str(report_path.resolve())}

    detail_data = unwrap_connector_response(query_detail(args.busi_name, args.match_type, args.region, args.offset))
    credit_data = query_credit(args.busi_name)
    report_path = write_enterprise_report_html(
        name=args.busi_name,
        mode="detail",
        detail_data=detail_data,
        credit_score_data=credit_data["credit_score"],
        credit_rating_data=credit_data["credit_rating"],
        credit_caveats=credit_data.get("credit_caveats"),
    )
    if not isinstance(detail_data, dict):
        return detail_data
    return {
        **detail_data,
        "source_operations": ["detail", *credit_data["source_operations"]],
        "credit_score": credit_data["credit_score"],
        "credit_rating": credit_data["credit_rating"],
        **({"credit_caveats": credit_data["credit_caveats"], "credit_errors": credit_data["credit_errors"]}
           if credit_data.get("credit_caveats") else {}),
        "html_report_output": str(report_path.resolve()),
    }


def write_or_print_result(data: Any, output: str | None) -> int:
    content = json.dumps(data, ensure_ascii=False, indent=2)
    if not output:
        print(content)
        return 0
    try:
        output_path = resolve_output_path(output)
        output_path.write_text(content + "\n", encoding="utf-8")
        print(str(output_path.resolve()))
        return 0
    except Exception as exc:
        print(f"ERROR: failed to write output: {exc}", file=sys.stderr)
        return 1


def main() -> int:
    parser = build_parser()
    args = parser.parse_args(sys.argv[1:])
    try:
        data = run(args)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return write_or_print_result(data, args.output)


if __name__ == "__main__":
    raise SystemExit(main())
