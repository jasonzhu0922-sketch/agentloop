#!/usr/bin/env python
"""批量删除生成的报告产物（安全：默认 dry-run，加 --yes 才真正删除）。

用法示例：
    python prepay-overdue-report/scripts/batch_delete.py --all --yes
    python prepay-overdue-report/scripts/batch_delete.py --accounts accounts.csv --period 202606 --yes
    python prepay-overdue-report/scripts/batch_delete.py --accounts accounts.csv --period 202606   # 预览
    python prepay-overdue-report/scripts/batch_delete.py --fetch-accounts --period 202606 --yes
"""
import argparse
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scripts.prepay_letter import fetch_accounts, load_accounts  # noqa: E402
from scripts.prepay_letter.config import BATCH_LIMIT  # noqa: E402
from scripts.reporting.sandbox_paths import runtime_output_path  # noqa: E402


def collect_targets(base_dir, accounts=None, all_=False):
    """返回要删除的路径列表（仅限 base-dir/runs 下的产物，防路径穿越）。"""
    base_dir = Path(base_dir)
    runs_dir = base_dir
    runs_root = runs_dir.resolve()
    targets = []

    if all_ or accounts is None:
        if runs_dir.exists():
            targets = [p for p in runs_dir.iterdir() if p.is_dir()]
        for extra in ("status.jsonl", "summary.csv"):
            p = base_dir / extra
            if p.exists():
                targets.append(p)
    else:
        # 与批量生成同规则：按账套清单 + BATCH_LIMIT 截断
        plan = accounts[:BATCH_LIMIT] if BATCH_LIMIT > 0 else accounts
        for a in plan:
            d = (runs_dir / f"{a['company_code']}_{a['period']}").resolve()
            if d.parent != runs_root:
                print(f"跳过非法路径: {d}")
                continue
            if d.exists():
                targets.append(d)
    return targets


def main():
    ap = argparse.ArgumentParser(description="批量删除生成的报告产物（默认 dry-run）")
    ap.add_argument("--base-dir", default="prepay_overdue",
                    help="输出根目录短名；Runtime 注入路径时位于 RUNTIME_OUTPUT_PATH 内")
    ap.add_argument("--all", action="store_true", help="删除 base-dir 下全部产物（各报告目录 + status/summary）")
    ap.add_argument("--accounts", help="仅删除指定账套清单（CSV/JSON，兼容 RPT02 大写列）对应的产物")
    ap.add_argument("--fetch-accounts", action="store_true",
                    help="按地区从 YFZK_RPT02 拉取账套后删除其产物（需 --period --region）")
    ap.add_argument("--region", default=None,
                    help="--fetch-accounts 时按共享中心分支过滤（RPT02 禁止拉取账套全集）")
    ap.add_argument("--accounts-output", default=None,
                    help="--fetch-accounts 时账套 CSV 保存路径（默认 <base-dir>/accounts.csv）")
    ap.add_argument("--period", default=None, help="会计期间，如 202606（--fetch-accounts 必填）")
    ap.add_argument("--yes", action="store_true", help="确认删除（不带则只预览）")
    args = ap.parse_args()
    args.base_dir = str(runtime_output_path(path=args.base_dir))

    accounts = None
    if args.all:
        pass  # accounts=None → 全删
    elif args.fetch_accounts:
        if not args.period:
            ap.error("--fetch-accounts 需要同时提供 --period")
        if not (args.region or "").strip():
            ap.error("--fetch-accounts 需要同时提供 --region（RPT02 禁止拉取账套全集）")
        accounts_csv = args.accounts_output or str(Path(args.base_dir) / "accounts.csv")
        accounts = fetch_accounts(period=args.period, output_path=accounts_csv, region=args.region)
    elif args.accounts:
        accounts = load_accounts(args.accounts)
        if args.period:
            for a in accounts:
                if not a.get("period"):
                    a["period"] = args.period
    else:
        ap.error("必须提供 --all 或 --accounts / --fetch-accounts")

    if accounts is not None and not accounts:
        print("账套清单为空")
        return

    targets = collect_targets(args.base_dir, accounts=accounts, all_=args.all)
    if not targets:
        print("没有可删除的产物")
        return

    print(f"将删除 {len(targets)} 项：")
    for t in targets:
        print(f"  {t}")
    if not args.yes:
        print("（dry-run：加 --yes 才真正删除）")
        return

    for t in targets:
        if t.is_dir():
            shutil.rmtree(t)
        else:
            t.unlink()
    # 清空后如输出根目录为空则移除
    output_root = Path(args.base_dir)
    if output_root.exists() and not any(output_root.iterdir()):
        output_root.rmdir()
    print("删除完成")


if __name__ == "__main__":
    main()
