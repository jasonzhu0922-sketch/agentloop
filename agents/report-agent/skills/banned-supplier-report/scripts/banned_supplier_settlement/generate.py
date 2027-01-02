#!/usr/bin/env python
"""禁入供应商结算提示生成 CLI。"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))

from scripts.banned_supplier_settlement.batch import account_workdir_name
from scripts.banned_supplier_settlement.pipeline import generate_report
from scripts.reporting.periods import resolve_period_range
from scripts.reporting.sandbox_paths import (
    runtime_output_path,
    upload_input_path,
)


def main():
    skill_dir = Path(__file__).resolve().parents[2]
    default_template = skill_dir / "assets/templates/banned_supplier_settlement.md"
    ap = argparse.ArgumentParser(description="生成《关于加强禁入供应商结算管理的提示》", allow_abbrev=False)
    ap.add_argument("--company-code", required=True, help="公司/板块内部代码；data 缺失时用于 API 取数")
    ap.add_argument("--data1", default=None, help="报支拦截明细 CSV 短名；缺失时自动拉取")
    ap.add_argument("--data2", default=None, help="报支流程动作明细 CSV 短名；缺失时自动拉取")
    ap.add_argument(
        "--data4", default=None,
        help="智能审单附件上传记录 CSV 短名；缺失时自动拉取")
    ap.add_argument(
        "--data5", default=None,
        help="智能审单标记 CSV 短名；缺失时自动拉取")
    ap.add_argument("--period-start", default=None, help="统计起始期间 YYYYMM，如 202601")
    ap.add_argument("--period-end", default=None, help="统计截止期间 YYYYMM，如 202603")
    ap.add_argument("--output-dir", default=None,
                    help="输出目录短名；沙盒内位于 RUNTIME_OUTPUT_PATH 下")
    ap.add_argument("--template", default=str(default_template), help="报告模板短名")
    ap.add_argument("--force", action="store_true", help="覆盖已生成 DOCX")
    ap.add_argument(
        "--skip-fetch", action="store_true",
        help="只使用本地 data1/data2/data4/data5，缺失时不调用 API")
    args = ap.parse_args()

    if not args.period_start or not args.period_end:
        ap.error("禁入供应商报告必须同时提供 --period-start 和 --period-end")
    try:
        period_start, period_end = resolve_period_range(
            period_start=args.period_start, period_end=args.period_end)
    except ValueError as e:
        ap.error(str(e))
    output_dir = (
        runtime_output_path(path=args.output_dir) if args.output_dir
        else runtime_output_path(
            "banned_supplier", account_workdir_name(
                args.company_code, period_start, period_end)))
    template_path = (
        upload_input_path(args.template)
        if args.template != str(default_template) else default_template)
    data1_path = upload_input_path(args.data1) if args.data1 else output_dir / "data1.csv"
    data2_path = upload_input_path(args.data2) if args.data2 else output_dir / "data2.csv"
    data4_path = (
        upload_input_path(args.data4) if args.data4 else output_dir / "data4.csv")
    if args.data4 and not data4_path.exists():
        data4_path = output_dir / "data4.csv"
    data5_path = (
        upload_input_path(args.data5) if args.data5 else output_dir / "data5.csv")
    if args.data5 and not data5_path.exists():
        data5_path = output_dir / "data5.csv"
    if not data1_path.exists():
        data1_path = output_dir / "data1.csv"
    if not data2_path.exists():
        data2_path = output_dir / "data2.csv"
    offline = args.skip_fetch or bool(
        args.data1 or args.data2 or args.data4 or args.data5)
    result = generate_report(
        data1_path, data2_path, period_start, period_end,
        output_dir, template_path,
        force=args.force, company_code=args.company_code,
        skip_fetch=offline,
        data4_path=data4_path, data5_path=data5_path,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    delivery_zip = (result.get("outputs") or {}).get("delivery_zip")
    if delivery_zip:
        print(f"OUTPUT_FILE:{delivery_zip}")
    if result["status"] == "failed":
        sys.exit(1)


if __name__ == "__main__":
    main()
