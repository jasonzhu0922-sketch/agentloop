"""禁入供应商结算提示批量生成。"""
from __future__ import annotations

import csv
import json
import os
import re
import threading
import time
import tempfile
import zipfile
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

import pandas as pd

from .call_api import call_api_03
from .insights import batch_insights_filename, write_batch_insights
from .pipeline import generate_report, sanitize_filename, _has_embedded_attachments
from scripts.reporting.csv_io import read_csv_compat
from scripts.reporting.sandbox_paths import runtime_output_path


CODE_COLUMNS = (
    "company_code", "COMPANY_CODE", "companyCode",
)
MANAGEMENT_CODE_COLUMNS = (
    "SECOND_INNER_CODE_GL", "COMPANY_INNER_CODE", "companyInnerCode",
)
NAME_COLUMNS = (
    "SECOND_INNER_NAME_GL", "COMPANY_INNER_CODE_CN", "COMPANY_INNER_CODE_CNSHORT",
    "COMPANY_CODE_CN", "companyInnerName",
)


def _column(frame, candidates):
    lowered = {str(column).lower(): column for column in frame.columns}
    for candidate in candidates:
        column = lowered.get(candidate.lower())
        if column is not None:
            return column
    return None


def fetch_batch_accounts(period_start, period_end, output_path="accounts.csv",
                         company_inner_codes=None):
    """调用 RPT03 获取二级管理公司清单，并转换为批量生成输入。"""
    frame = call_api_03(
        period_start, period_end, company_inner_codes=company_inner_codes,
        output_path=output_path)
    code_column = _column(frame, CODE_COLUMNS)
    name_column = _column(frame, NAME_COLUMNS)
    if code_column is None:
        management_column = _column(frame, MANAGEMENT_CODE_COLUMNS)
        if management_column is not None:
            raise ValueError(
                "RPT03 仅返回管理合并编码 "
                f"{management_column}，不能直接作为 JR_RPT01/JR_RPT02 的 companyCode；"
                "请提供报支公司 COMPANY_CODE，或先建立明确的代码映射"
            )
        raise ValueError(
            "RPT03 返回缺少可用于报告查询的 COMPANY_CODE/company_code/companyCode，"
            f"实际字段: {list(frame.columns)}")

    seen = set()
    accounts = []
    for _, row in frame.iterrows():
        company_code = str(row[code_column]).strip()
        if not company_code or company_code in seen:
            continue
        seen.add(company_code)
        accounts.append({
            "company_code": company_code,
            "company_name": str(row[name_column]).strip() if name_column else "",
            "period_start": str(period_start),
            "period_end": str(period_end),
            "note": "RPT03 批量报告公司",
        })
    if not accounts:
        raise ValueError("RPT03 未返回可用的公司代码")
    return accounts


def _write_summary(path, results):
    with open(path, "w", encoding="utf-8", newline="") as output:
        writer = csv.writer(output)
        writer.writerow([
            "company_code", "company_name", "status", "error", "docx",
            "delivery_zip", "workdir", "ole_embedded", "warnings",
        ])
        for result in results:
            writer.writerow([
                result.get("company_code", ""), result.get("company_name", ""),
                result.get("status", ""), result.get("error", ""),
                (result.get("outputs") or {}).get("docx", ""),
                result.get("delivery_zip", ""),
                result.get("workdir", ""),
                result.get("ole_embedded", ""),
                " | ".join(result.get("warnings") or []),
            ])


def default_delivery_zip_path(base_dir, period_start, period_end):
    """返回禁入供应商批量交付 ZIP 的默认路径。"""
    if str(period_start) == str(period_end):
        period = str(period_start)
    else:
        period = f"{period_start}_{period_end}"
    period = re.sub(r"[^\w\-.]+", "_", str(period)).strip("_") or "unknown"
    return Path(base_dir) / f"{period}_禁入供应商结算管理提示.zip"


def package_banned_batch_delivery(results, output_path):
    """按正文标题文件夹打包三份 DOCX，并校验正文 OLE 内嵌。"""
    output_path = Path(output_path)
    deliveries = []
    missing = []
    invalid = []
    seen_folders = {}

    for result in results:
        if result.get("status") not in {"success", "skipped"}:
            continue
        outputs = result.get("outputs") or {}
        if not outputs:
            continue
        paths = [outputs.get(key) for key in ("docx", "attachment1", "attachment2")]
        if not all(paths):
            missing.append(str(result.get("company_code", "")))
            continue
        docx_path, attachment1_path, attachment2_path = map(Path, paths)
        absent = [
            str(path) for path in (docx_path, attachment1_path, attachment2_path)
            if not path.is_file()
        ]
        if absent:
            missing.extend(absent)
            continue
        allow_missing_ole = (
            result.get("ole_embedded") is False
            and bool(result.get("warnings"))
        )
        if not allow_missing_ole and not _has_embedded_attachments(docx_path):
            invalid.append(str(docx_path))
            continue
        folder = sanitize_filename(docx_path.stem)
        if folder in seen_folders:
            raise ValueError(
                f"批量交付正文标题重复: {folder} "
                f"({seen_folders[folder]} / {docx_path})"
            )
        seen_folders[folder] = str(docx_path)
        deliveries.append((folder, docx_path, attachment1_path, attachment2_path))

    if missing:
        raise FileNotFoundError("批量结果缺少待交付文件: " + ", ".join(missing))
    if invalid:
        raise ValueError("正文缺少内嵌 OLE 附件: " + ", ".join(invalid))
    if not deliveries:
        output_path.unlink(missing_ok=True)
        return {
            "path": str(output_path), "report_count": 0, "file_count": 0,
            "files": [], "missing": [],
            "ole_missing": sum(result.get("ole_embedded") is False for result in results),
        }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
            prefix=f".{output_path.name}.", suffix=".tmp",
            dir=output_path.parent, delete=False) as temporary:
        temporary_path = Path(temporary.name)
    files = []
    try:
        with zipfile.ZipFile(
                temporary_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for folder, docx_path, attachment1_path, attachment2_path in deliveries:
                for path in (docx_path, attachment1_path, attachment2_path):
                    arcname = f"{folder}/{path.name}"
                    archive.write(path, arcname=arcname)
                    files.append(arcname)
        temporary_path.replace(output_path)
    finally:
        temporary_path.unlink(missing_ok=True)
    return {
        "path": str(output_path),
        "report_count": len(deliveries),
        "file_count": len(files),
        "files": files,
        "missing": [],
        "ole_missing": sum(result.get("ole_embedded") is False for result in results),
    }


def account_workdir_name(company_code, period_start, period_end):
    """账套产物目录统一使用 code_start_end，避免不同期间互相覆盖。"""
    return f"{sanitize_filename(company_code)}_{period_start}_{period_end}"


def _available_cpu_count():
    """返回当前进程可用的 CPU 数，兼容不支持 affinity 的平台。"""
    try:
        return len(os.sched_getaffinity(0))
    except AttributeError:
        return os.cpu_count() or 1


def _csv_is_empty(path):
    if not path.is_file():
        return False
    try:
        return read_csv_compat(path, dtype=str).empty
    except pd.errors.EmptyDataError:
        return True


def _generate_banned_batch_item(task):
    """在独立进程中生成一个禁入供应商账套报告。"""
    account = task["account"]
    company_code = account["company_code"]
    workdir = task["workdir"]
    data1_path = workdir / "data1.csv"
    if _csv_is_empty(data1_path):
        return {
            "company_code": company_code,
            "company_name": account.get("company_name", ""),
            "period_start": task["period_start"],
            "period_end": task["period_end"],
            "status": "skipped",
            "error": "",
            "warnings": ["报支拦截明细为空，已跳过"],
            "workdir": str(workdir),
            "outputs": {},
            "duration_s": 0,
        }
    if _csv_is_empty(workdir / "data2.csv"):
        return {
            "company_code": company_code,
            "company_name": account.get("company_name", ""),
            "period_start": task["period_start"],
            "period_end": task["period_end"],
            "status": "skipped",
            "error": "",
            "warnings": ["报支流程明细为空，已跳过"],
            "workdir": str(workdir),
            "outputs": {},
            "duration_s": 0,
        }
    last_result = None
    for attempt in range(task["retries"] + 1):
        result = generate_report(
            workdir / "data1.csv",
            workdir / "data2.csv",
            task["period_start"],
            task["period_end"],
            workdir,
            task["template_path"],
            force=task["force"],
            company_code=company_code,
            skip_fetch=task["skip_fetch"],
            package_delivery=False,
            data4_path=workdir / "data4.csv",
            data5_path=workdir / "data5.csv",
            insights_only=task["insights_only"],
        )
        result["company_code"] = company_code
        result["company_name"] = account.get("company_name", "")
        result["period_start"] = task["period_start"]
        result["period_end"] = task["period_end"]
        result["workdir"] = str(workdir)
        last_result = result
        if result["status"] in {"success", "skipped"} or attempt == task["retries"]:
            break
        time.sleep(2 ** attempt)
    return last_result


def generate_banned_batch(accounts, period_start, period_end, base_dir=None, *,
                          workers=None, retries=3, skip_fetch=False, force=False,
                          dry_run=False, limit=0, template_path=None,
                          package_delivery=True, insights_only=False):
    """按 RPT03 公司清单批量生成禁入供应商报告。"""
    if limit and limit > 0:
        accounts = list(accounts)[:limit]
    base_dir = (
        runtime_output_path(path=base_dir) if base_dir
        else runtime_output_path(
            "banned_supplier", "batch", f"{period_start}_{period_end}"))
    base_dir.mkdir(parents=True, exist_ok=True)
    if insights_only:
        package_delivery = False
    template_path = Path(template_path) if template_path else (
        Path(__file__).resolve().parents[2] / "assets/templates/banned_supplier_settlement.md")

    if dry_run:
        return [{
            "company_code": account["company_code"],
            "company_name": account.get("company_name", ""),
            "period_start": str(period_start),
            "period_end": str(period_end),
            "status": "pending",
            "error": "",
            "workdir": str(base_dir / account_workdir_name(
                account["company_code"], period_start, period_end)),
            "outputs": {},
            "delivery_zip": str(default_delivery_zip_path(
                base_dir, period_start, period_end)),
        } for account in accounts]

    status_path = base_dir / "status.jsonl"
    summary_path = base_dir / "summary.csv"
    status_path.write_text("", encoding="utf-8")
    lock = threading.Lock()

    def record(result):
        with lock, open(status_path, "a", encoding="utf-8") as output:
            output.write(json.dumps(result, ensure_ascii=False) + "\n")

    def run_one(account):
        task = {
            "account": account,
            "workdir": base_dir / account_workdir_name(
                account["company_code"], period_start, period_end),
            "period_start": period_start,
            "period_end": period_end,
            "template_path": template_path,
            "force": force,
            "skip_fetch": skip_fetch,
            "retries": retries,
            "insights_only": insights_only,
        }
        last_result = _generate_banned_batch_item(task)
        record(last_result)
        return last_result

    if workers is None:
        workers = _available_cpu_count()
    worker_count = max(1, min(workers, len(accounts)))
    print(f"[禁入供应商批量] 进程数 {worker_count}")

    if worker_count > 1:
        with ProcessPoolExecutor(max_workers=worker_count) as executor:
            futures = [
                executor.submit(_generate_banned_batch_item, {
                    "account": account,
                    "workdir": base_dir / account_workdir_name(
                        account["company_code"], period_start, period_end),
                    "period_start": period_start,
                    "period_end": period_end,
                    "template_path": template_path,
                    "force": force,
                    "skip_fetch": skip_fetch,
                    "retries": retries,
                    "insights_only": insights_only,
                })
                for account in accounts
            ]
            results = []
            for future in as_completed(futures):
                result = future.result()
                record(result)
                results.append(result)
    else:
        results = [run_one(account) for account in accounts]

    write_batch_insights(
        results,
        base_dir / batch_insights_filename(period_start, period_end),
        period_start,
        period_end,
    )

    if package_delivery:
        delivery_zip = default_delivery_zip_path(base_dir, period_start, period_end)
        package = package_banned_batch_delivery(results, delivery_zip)
        for result in results:
            if result.get("outputs"):
                result["delivery_zip"] = package["path"]
    _write_summary(summary_path, results)
    if package_delivery and package["report_count"]:
        print(
            f"[禁入供应商批量] 交付zip: {package['path']}"
            f"（{package['report_count']} 家公司 / {package['file_count']} 个文件）"
        )
        if package["ole_missing"]:
            print(
                f"[警告] {package['ole_missing']} 个正文未内嵌 OLE 附件，"
                "对应 ZIP 文件夹中已包含三份独立 DOCX；详情见 summary.csv"
            )
    return results
