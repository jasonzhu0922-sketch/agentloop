"""
预付账款超期提示函生成 - 统一 CLI 主入口（可执行入口位于 scripts/ 下）。

两种模式：
- 单账套：提供 --company-code（或 --query 解析出公司代码），输出到独立工作目录
  products/prepay_overdue/<公司代码>_<期间>/（data.csv / aggregated.json / report.md / report.docx）
- 批量：只说月份即可，如 --query "跑一下202606的报告"（或直接 --period 202606），
  从 RPT02 拉取账套全集，按 BATCH_LIMIT 截断后批量生成
"""
import argparse
import json
import re
import sys
import time
from pathlib import Path

# prepay-overdue-report/ 目录（本脚本位于 prepay-overdue-report/scripts/ 下）
SKILL_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_DIR))

_YEAR_MONTH_PATTERN = re.compile(r"(20\d{2})年([1-9]|1[0-2])月")
_PERIOD_PATTERN = re.compile(r"(?<!\d)(20\d{4})(?!\d)")
# 地区提问：如“上海地区情况”“武汉大区”“华东区域”
_REGION_PATTERN = re.compile(r"([\u4e00-\u9fa5A-Za-z]{2,8}?)(?:地区|大区|区域)")


def _extract_region(text: str) -> str:
    """从自然语言识别“xx地区/大区/区域情况”中的地区（共享中心分支）。"""
    match = _REGION_PATTERN.search(text or "")
    return match.group(1) if match else ""


def _extract_period(text: str) -> str:
    """从自然语言提取会计期间 YYYYMM（LLM 不可用时的规则兜底）。"""
    match = _YEAR_MONTH_PATTERN.search(text)
    if match:
        return f"{match.group(1)}{int(match.group(2)):02d}"
    match = _PERIOD_PATTERN.search(text)
    return match.group(1) if match else ""


def _delivery_regions(accounts: list[dict]) -> list[str]:
    """从账套清单识别交付包地区；保持清单首次出现顺序。"""
    regions: list[str] = []
    for account in accounts:
        region = str(account.get("share_center_branch_cn", "")).strip()
        if region and region not in regions:
            regions.append(region)
    return regions


def _manifest_region(path) -> str:
    """读取取数 manifest 携带的地区；旧 manifest 允许为空。"""
    try:
        document = json.loads(upload_input_path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return ""
    if not isinstance(document, dict):
        return ""
    region = document.get("region")
    if isinstance(region, list):
        return "_".join(str(item).strip() for item in region if str(item).strip())
    return str(region or "").strip()

from scripts.reporting.periods import previous_month, resolve_period_range  # noqa: E402
from scripts.reporting.agent_contract import emit_agent_contract  # noqa: E402
from scripts.reporting.sandbox_paths import (  # noqa: E402
    runtime_output_path,
    upload_input_path,
)
from scripts.abbr import match_company  # noqa: E402

from scripts.prepay_letter import (  # noqa: E402
    default_delivery_zip_path,
    docx_filename,
    fetch_account,
    fetch_accounts,
    generate_batch,
    generate_one,
    load_accounts,
    lookup_account,
    package_batch_docx,
    parse_query,
)
# from scripts.prepay_letter import build_email_targets  # noqa: E402
# from scripts.prepay_letter import get_smtp_config  # noqa: E402
# from scripts.prepay_letter import send_generated_reports  # noqa: E402
from scripts.prepay_letter.config import (  # noqa: E402
    BATCH_LIMIT,
)
from scripts.prepay_letter.json_inputs import (  # noqa: E402
    materialize_manifest,
    normalize_json_to_csv,
)
# from scripts.prepay_letter.config import EMAIL_MAP_PATH  # noqa: E402


def run_batch(period, args):
    """批量模式：账套全集/指定地区（RPT02 或本地清单）→ 按 BATCH_LIMIT 截断 → 批量生成。"""
    default_base_dir = str(runtime_output_path("prepay_overdue"))
    args.base_dir = str(
        runtime_output_path("prepay_overdue")
        if args.base_dir in (None, default_base_dir)
        else runtime_output_path(path=args.base_dir))
    region = str(getattr(args, "region", "") or "").strip()
    manifest_region = ""
    if args.input_manifest:
        manifest_region = _manifest_region(args.input_manifest)
        args.accounts = str(materialize_manifest(
            args.input_manifest, args.base_dir, period))
    elif args.accounts_json:
        accounts_path = Path(args.base_dir) / "accounts.csv"
        normalize_json_to_csv(
            [args.accounts_json], accounts_path, "accounts")
        args.accounts = str(accounts_path)
    if args.accounts:
        accounts = load_accounts(upload_input_path(args.accounts))
        if region:
            before = len(accounts)
            accounts = [
                a for a in accounts
                if a.get("share_center_branch_cn") == region
            ]
            print(f"[批量] 按地区过滤 {region}: {before} -> {len(accounts)} 条")
        for a in accounts:
            if not a.get("period"):
                a["period"] = period
    else:
        accounts_csv = (
            runtime_output_path(path=args.accounts_output)
            if args.accounts_output else Path(args.base_dir) / "accounts.csv")
        if region:
            print(f"[批量] 从 RPT02 拉取 {region} 地区账套 -> {accounts_csv}")
            accounts = fetch_accounts(period=period, output_path=accounts_csv, region=region)
        else:
            raise ValueError(
                "Batch mode requires --accounts (local CSV/JSON) or --region; "
                "fetching the full RPT02 account list is not allowed"
            )

    if not accounts:
        print("账套清单为空（未获取到账套）")
        return
    if not region:
        region = manifest_region
    delivery_regions = [region] if region else _delivery_regions(accounts)
    if not delivery_regions:
        raise ValueError(
            "无法从 manifest 或账套清单识别地区；请显式传入 --region"
        )
    if not getattr(args, "region", None):
        print(f"[批量] 从账套清单识别交付地区: {'_'.join(delivery_regions)}")

    if BATCH_LIMIT > 0:
        n = min(BATCH_LIMIT, len(accounts))
        print(f"[批量] BATCH_LIMIT={BATCH_LIMIT}，只处理前 {n} 条")
    else:
        n = len(accounts)
        print(f"[批量] 全量 {n} 条")

    if args.skip_fetch and not args.dry_run:
        missing = []
        for account in accounts:
            workdir = Path(args.base_dir) / (
                f"{account['company_code']}_{account['period']}")
            path = workdir / "data.csv"
            if not path.is_file():
                missing.append(str(path))
        if missing:
            raise FileNotFoundError(
                "离线批量生成前需先取齐所有账套 data.csv；缺失: "
                + ", ".join(missing[:10])
                + (" ..." if len(missing) > 10 else "")
            )

    # email_targets = None
    # if args.send_email or args.email_dry_run:
    #     try:
    #         email_targets = build_email_targets(
    #             accounts, upload_input_path(args.email_map), period=period)
    #         if args.send_email:
    #             get_smtp_config()
    #     except (FileNotFoundError, ValueError, RuntimeError) as e:
    #         print(f"[邮件] 配置检查失败: {e}")
    #         sys.exit(2)

    results = generate_batch(
        accounts, base_dir=args.base_dir, workers=args.workers, retries=args.retry,
        skip_fetch=args.skip_fetch, force=args.force, no_dedup=args.no_dedup,
        dry_run=args.dry_run, limit=BATCH_LIMIT,
    )
    if args.dry_run:
        for r in results:
            print(json.dumps(r, ensure_ascii=False))
        return
    ok = sum(1 for r in results if r["status"] == "success")
    skip = sum(1 for r in results if r["status"] == "skipped")
    print(f"[批量] 完成：成功 {ok} / 跳过 {skip} / 失败 {len(results) - ok - skip}")
    delivery_zip = default_delivery_zip_path(
        args.base_dir, period, delivery_regions)
    package = package_batch_docx(results, delivery_zip)
    print(f"[打包] DOCX 交付zip: {package['path']}（{package['count']} 个文件）")
    if package["count"] > 0:
        keep_path = Path(package["path"]).resolve()
        base_path = Path(args.base_dir).resolve()
        rankings_path = (base_path / "rankings.md").resolve()
        summary_path = (base_path / "summary.csv").resolve()
        _cleanup_batch_intermediates(
            base_path, keep_path, rankings_path, summary_path)
        print(f"[产物收敛] 仅保留 {keep_path.name}、summary.csv 和 rankings.md")
    final_output = package["path"]
    print(f"OUTPUT_FILE:{final_output}")
    return final_output


def _cleanup_batch_intermediates(
        base_dir: Path, keep_path: Path, rankings_path: Path,
        summary_path: Path) -> None:
    """批量成功后保留交付 ZIP、耗时汇总和排名文件，清理其他中间产物。"""
    base_dir = base_dir.resolve()
    keep_path = keep_path.resolve()
    keep_paths = {keep_path, rankings_path.resolve(), summary_path.resolve()}
    for path in list(base_dir.rglob("*")):
        if path.resolve() in keep_paths:
            continue
        if path.is_file() or path.is_symlink():
            path.unlink(missing_ok=True)
    directories = sorted(
        (item for item in base_dir.rglob("*") if item.is_dir()),
        key=lambda item: len(item.parts),
        reverse=True,
    )
    for path in directories:
        path.rmdir()

    # if email_targets is not None:
    #     sent = send_generated_reports(
    #         results, email_targets, base_dir=args.base_dir,
    #         dry_run=args.email_dry_run,
    #     )
    #     counts = {}
    #     for item in sent:
    #         counts[item["status"]] = counts.get(item["status"], 0) + 1
    #     print(f"[邮件] 完成: {counts}")
    #     print(f"邮件明细: {Path(args.base_dir) / 'email_status.jsonl'}")
    #     print(f"邮件汇总: {Path(args.base_dir) / 'email_summary.csv'}")
    #     if any(item["status"] == "failed" for item in sent):
    #         sys.exit(3)


def main():
    started_at = time.perf_counter()
    ap = argparse.ArgumentParser(
        description="生成预付账款超期提示函"
    )
    ap.add_argument("--query", help="自然语言查询，如「跑一下202606的报告」")
    ap.add_argument("--company-code", help="公司代码；提供则生成单账套报告")
    ap.add_argument("--company-name", help="被提示公司全称（缺省从 accounts.csv 或聚合结果取）")
    ap.add_argument(
        "--period",
        help="预付账款会计期间 YYYYMM，如 202606；未指定时默认使用上一月",
    )
    ap.add_argument("--data-csv", help="单账套：本地 RPT01 明细 CSV 短名")
    ap.add_argument("--account-csv", help="单账套：本地 RPT02 账套 CSV 短名")
    ap.add_argument("--data-json", help="单账套：本地 RPT01 明细 JSON 短名")
    ap.add_argument("--account-json", help="单账套：本地 RPT02 账套 JSON 短名")
    ap.add_argument("--skip-fetch", action="store_true", help="跳过取数（复用本地 CSV）")
    ap.add_argument("--output", default=None,
                    help="单账套：报告 Markdown 额外复制到该路径（默认在工作目录内）")
    ap.add_argument("--branch", default=None,
                    help="单账套：SHARE_CENTER_BRANCH_CN（缺省从 accounts.csv 反查）")
    ap.add_argument("--region", default=None,
                    help="批量/地区：共享中心分支中文名（如 上海/武汉/马鞍山）；"
                         "用户提问“xx地区情况”时自动识别")
    # 批量参数
    ap.add_argument("--accounts-csv", "--accounts", dest="accounts",
                    help="批量：本地账套清单 CSV/JSON 短名（connector 取数后必填）")
    ap.add_argument("--accounts-json",
                    help="批量：本地 RPT02 账套清单 JSON 短名；数据仍需按工作目录准备 data.csv")
    ap.add_argument("--input-manifest",
                    help="批量：JSON 输入清单，声明 accounts 和每家公司 data JSON")
    ap.add_argument("--accounts-output", default=None,
                    help="批量：RPT02 账套 CSV 输出短名")
    ap.add_argument("--base-dir", default=None,
                    help="批量：输出根目录短名；沙盒内位于 RUNTIME_OUTPUT_PATH 下")
    ap.add_argument("--workers", type=int, default=None,
                    help="批量：进程数（默认 min(CPU 数, 账套数)）")
    ap.add_argument("--retry", type=int, default=3, help="批量：单账套失败重试次数（默认 3）")
    ap.add_argument("--force", action="store_true", help="批量：强制重新生成")
    ap.add_argument("--no-dedup", action="store_true", help="批量：禁用去重")
    ap.add_argument("--dry-run", action="store_true", help="批量：只预览，不实际生成")
    # 邮件参数（单账套与批量均可用；默认不发，避免误发） 
    # still under development
    # ap.add_argument("--send-email", action="store_true", help="生成后发送报告邮件")
    # ap.add_argument("--email-dry-run", action="store_true", help="只预览邮件收件人与附件，不实际发送")
    # ap.add_argument("--email-map", default=str(EMAIL_MAP_PATH),
    #                 help="账套-邮箱映射 CSV/JSON（默认 ./recipients.csv）")
    args = ap.parse_args()
    # 提供任一本地输入即强制离线，避免生成阶段再次访问 RPT API。
    if (args.data_csv or args.account_csv or args.data_json
            or args.account_json or args.accounts
            or args.accounts_json or args.input_manifest):
        args.skip_fetch = True
    # if args.dry_run and (
    #     args.send_email or args.email_dry_run
    #     or (args.query and re.search(r"发送|邮件|邮箱", args.query))
    # ):
    #     ap.error("--dry-run 不生成报告，不能发送；如需预览已有报告请使用 send_emails.py --email-dry-run")

    # --- 参数来源：自然语言解析 或 显式参数 ---

    if args.query:
        abbr_match, abbr_candidates = match_company(args.query)
        parsed = {}
        company_code = str(parsed.get("company_code", "") or "").strip()
        company_name = str(parsed.get("company_name", "") or "").strip()
        if abbr_match is not None:
            if not args.company_code:
                company_code = abbr_match.code
            if not company_name and (
                not args.company_code or abbr_match.code == args.company_code
            ):
                company_name = abbr_match.name
        else:
            try:
                parsed = parse_query(args.query)
            except Exception as exc:
                print(f"[解析] LLM 参数解析失败，退回规则匹配: {exc}")
                parsed = {}
            company_code = str(parsed.get("company_code", "") or "").strip()
            company_name = str(parsed.get("company_name", "") or "").strip()
            if abbr_candidates:
                print("[解析] 公司简称匹配到多个候选，改用 LLM 兜底：")
                for candidate in abbr_candidates:
                    print(
                        f"  {candidate.code} {candidate.name} "
                        f"(关键词: {candidate.keyword})"
                    )
        period = str(parsed.get("period", "") or "").strip()
        if not period:
            period = _extract_period(args.query)
        # 地区提问（如“上海地区情况”）：LLM 抽取优先，规则兜底
        if not args.region:
            args.region = (
                str(parsed.get("region", "") or "").strip()
                or _extract_region(args.query)
            )
    else:
        company_code = args.company_code
        company_name = args.company_name
        period = args.period

    if company_name and not company_code and not args.region:
        ap.error(
            "仅公司名称无法确定账套代码；请补充 --company-code，"
            "或改用 --region 生成地区批量报告"
        )

    # wants_email = bool(
    #     args.send_email or args.email_dry_run or
    #     (args.query and re.search(r"发送|邮件|邮箱", args.query))
    # )
    # args.send_email = args.send_email or (wants_email and not args.email_dry_run)

    if not period:
        period = previous_month()
        print(f"[期间] 未指定会计期间，默认使用上一期间: {period}")
    try:
        period, _ = resolve_period_range(period=period)
    except ValueError as e:
        ap.error(str(e))

    # 批量模式：未指定公司代码
    if not company_code:
        final_output = run_batch(period, args)
        print(f"[生成计时] 全流程: {time.perf_counter() - started_at:.2f}s")
        emit_agent_contract("batch", final_output, delivery_mode="opaque-zip")
        return

    # --- 单账套模式：独立工作目录（与批量同流水线 generate_one） ---
    if args.data_json and args.data_csv:
        ap.error("--data-json 与 --data-csv 只能选择一个")
    if args.account_json and args.account_csv:
        ap.error("--account-json 与 --account-csv 只能选择一个")

    json_workdir = runtime_output_path(
        "prepay_overdue", f"{company_code}_{period}")
    data_csv_path = None
    if args.data_csv:
        data_csv_path = upload_input_path(args.data_csv)
        if not data_csv_path.is_file():
            ap.error(f"--data-csv 文件不存在: {data_csv_path}")
    elif args.data_json:
        data_csv_path = normalize_json_to_csv(
            [args.data_json], json_workdir / "data.csv", "data")

    account_csv_path = None
    if args.account_csv:
        account_csv_path = upload_input_path(args.account_csv)
        if not account_csv_path.is_file():
            ap.error(f"--account-csv 文件不存在: {account_csv_path}")
    elif args.account_json:
        account_csv_path = normalize_json_to_csv(
            [args.account_json], json_workdir / "account.csv", "account")

    info = lookup_account(
        company_code, account_csv_path or "accounts.csv") or {}
    # email_targets = None
    # if args.send_email or args.email_dry_run:
    #     try:
    #         email_targets = build_email_targets(
    #             [{"company_code": company_code, "emails": info.get("emails", ""),
    #               "cc_emails": info.get("cc_emails", "")}],
    #             upload_input_path(args.email_map), period=period,
    #         )
    #         if args.send_email:
    #             get_smtp_config()
    #     except (FileNotFoundError, ValueError, RuntimeError) as e:
    #         print(f"[邮件] 配置检查失败: {e}")
    #         sys.exit(2)

    workdir = runtime_output_path("prepay_overdue", f"{company_code}_{period}")
    # 单账套：去 RPT02 反查 share_center 与公司名（地区放文件名开头），失败/--skip-fetch 回退本地清单
    account = info
    if not args.skip_fetch:
        try:
            rows = fetch_account(company_code, period, workdir / "account.csv")
            if rows:
                account = rows[0]
        except Exception as exc:
            print(f"[反查] RPT02 反查公司信息失败，回退本地账套清单: {exc}")
    branch = (
        args.branch
        or account.get("share_center_branch_cn", "")
        or info.get("share_center_branch_cn", "")
    )
    if not company_name:
        company_name = account.get("company_name", "") or info.get("company_name", "")

    result = generate_one(
        company_code, company_name, period,
        workdir=workdir, skip_fetch=args.skip_fetch,
        docx_name=docx_filename(branch, company_code, company_name),
        company_account=account.get("company_account", ""),
        data_csv=data_csv_path,
        account_csv=account_csv_path,
    )
    if result["status"] != "success":
        print(f"[单账套] 生成失败: {result.get('error')}")
        sys.exit(1)

    # 公司名未预先取得时，从聚合结果补取，用于最终 docx 命名
    if not company_name:
        company_name = json.loads(
            (workdir / "aggregated.json").read_text(encoding="utf-8")
        ).get("company_name", "")

    final_docx_name = docx_filename(branch, company_code, company_name)
    final_docx = workdir / final_docx_name
    if Path(result["outputs"]["docx"]) != final_docx:
        Path(result["outputs"]["docx"]).rename(final_docx)

    md_path = Path(result["outputs"]["md"])
    print(f"\n报告已保存到: {md_path}")
    print(f"DOCX 已保存到: {final_docx}")
    print(f"OUTPUT_FILE:{final_docx}")
    print(
        "[阶段计时] "
        f"aggregate_s={result.get('aggregate_s', 0):.3f} "
        f"render_s={result.get('render_s', 0):.3f} "
        f"export_s={result.get('export_s', 0):.3f}"
    )
    print(f"[生成计时] 全流程: {time.perf_counter() - started_at:.2f}s")
    emit_agent_contract("single", str(final_docx))
    if args.output:
        out = runtime_output_path(path=args.output)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(md_path.read_text(encoding="utf-8"), encoding="utf-8")
        print(f"（同时复制报告到: {out}）")

    # function still under development
    # if email_targets is not None:
    #     result["docx_name"] = final_docx.name
    #     sent = send_generated_reports(
    #         [result], email_targets, base_dir=PREPAY_PRODUCTS_DIR,
    #         dry_run=args.email_dry_run,
    #     )
    #     item = sent[0]
    #     print(f"[邮件] {item['status']}: {';'.join(item['recipients']) or '-'}")
    #     if item["status"] == "failed":
    #         print(f"[邮件] 失败原因: {item['error']}")
    #         sys.exit(3)


if __name__ == "__main__":
    main()
