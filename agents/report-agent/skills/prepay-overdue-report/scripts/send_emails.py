#!/usr/bin/env python
"""发送已生成的预付账款超期提示 DOCX。

用法示例：
    # 预览
    python prepay-overdue-report/scripts/send_emails.py --period 202606 --email-dry-run

    # 实际发送（需配置 .env 中的 SMTP_*）
    python prepay-overdue-report/scripts/send_emails.py --period 202606 --send-email
"""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scripts.prepay_letter import build_email_targets, send_generated_reports
from scripts.prepay_letter.config import EMAIL_MAP_PATH
from scripts.reporting.sandbox_paths import runtime_output_path


def discover_results(base_dir, period, company_codes=None):
    """从 products/prepay_overdue/<code>_<period>/ 发现已生成报告。"""
    runs_dir = Path(base_dir) if base_dir else runtime_output_path("prepay_overdue")
    codes = {str(c) for c in company_codes or []}
    results = []
    if not runs_dir.exists():
        return results

    for workdir in sorted(runs_dir.glob(f"*_{period}")):
        if not workdir.is_dir():
            continue
        code = workdir.name.rsplit(f"_{period}", 1)[0]
        if codes and code not in codes:
            continue
        company_name = ""
        aggregated = workdir / "aggregated.json"
        if aggregated.is_file():
            try:
                company_name = json.loads(aggregated.read_text(encoding="utf-8")).get("company_name", "")
            except (OSError, ValueError, TypeError):
                pass
        docx_files = [p for p in workdir.glob("*.docx") if p.name != "report.docx"]
        docx = max(docx_files, key=lambda p: p.stat().st_mtime) if docx_files else ""
        results.append({
            "company_code": code, "company_name": company_name, "period": period,
            "status": "success" if docx else "missing",
            "workdir": str(workdir), "outputs": {"docx": str(docx)} if docx else {},
        })
    return results


def main():
    ap = argparse.ArgumentParser(description="发送已生成的预付账款超期提示报告")
    ap.add_argument("--period", required=True, help="会计期间，如 202606")
    ap.add_argument("--base-dir", default=str(runtime_output_path("prepay_overdue")),
                    help="报告输出根目录")
    ap.add_argument("--email-map", default=str(EMAIL_MAP_PATH),
                    help="账套-邮箱映射 CSV/JSON（默认项目根目录 recipients.csv）")
    ap.add_argument("--company-code", action="append", default=[],
                    help="只发送指定公司代码，可重复传入；缺省发送全部")
    ap.add_argument("--accounts", help="可选：带邮箱列的账套清单 CSV/JSON")
    ap.add_argument("--send-email", action="store_true", help="实际发送")
    ap.add_argument("--email-dry-run", action="store_true", help="只预览收件人与附件，不发送")
    args = ap.parse_args()

    if not args.send_email and not args.email_dry_run:
        ap.error("请选择 --send-email 或 --email-dry-run")

    accounts = []
    if args.accounts:
        from scripts.prepay_letter import load_accounts
        accounts = load_accounts(args.accounts)
    results = discover_results(args.base_dir, args.period, args.company_code)
    if not results:
        print("没有发现可发送的报告")
        return

    try:
        targets = build_email_targets(accounts, args.email_map, period=args.period)
    except FileNotFoundError as e:
        print(f"[邮件] {e}")
        sys.exit(2)

    sent = send_generated_reports(
        results, targets, base_dir=args.base_dir, dry_run=args.email_dry_run)
    for item in sent:
        to = ";".join(item["recipients"]) or "-"
        print(f"  {item['company_code']} {item['period']}: {item['status']} -> {to}")
    counts = {}
    for item in sent:
        counts[item["status"]] = counts.get(item["status"], 0) + 1
    print(f"[邮件] 汇总: {counts}")
    print(f"邮件明细: {Path(args.base_dir) / 'email_status.jsonl'}")
    print(f"邮件汇总: {Path(args.base_dir) / 'email_summary.csv'}")
    if any(item["status"] == "failed" for item in sent):
        sys.exit(1)


if __name__ == "__main__":
    main()
