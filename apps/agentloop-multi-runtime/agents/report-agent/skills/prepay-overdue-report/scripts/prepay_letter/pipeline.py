"""单账套生成流水线：取数 → 聚合 → 填充 → 导出，输出到独立工作目录。"""
import json
import re
import time
from pathlib import Path

from scripts.reporting.periods import month_label
from scripts.reporting.sandbox_paths import runtime_output_path

from . import config
from .accounts import fetch_account, lookup_account
from .aggregate import aggregate_file, load_normalized_csv
from .export import export_docx
from .fetch import fetch_data
from .render import render_report, validate_prepared_report


def period_label(period):
    """YYYYMM → Y年M月（如 202606 → 2026年6月，月份不带前导零）。"""
    period = str(period)
    return f"{period[:4]}年{int(period[4:]):d}月"


def sanitize_filename(name):
    """清理文件名中的非法字符。"""
    return re.sub(r'[\\/:*?"<>|\r\n\t]', "_", str(name)).strip()


def docx_filename(branch_cn, company_code, company_name):
    """docx 文件名：{SHARE_CENTER_BRANCH_CN}_{COMPANY_CODE}_{COMPANY_CODE_CN}_关于预付账款超期提示.docx。

    分支为空时省略该前缀（如单账套反查不到 SHARE_CENTER_BRANCH_CN）。
    """
    parts = [branch_cn, company_code, sanitize_filename(company_name), "关于预付账款超期提示"]
    return "_".join(p for p in parts if p) + ".docx"


def default_workdir(company_code, period, base_dir=None):
    """默认工作目录：<base>/<company_code>_<period>。"""
    base_dir = (
        runtime_output_path(path=base_dir) if base_dir
        else runtime_output_path("prepay_overdue"))
    return base_dir / f"{company_code}_{period}"


def _resolve_account_info(company_code, period, workdir, skip_fetch=False,
                          account_csv=None):
    """单账套反查公司信息：优先 RPT02（--skip-fetch 时回退本地账套清单）。

    返回 account dict（含 company_name / share_center_branch_cn 等），供文件命名与公司名补全。
    """
    if not skip_fetch:
        try:
            rows = fetch_account(company_code, period, workdir / "account.csv")
            if rows:
                return rows[0]
        except Exception as exc:
            print(f"[反查] RPT02 反查公司信息失败，回退本地账套清单: {exc}")
    return lookup_account(company_code, account_csv or "accounts.csv") or {}


def generate_one(company_code, company_name, period, workdir=None, *,
                 skip_fetch=False, llm_config=None, template_path=None,
                 no_dedup=False, retries=3, docx_name=None,
                 company_account="", data_csv=None, account_csv=None):
    """生成单账套预付账款超期提示函，返回结果 dict。

    company_account：RPT02 COMPANY_ACCOUNT 公司本位币；用于正文及附表排序。
    结果字段：company_code / company_name / period / status(success|failed) /
              error / workdir / outputs{csv,json,md,docx} / duration_s /
              aggregate_s / render_s / export_s
    """
    company_code = str(company_code)
    period = str(period)
    workdir = (
        runtime_output_path(path=workdir) if workdir
        else default_workdir(company_code, period))
    workdir.mkdir(parents=True, exist_ok=True)

    # 单账套命名：未显式指定文件名时，去 RPT02 反查 share_center（地区放文件名开头），
    # 反查失败/--skip-fetch 时回退本地账套清单。
    if not docx_name:
        account = _resolve_account_info(
            company_code, period, workdir, skip_fetch=skip_fetch,
            account_csv=account_csv)
        if not company_name:
            company_name = account.get("company_name", "")
        if not company_account:
            company_account = account.get("company_account", "")
        branch = account.get("share_center_branch_cn", "")
        docx_name = docx_filename(branch, company_code, company_name)

    start = time.perf_counter()
    last_err = None
    for attempt in range(retries + 1):
        aggregate_seconds = 0.0
        render_seconds = 0.0
        export_seconds = 0.0
        try:
            csv_path = Path(data_csv) if data_csv else workdir / "data.csv"
            if skip_fetch:
                if not csv_path.exists():
                    raise FileNotFoundError(
                        f"{csv_path} 不存在（离线模式但本地无数据）")
                print(f"[取数] 已跳过，使用本地明细: {csv_path}")
            else:
                fetch_data(company_code, period, str(csv_path))

            data_path = workdir / "aggregated.json"
            stage_started = time.perf_counter()
            normalized = load_normalized_csv(csv_path, no_dedup=no_dedup)
            aggregated = aggregate_file(
                csv_path, data_path, no_dedup=no_dedup, period=period,
                company_account=company_account, normalized=normalized)
            # 单月报告统一期间口径：start = end = period
            aggregated["period_start"] = period
            aggregated["period_end"] = period
            aggregated["period_start_label"] = month_label(period)
            aggregated["period_end_label"] = month_label(period)
            data_path.write_text(json.dumps(aggregated, ensure_ascii=False, indent=2),
                                 encoding="utf-8")
            aggregate_seconds = time.perf_counter() - stage_started

            if not company_name:
                company_name = aggregated["company_name"]
                print(f"[渲染] 从数据中取公司名: {company_name}")
            stage_started = time.perf_counter()
            report = render_report(aggregated, period, company_name)
            validate_prepared_report(report, aggregated, period, company_name)

            md_path = workdir / "report.md"
            md_path.write_text(report, encoding="utf-8")
            render_seconds = time.perf_counter() - stage_started

            # 账套排名 rankings.md 为批量产物（对比各输入账套汇总情况），见 batch.py
            docx_path = workdir / (docx_name or "report.docx")
            stage_started = time.perf_counter()
            export_docx(
                md_path, docx_path, csv_path, period,
                company_account=company_account,
                table_rows=normalized["rows"],
                table_columns=normalized["fieldnames"])
            export_seconds = time.perf_counter() - stage_started

            return {
                "company_code": company_code, "company_name": company_name,
                "period": period, "status": "success", "error": "",
                "workdir": str(workdir),
                "outputs": {"csv": str(csv_path), "json": str(data_path),
                            "md": str(md_path), "docx": str(docx_path)},
                "duration_s": round(time.perf_counter() - start, 3),
                "aggregate_s": round(aggregate_seconds, 3),
                "render_s": round(render_seconds, 3),
                "export_s": round(export_seconds, 3),
            }
        except Exception as e:
            last_err = f"{type(e).__name__}: {e}"
            if attempt < retries:
                wait = 2 ** attempt
                print(f"[生成] {company_code} {period} 失败，{wait}s 后重试 "
                      f"({attempt + 1}/{retries}): {last_err}")
                time.sleep(wait)

    return {
        "company_code": company_code, "company_name": company_name,
        "period": period, "status": "failed", "error": last_err or "未知错误",
        "workdir": str(workdir), "outputs": {},
        "duration_s": round(time.perf_counter() - start, 3),
        "aggregate_s": 0.0,
        "render_s": 0.0,
        "export_s": 0.0,
    }
