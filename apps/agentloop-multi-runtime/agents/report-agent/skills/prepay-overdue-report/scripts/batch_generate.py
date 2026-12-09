#!/usr/bin/env python
"""多账套批量生成 CLI（标准技能架构：可执行代码位于 scripts/ 下）。

用法示例：
    python prepay-overdue-report/scripts/batch_generate.py --accounts products/prepay_overdue/accounts.csv
    python prepay-overdue-report/scripts/batch_generate.py --accounts products/prepay_overdue/accounts.csv --workers 2 --retry 3
    python prepay-overdue-report/scripts/batch_generate.py --accounts products/prepay_overdue/accounts.csv --dry-run
"""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scripts.prepay_letter import (
    build_email_targets, fetch_accounts, generate_batch, get_smtp_config,
    default_delivery_zip_path, load_accounts, package_batch_docx,
    send_generated_reports,
)
from scripts.prepay_letter.config import BATCH_LIMIT, EMAIL_MAP_PATH
from scripts.reporting.sandbox_paths import (
    runtime_output_path,
    upload_input_path,
)


def main():
    ap = argparse.ArgumentParser(description="多账套批量生成预付账款超期提示函")
    ap.add_argument("--accounts-csv", "--accounts", dest="accounts",
                    help="账套清单 CSV/JSON 短名（与 --fetch-accounts 二选一）")
    ap.add_argument("--fetch-accounts", action="store_true",
                    help="从 D_A_BSTAMACWHS_YFZK_RPT02 拉取账套全集（需同时提供 --period）")
    ap.add_argument("--accounts-output", default=None,
                    help="--fetch-accounts 时保存账套 CSV 的输出短名（默认 <base-dir>/accounts.csv）")
    ap.add_argument("--period", default=None, help="会计期间，如 202606（--fetch-accounts 时必填）")
    ap.add_argument("--region", default=None, action="append",
                    help="共享中心分支中文名（可多次，如 --region 上海 --region 武汉）；"
                         "--fetch-accounts 时按地区拉取，--accounts 时按地区过滤")
    ap.add_argument("--base-dir", default=None,
                    help="输出根目录短名；沙盒内位于 RUNTIME_OUTPUT_PATH/prepay_overdue 下")
    ap.add_argument("--workers", type=int, default=None,
                    help="进程数（默认 min(CPU 数, 账套数)）")
    ap.add_argument("--retry", type=int, default=3, help="单账套失败重试次数（默认 3）")
    ap.add_argument("--skip-fetch", action="store_true", help="跳过取数（复用本地 CSV）")
    ap.add_argument("--force", action="store_true", help="强制重新生成（覆盖已成功项）")
    ap.add_argument("--no-dedup", action="store_true", help="禁用去重")
    ap.add_argument("--dry-run", action="store_true", help="只预览清单，不实际生成")
    ap.add_argument("--send-email", action="store_true", help="生成后发送报告邮件")
    ap.add_argument("--email-dry-run", action="store_true", help="只预览邮件，不实际发送")
    ap.add_argument("--email-map", default=str(EMAIL_MAP_PATH),
                    help="账套-邮箱映射 CSV/JSON（默认项目根目录 recipients.csv）")
    args = ap.parse_args()
    if args.accounts:
        args.skip_fetch = True
    if args.dry_run and (args.send_email or args.email_dry_run):
        ap.error("--dry-run 不生成报告，不能发送；如需预览已有报告请使用 send_emails.py --email-dry-run")

    region = list(args.region) if args.region else None
    args.base_dir = str(
        runtime_output_path(path=args.base_dir)
        if args.base_dir else runtime_output_path("prepay_overdue"))
    if args.fetch_accounts:
        if not args.period:
            ap.error("--fetch-accounts 需要同时提供 --period")
        accounts_csv = (
            runtime_output_path(path=args.accounts_output)
            if args.accounts_output else Path(args.base_dir) / "accounts.csv")
        if region:
            print(f"[批量] 从 RPT02 拉取 {region} 地区账套 -> {accounts_csv}")
        else:
            print(f"[批量] 从 RPT02 拉取账套全集 -> {accounts_csv}")
        accounts = fetch_accounts(period=args.period, output_path=accounts_csv, region=region)
    elif args.accounts:
        accounts = load_accounts(upload_input_path(args.accounts))
        if region:
            before = len(accounts)
            accounts = [a for a in accounts
                        if a.get("share_center_branch_cn") in region]
            print(f"[批量] 按地区过滤 {region}: {before} -> {len(accounts)} 条")
    else:
        ap.error("必须提供 --accounts 或 --fetch-accounts")

    if not accounts:
        print("账套清单为空（未获取到账套或全部未启用）")
        return

    # 手工清单模式下，账套缺 period 时用 --period 补齐
    if args.period:
        for a in accounts:
            if not a.get("period"):
                a["period"] = args.period

    if BATCH_LIMIT > 0:
        n = min(BATCH_LIMIT, len(accounts))
        print(f"[批量] 只处理前 {n} 条")
        print(f"[批量] 清单 {n} 个账套")
    else:
        print(f"[批量] 清单 {len(accounts)} 个账套")
    email_targets = None
    if args.send_email or args.email_dry_run:
        try:
            email_targets = build_email_targets(
                accounts, upload_input_path(args.email_map), period=args.period)
            if args.send_email:
                get_smtp_config()
        except (FileNotFoundError, ValueError, RuntimeError) as e:
            print(f"[邮件] 配置检查失败: {e}")
            sys.exit(2)

    results = generate_batch(
        accounts, base_dir=args.base_dir, workers=args.workers, retries=args.retry,
        skip_fetch=args.skip_fetch, force=args.force, no_dedup=args.no_dedup,
        dry_run=args.dry_run,
        limit=BATCH_LIMIT,
    )
    if args.dry_run:
        for r in results:
            print(json.dumps(r, ensure_ascii=False))
        return

    ok = sum(1 for r in results if r["status"] == "success")
    skip = sum(1 for r in results if r["status"] == "skipped")
    print(f"[批量] 完成：成功 {ok} / 跳过 {skip} / 失败 {len(results) - ok - skip}")
    for r in results:
        line = f"  {r['company_code']} {r['period']}: {r['status']}"
        if r.get("error"):
            line += f"  {r['error']}"
        print(line)
    print(f"汇总: {Path(args.base_dir) / 'summary.csv'}")

    if region:
        periods = sorted({r.get("period") or args.period or "unknown" for r in results})
        delivery_zip = default_delivery_zip_path(
            args.base_dir, "_".join(periods), region)
        package = package_batch_docx(results, delivery_zip)
        print(f"[打包] DOCX 交付zip: {package['path']}（{package['count']} 个文件）")
        print(f"OUTPUT_FILE:{package['path']}")

    if email_targets is not None:
        sent = send_generated_reports(
            results, email_targets, base_dir=args.base_dir,
            dry_run=args.email_dry_run,
        )
        counts = {}
        for item in sent:
            counts[item["status"]] = counts.get(item["status"], 0) + 1
        print(f"[邮件] 完成: {counts}")
        print(f"邮件明细: {Path(args.base_dir) / 'email_status.jsonl'}")
        if any(item["status"] == "failed" for item in sent):
            sys.exit(3)


if __name__ == "__main__":
    main()
