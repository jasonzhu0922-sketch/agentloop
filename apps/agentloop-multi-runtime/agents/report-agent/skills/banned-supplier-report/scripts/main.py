#!/usr/bin/env python
"""禁入供应商结算管理提示 CLI 入口。"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_DIR))

from scripts.banned_supplier_settlement.batch import (  # noqa: E402
    account_workdir_name, batch_insights_filename, generate_banned_batch,
)
from scripts.banned_supplier_settlement.json_inputs import (  # noqa: E402
    materialize_manifest, normalize_input_argument, normalize_json_to_csv,
)
from scripts.banned_supplier_settlement.pipeline import generate_report  # noqa: E402
from scripts.reporting.periods import resolve_period_range  # noqa: E402
from scripts.reporting.csv_io import open_csv_text  # noqa: E402
from scripts.reporting.sandbox_paths import (  # noqa: E402
    runtime_output_path,
    upload_input_path,
)
from scripts.abbr import match_company  # noqa: E402


def _periods_from_query(query: str) -> tuple[str, str]:
    periods = re.findall(r"(?<!\d)(20\d{4})(?!\d)", query or "")
    if len(periods) == 1:
        return periods[0], periods[0]
    if len(periods) >= 2:
        return periods[0], periods[-1]
    match = re.search(r"(20\d{2})年([1-9]|1[0-2])月", query or "")
    if match:
        period = f"{match.group(1)}{int(match.group(2)):02d}"
        return period, period
    return "", ""


def _resolve_company_code(parser: argparse.ArgumentParser, args) -> None:
    for source, query in (("query", args.query), ("name", args.company_name)):
        if not query:
            continue
        abbr_match, abbr_candidates = match_company(query)
        if abbr_match is not None:
            if not args.company_code:
                args.company_code = abbr_match.code
            print(
                f"[解析] 公司简称匹配: {abbr_match.code} {abbr_match.name} "
                f"(关键词: {abbr_match.keyword})"
            )
        elif abbr_candidates and not str(args.company_code or "").strip():
            print("[解析] 公司简称匹配到多个候选：")
            for candidate in abbr_candidates:
                print(
                    f"  {candidate.code} {candidate.name} "
                    f"(关键词: {candidate.keyword})"
                )
            if source == "name":
                parser.error("公司名称匹配到多个公司；请补充 --company-code")
            parser.error("查询中的公司简称匹配到多个公司；请补充 --company-code")
        elif source == "name" and not str(args.company_code or "").strip():
            parser.error("未在 assets/abbr.xlsx 中匹配到该公司；请补充 --company-code")


def run_single(period_start: str, period_end: str, args) -> None:
    company_code = str(args.company_code or "").strip()
    if not company_code:
        raise ValueError("生成单报告必须提供 --company-code")
    output_dir = (
        runtime_output_path(path=args.output_dir) if args.output_dir
        else runtime_output_path(
            "banned_supplier", account_workdir_name(
                company_code, period_start, period_end)))

    def input_or_fetch_path(argument, filename, json_arguments, label):
        if json_arguments:
            return normalize_input_argument(
                argument, json_arguments, output_dir / filename, label)
        if not argument:
            return output_dir / filename
        return normalize_input_argument(
            argument, json_arguments, output_dir / filename, label)

    data1_path = input_or_fetch_path(
        args.data1, "data1.csv", args.data1_json, "data1")
    data2_path = input_or_fetch_path(
        args.data2, "data2.csv", args.data2_json, "data2")
    data4_path = input_or_fetch_path(
        args.data4, "data4.csv", args.data4_json, "data4")
    data5_path = input_or_fetch_path(
        args.data5, "data5.csv", args.data5_json, "data5")
    offline = args.skip_fetch or bool(
        args.data1 or args.data2 or args.data4
        or args.data5
        or args.data1_json or args.data2_json or args.data4_json
        or args.data5_json)
    result = generate_report(
        data1_path, data2_path, period_start, period_end, output_dir,
        SKILL_DIR / "assets/templates/banned_supplier_settlement.md",
        force=args.force, company_code=company_code, skip_fetch=offline,
        data4_path=data4_path, data5_path=data5_path,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    delivery_zip = (result.get("outputs") or {}).get("delivery_zip")
    if delivery_zip:
        print("[交付] ZIP 已生成；必须交付该 ZIP")
        print(f"OUTPUT_FILE:{delivery_zip}")
    if result["status"] == "failed":
        sys.exit(1)


def run_batch(period_start: str, period_end: str, args) -> None:
    base_dir = (
        runtime_output_path(path=args.base_dir) if args.base_dir
        else runtime_output_path(
            "banned_supplier", "batch", f"{period_start}_{period_end}"))
    if args.input_manifest:
        accounts_path, materialized = materialize_manifest(
            args.input_manifest, base_dir, period_start, period_end)
        print("[禁入供应商批量] manifest JSON 已转换为离线 CSV")
        for path in materialized:
            print(f"  - {path}")
        args.accounts = str(accounts_path)
    elif args.accounts_json:
        accounts_path = normalize_json_to_csv(
            args.accounts_json, base_dir / "accounts.csv", "accounts")
        args.accounts = str(accounts_path)
    if args.accounts:
        accounts = []
        with open_csv_text(upload_input_path(args.accounts)) as handle:
            import csv
            for row in csv.DictReader(handle):
                code = str(
                    row.get("company_code")
                    or row.get("COMPANY_CODE")
                    or row.get("companyCode")
                    or ""
                ).strip()
                if not code:
                    management_code = str(
                        row.get("SECOND_INNER_CODE_GL")
                        or row.get("COMPANY_INNER_CODE")
                        or row.get("companyInnerCode")
                        or ""
                    ).strip()
                    if management_code:
                        raise ValueError(
                            "账套清单仅提供管理合并编码 "
                            f"{management_code}，不能直接作为报告 companyCode；"
                            "请提供报支公司 COMPANY_CODE，或先建立明确的代码映射"
                        )
                if code:
                    accounts.append({
                        "company_code": code,
                        "company_name": str(
                            row.get("company_name")
                            or row.get("companyInnerName")
                            or row.get("SECOND_INNER_NAME_GL")
                            or row.get("COMPANY_INNER_CODE_CN")
                            or row.get("COMPANY_INNER_CODE_CNSHORT")
                            or row.get("COMPANY_CODE_CN")
                            or ""
                        ).strip(),
                    })
    else:
        raise ValueError(
            "批量生成必须提供 --accounts-csv、--accounts-json 或 --input-manifest；"
            "请先通过 report-eplat-connector.ctool 获取 JR_RPT03 公司清单并保存为 JSON"
        )

    if args.skip_fetch and not args.dry_run:
        missing = []
        for account in accounts:
            workdir = base_dir / account_workdir_name(
                account["company_code"], period_start, period_end)
            for name in ("data1.csv", "data2.csv", "data4.csv", "data5.csv"):
                path = workdir / name
                if not path.is_file():
                    missing.append(str(path))
        if missing:
            raise FileNotFoundError(
                "离线批量生成前需先取齐所有公司数据；缺失: "
                + ", ".join(missing[:10])
                + (" ..." if len(missing) > 10 else "")
            )

    results = generate_banned_batch(
        accounts, period_start, period_end, base_dir,
        workers=args.workers, retries=args.retry,
        skip_fetch=args.skip_fetch or bool(args.accounts),
        force=args.force, dry_run=args.dry_run, limit=args.limit,
        insights_only=args.insights_only,
    )
    if args.dry_run:
        for result in results:
            print(json.dumps(result, ensure_ascii=False))
        return
    success = sum(result["status"] == "success" for result in results)
    skipped = sum(result["status"] == "skipped" for result in results)
    failed = len(results) - success - skipped
    print(f"[禁入供应商批量] 完成：成功 {success} / 跳过 {skipped} / 失败 {failed}")
    print(f"汇总: {base_dir / 'summary.csv'}")
    batch_insights_path = base_dir / batch_insights_filename(period_start, period_end)
    print(f"批量洞察: {batch_insights_path}")
    delivery_zip = next((
        str(result.get("delivery_zip") or "")
        for result in results
        if result.get("delivery_zip")
    ), "")
    if delivery_zip:
        print("[交付] ZIP 已生成；必须交付该 ZIP")
        print(f"OUTPUT_FILE:{delivery_zip}")
    else:
        print(f"OUTPUT_FILE:{batch_insights_path}")
    if failed:
        sys.exit(1)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="生成《关于加强禁入供应商结算管理的提示》", allow_abbrev=False)
    parser.add_argument("--query", help="自然语言查询；仅作期间兜底解析")
    parser.add_argument(
        "--company-code",
        help="公司/板块内部代码；单报告必填，批量时可传逗号分隔清单过滤；缺省为批量")
    parser.add_argument(
        "--company-name",
        help="公司全称或 assets/abbr.xlsx 中的简称；唯一命中时解析为公司代码")
    parser.add_argument("--period-start", help="统计起始期间 YYYYMM，如 202601")
    parser.add_argument("--period-end", help="统计截止期间 YYYYMM，如 202603")
    parser.add_argument("--data1", help="报支拦截明细 CSV 短名；缺省使用报告目录 data1.csv")
    parser.add_argument("--data2", help="报支流程动作明细 CSV 短名；缺省使用报告目录 data2.csv")
    parser.add_argument(
        "--data4", help="智能审单附件上传记录 CSV 短名；缺省使用报告目录 data4.csv")
    parser.add_argument(
        "--data5", help="智能审单标记 CSV 短名；缺省使用报告目录 data5.csv")
    parser.add_argument(
        "--data1-json", action="append", dest="data1_json",
        help="报支拦截明细接口 JSON；可重复传入分页")
    parser.add_argument(
        "--data2-json", action="append", dest="data2_json",
        help="报支流程动作明细接口 JSON；可重复传入分页")
    parser.add_argument(
        "--data4-json", action="append", dest="data4_json",
        help="智能审单附件上传记录接口 JSON；可重复传入分页")
    parser.add_argument(
        "--data5-json", action="append", dest="data5_json",
        help="智能审单标记接口 JSON；可重复传入分页")
    parser.add_argument("--output-dir", help="单报告输出目录短名；沙盒内位于 RUNTIME_OUTPUT_PATH 下")
    parser.add_argument("--base-dir", help="批量输出根目录短名；沙盒内位于 RUNTIME_OUTPUT_PATH 下")
    parser.add_argument("--accounts-csv", "--accounts", dest="accounts",
                        help="批量：本地公司清单 CSV 短名；平台取数后必填")
    parser.add_argument(
        "--accounts-json", action="append", dest="accounts_json",
        help="批量：RPT03 公司清单接口 JSON；可重复传入分页")
    parser.add_argument(
        "--input-manifest", dest="input_manifest",
        help="批量：描述 accounts 与各公司 JSON 的 manifest")
    parser.add_argument(
        "--insights-only", action="store_true",
        help="仅生成批量洞察 JSON，不生成正文报告")
    parser.add_argument("--batch", action="store_true", help="批量生成报告")
    parser.add_argument("--workers", type=int, default=None,
                        help="批量进程数（默认 min(CPU 数, 公司数)）")
    parser.add_argument("--retry", type=int, default=3, help="批量失败重试次数")
    parser.add_argument("--limit", type=int, default=0, help="批量最多处理数量；0 表示全部")
    parser.add_argument("--force", action="store_true", help="强制重新生成")
    parser.add_argument("--skip-fetch", action="store_true", help="仅复用本地 CSV")
    parser.add_argument("--dry-run", action="store_true", help="批量仅预览")
    args = parser.parse_args()
    if (args.data1 or args.data2 or args.data4 or args.data5 or args.accounts
            or args.data1_json or args.data2_json or args.data4_json
            or args.data5_json or args.accounts_json or args.input_manifest):
        args.skip_fetch = True

    _resolve_company_code(parser, args)

    if not args.period_start or not args.period_end:
        query_start, query_end = _periods_from_query(args.query or "")
        args.period_start = args.period_start or query_start
        args.period_end = args.period_end or query_end
    if not args.period_start or not args.period_end:
        parser.error("必须提供 --period-start 和 --period-end，或在 --query 中包含期间")
    try:
        period_start, period_end = resolve_period_range(
            period_start=args.period_start, period_end=args.period_end)
    except ValueError as exc:
        parser.error(str(exc))

    # 唯一公司标识优先：即使用户同时表达洞察/统计意图，也默认生成单公司报告。
    # 显式 --batch 仍可把一个公司作为批量过滤条件执行。
    company_codes = [
        code.strip() for code in str(args.company_code or "").split(",")
        if code.strip()
    ]
    wants_batch = (
        args.batch
        or len(company_codes) > 1
        or (not company_codes and args.insights_only)
    )
    if not wants_batch:
        args.insights_only = False
    if wants_batch:
        run_batch(period_start, period_end, args)
    else:
        run_single(period_start, period_end, args)


if __name__ == "__main__":
    main()
