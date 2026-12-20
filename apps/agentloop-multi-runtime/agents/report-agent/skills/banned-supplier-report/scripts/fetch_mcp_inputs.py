#!/usr/bin/env python
"""Fetch banned-supplier client inputs and persist complete JSON files."""
from __future__ import annotations

import argparse
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from contextlib import nullcontext
import json
import shlex
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable


SKILL_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_DIR))

from scripts.reporting.sandbox_paths import runtime_output_path
from scripts.reporting.periods import resolve_period_range
from scripts.abbr import match_company

from scripts.banned_supplier_settlement.batch import account_workdir_name
from scripts.banned_supplier_settlement.json_inputs import _json_page


McpCaller = Callable[..., Any]
PRIMARY_INPUT_CTOOLS = (("data1", "JR_RPT01"), ("data2", "JR_RPT02"))
DEFAULT_ATTACHMENT_WORKERS = 8
DEFAULT_RETRY_ATTEMPTS = 3
DEFAULT_RETRY_BACKOFF_SECONDS = 0.5
BILL_NO_FIELDS = ("BILL_NO", "billNo", "bill_no")
# JR_RPT01/JR_RPT02 expect the reporting company code (COMPANY_CODE).  The
# directory source may expose SECOND_INNER_CODE_GL/companyInnerCode instead;
# those are management-merge dimensions and must never be silently promoted to
# the report query parameter.
COMPANY_CODE_FIELDS = (
    "company_code",
    "COMPANY_CODE",
    "companyCode",
)
MANAGEMENT_CODE_FIELDS = (
    "SECOND_INNER_CODE_GL",
    "COMPANY_INNER_CODE",
    "companyInnerCode",
)
COMPANY_NAME_FIELDS = (
    "company_name",
    "companyInnerName",
    "SECOND_INNER_NAME_GL",
    "COMPANY_INNER_CODE_CN",
    "COMPANY_INNER_CODE_CNSHORT",
    "COMPANY_CODE_CN",
)

def _default_call_mcp() -> McpCaller:
    from report_agent_runtime.mcp_client import ReportDataClient
    return ReportDataClient()


def write_json(path: Path, document: Any) -> Path:
    """Atomically persist the complete client response document."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
                "w", encoding="utf-8", suffix=".json",
                dir=path.parent, delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(document, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        temporary.replace(path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return path


def _load_json(path: Path) -> Any:
    with Path(path).open(encoding="utf-8-sig") as handle:
        return json.load(handle)


def _load_valid_document(
    path: Path, *, require_rows: bool = False
) -> tuple[Any, list[dict[str, Any]]] | None:
    """Return a document and rows, or None when a reusable file is invalid."""
    try:
        document = _load_json(path)
        rows = document_rows(document)
    except (OSError, ValueError, TypeError, KeyError):
        return None
    if require_rows and not rows:
        return None
    return document, rows


def _document_at(
    path: Path, *, require_rows: bool = False
) -> list[dict[str, Any]] | None:
    loaded = _load_valid_document(path, require_rows=require_rows)
    return loaded[1] if loaded else None


def _validate_periods(period_start: str, period_end: str) -> tuple[str, str]:
    return resolve_period_range(
        period_start=period_start, period_end=period_end)


def _validate_attachment_batch_size(value: int) -> int:
    value = int(value)
    if value < 0:
        raise ValueError("attachment_batch_size 不能小于 0；0 表示一次提交全部")
    return value


def _validate_attachment_workers(value: int) -> int:
    value = int(value)
    if value <= 0:
        raise ValueError("attachment_workers 必须大于 0")
    return value


def _validate_retry_settings(
    attempts: int, backoff_seconds: float
) -> tuple[int, float]:
    attempts = int(attempts)
    backoff_seconds = float(backoff_seconds)
    if attempts <= 0:
        raise ValueError("retry_attempts 必须大于 0")
    if backoff_seconds < 0:
        raise ValueError("retry_backoff_seconds 不能小于 0")
    return attempts, backoff_seconds


def _validate_worker_settings(
    workers: int, max_inflight: int | None
) -> tuple[int, int]:
    workers = int(workers)
    if workers <= 0:
        raise ValueError("workers 必须大于 0")
    worker_default = workers * 2
    inflight = worker_default
    if max_inflight is not None:
        inflight = int(max_inflight)
    if inflight <= 0:
        inflight = worker_default
    return workers, inflight


def _unique_codes(values: list[str]) -> list[str]:
    return list(dict.fromkeys(values))


def document_rows(document: Any) -> list[dict[str, Any]]:
    """Extract normalized rows from the JSON shapes accepted by main.py."""
    _columns, rows, _explicit = _json_page(document)
    return rows


def _field_values(rows: list[dict[str, Any]], fields: tuple[str, ...]) -> list[str]:
    values: list[str] = []
    seen: set[str] = set()
    for row in rows:
        for field in fields:
            value = str(row.get(field, "")).strip()
            if value and value not in seen:
                values.append(value)
                seen.add(value)
                break
    return values


def _first_field(row: dict[str, Any], fields: tuple[str, ...]) -> str:
    for field in fields:
        value = str(row.get(field, "")).strip()
        if value:
            return value
    return ""


def _invoke(
    call_mcp: McpCaller,
    source: str,
    operation: str,
    params: dict[str, Any],
    *,
    wrap_params: bool = True,
    limit: threading.Semaphore | None = None,
    retry_attempts: int = DEFAULT_RETRY_ATTEMPTS,
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS,
) -> Any:
    attempts = max(1, int(retry_attempts))
    backoff_seconds = max(0.0, float(retry_backoff_seconds))
    for attempt in range(1, attempts + 1):
        try:
            with (limit if limit is not None else nullcontext()):
                return call_mcp(
                    source=source,
                    operation=operation,
                    arguments={"params": params} if wrap_params else params,
                )
        except Exception as exc:
            if attempt == attempts or not getattr(exc, "retryable", False):
                raise
            delay = backoff_seconds * (2 ** (attempt - 1))
            if delay:
                time.sleep(delay)
            print(
                f"[取数] {operation} 第 {attempt} 次调用失败，准备重试: {exc}",
                file=sys.stderr,
            )


def _mcp_client_page_paths(
    call_mcp: McpCaller,
    label: str,
    operation: str,
    bill_nos: list[str],
    output_dir: Path,
    batch_size: int,
    limit: threading.Semaphore | None = None,
    *,
    bill_field: str = "billNo",
    reuse_existing: bool = False,
    attachment_workers: int = 1,
    retry_attempts: int = DEFAULT_RETRY_ATTEMPTS,
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS,
) -> tuple[list[Path], int, int, int]:
    if not bill_nos:
        raise ValueError(f"data1 中没有可用的 BILL_NO，无法调用 {operation}")
    batch_size = _validate_attachment_batch_size(batch_size)
    attachment_workers = _validate_attachment_workers(attachment_workers)
    retry_attempts, retry_backoff_seconds = _validate_retry_settings(
        retry_attempts, retry_backoff_seconds)
    batches = [bill_nos]
    if batch_size > 0:
        batches = [
            bill_nos[index:index + batch_size]
            for index in range(0, len(bill_nos), batch_size)
        ]

    expected_paths: list[Path] = []
    for page in range(1, len(batches) + 1):
        suffix = "" if len(batches) == 1 else f"-page{page:03d}"
        expected_paths.append(output_dir / f"{label}{suffix}.json")

    results: list[tuple[Path, int] | None] = [None] * len(batches)
    pending: list[tuple[int, list[str], Path]] = []
    reused_pages = 0
    for index, (values, path) in enumerate(zip(batches, expected_paths)):
        rows = _document_at(path) if reuse_existing else None
        if rows is not None:
            results[index] = (path, len(rows))
            reused_pages += 1
        else:
            pending.append((index, values, path))

    def fetch_page(item: tuple[int, list[str], Path]) -> tuple[int, Path, int]:
        index, values, path = item
        document = _invoke(
            call_mcp,
            "supplier-attachments",
            operation,
            {bill_field: values, "companyCode": []},
            wrap_params=False,
            limit=limit,
            retry_attempts=retry_attempts,
            retry_backoff_seconds=retry_backoff_seconds,
        )
        write_json(path, document)
        return index, path, len(document_rows(document))

    if len(pending) == 1:
        index, path, rows = fetch_page(pending[0])
        results[index] = (path, rows)
    elif pending:
        worker_count = min(attachment_workers, len(pending))
        with ThreadPoolExecutor(max_workers=worker_count) as executor:
            for index, path, rows in executor.map(fetch_page, pending):
                results[index] = (path, rows)

    paths: list[Path] = []
    row_count = 0
    for result in results:
        if result is None:
            raise RuntimeError(f"{label} 分页结果缺失")
        path, rows = result
        paths.append(path)
        row_count += rows
    return paths, sum(len(batch) for batch in batches), row_count, reused_pages


def _data4_paths(
    call_mcp: McpCaller,
    bill_nos: list[str],
    output_dir: Path,
    batch_size: int,
    limit: threading.Semaphore | None = None,
    **kwargs,
) -> tuple[list[Path], int, int, int]:
    return _mcp_client_page_paths(
        call_mcp, "data4", "S_BZ_OC_996", bill_nos, output_dir, batch_size,
        limit, **kwargs
    )


def _data5_paths(
    call_mcp: McpCaller,
    bill_nos: list[str],
    output_dir: Path,
    batch_size: int,
    limit: threading.Semaphore | None = None,
    **kwargs,
) -> tuple[list[Path], int, int, int]:
    return _mcp_client_page_paths(
        call_mcp, "data5", "S_BZ_OC_995", bill_nos, output_dir, batch_size,
        limit, bill_field="billNos", **kwargs
    )


def _relative_to_runtime(path: Path) -> str:
    try:
        return str(path.relative_to(runtime_output_path()))
    except ValueError:
        return str(path)


class NoSettlementRecords(RuntimeError):
    """Both complete primary results are empty. No attachment inputs exist."""


def _fetch_primary_inputs(
    call_mcp: McpCaller,
    query_params: dict[str, Any],
    output_dir: Path,
    limit: threading.Semaphore | None = None,
    retry_attempts: int = DEFAULT_RETRY_ATTEMPTS,
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS,
) -> tuple[dict[str, Any], dict[str, Path], dict[str, int]]:
    """Fetch JR_RPT01/JR_RPT02 concurrently and persist each response.

    The two MCP operations are independent (data2 never feeds data4), so they are issued
    in parallel; the persisted order stays data1 then data2.
    """
    documents: dict[str, Any] = {}
    saved_paths: dict[str, Path] = {}
    counts: dict[str, int] = {}
    with ThreadPoolExecutor(max_workers=len(PRIMARY_INPUT_CTOOLS)) as executor:
        pending = [
            (
                label,
                operation,
                executor.submit(
                    _invoke,
                    call_mcp,
                    "finance-reports",
                    operation,
                    query_params,
                    limit=limit,
                    retry_attempts=retry_attempts,
                    retry_backoff_seconds=retry_backoff_seconds,
                ),
            )
            for label, operation in PRIMARY_INPUT_CTOOLS
        ]
        for label, operation, future in pending:
            document = future.result()
            rows = document_rows(document)
            documents[label] = document
            saved_paths[label] = write_json(
                output_dir / f"{label}.json", document)
            counts[label] = len(rows)
    # Resolve both futures first. An empty first page must never hide a
    # failed or missing independent source.
    if not any(counts.values()):
        raise NoSettlementRecords("该期间两项供应商结算查询均返回 0 条记录")
    if not all(counts.values()):
        raise RuntimeError(f"结算主数据不完整，不能认定本期无记录：{counts}")
    return documents, saved_paths, counts


def _saved_primary_inputs(
    output_dir: Path,
) -> tuple[dict[str, Any], dict[str, Path], dict[str, int]] | None:
    """Load a complete reusable data1/data2 pair; otherwise return None."""
    paths = {label: output_dir / f"{label}.json" for label, _ in PRIMARY_INPUT_CTOOLS}
    documents: dict[str, Any] = {}
    counts: dict[str, int] = {}
    for label, path in paths.items():
        loaded = _load_valid_document(path, require_rows=True)
        if loaded is None:
            return None
        documents[label], rows = loaded
        counts[label] = len(rows)
    return documents, paths, counts


def fetch_single(
    company_code: str,
    period_start: str,
    period_end: str,
    output_dir: str | Path | None = None,
    *,
    attachment_batch_size: int = 0,
    attachment_workers: int = DEFAULT_ATTACHMENT_WORKERS,
    reuse_existing: bool = False,
    retry_attempts: int = DEFAULT_RETRY_ATTEMPTS,
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS,
    call_mcp: McpCaller | None = None,
    limit: threading.Semaphore | None = None,
) -> dict[str, Any]:
    """Fetch one company and save complete JSON inputs under runtime output."""
    started_at = time.perf_counter()
    period_start, period_end = _validate_periods(period_start, period_end)
    attachment_batch_size = _validate_attachment_batch_size(attachment_batch_size)
    attachment_workers = _validate_attachment_workers(attachment_workers)
    retry_attempts, retry_backoff_seconds = _validate_retry_settings(
        retry_attempts, retry_backoff_seconds)
    company_code = str(company_code or "").strip()
    if not company_code:
        raise ValueError("单公司取数必须提供 company_code")
    caller = call_mcp or _default_call_mcp()
    output_dir = runtime_output_path(
        path=output_dir or account_workdir_name(
            company_code, period_start, period_end))

    query_params = {
        "companyCode": company_code,
        "yMonStart": period_start,
        "yMonEnd": period_end,
    }
    primary_started_at = time.perf_counter()
    saved = _saved_primary_inputs(output_dir) if reuse_existing else None
    if saved is None:
        documents, saved_paths, counts = _fetch_primary_inputs(
            caller,
            query_params,
            output_dir,
            limit,
            retry_attempts=retry_attempts,
            retry_backoff_seconds=retry_backoff_seconds,
        )
        primary_reused = False
    else:
        documents, saved_paths, counts = saved
        primary_reused = True
    primary_seconds = time.perf_counter() - primary_started_at

    bill_nos = _field_values(document_rows(documents["data1"]), BILL_NO_FIELDS)
    data4_started_at = time.perf_counter()
    data4_paths, requested, data4_rows, reused_data4_pages = _data4_paths(
        caller,
        bill_nos,
        output_dir,
        attachment_batch_size,
        limit,
        reuse_existing=reuse_existing,
        attachment_workers=attachment_workers,
        retry_attempts=retry_attempts,
        retry_backoff_seconds=retry_backoff_seconds,
    )
    data4_seconds = time.perf_counter() - data4_started_at
    data5_started_at = time.perf_counter()
    data5_paths, requested, data5_rows, reused_data5_pages = _data5_paths(
        caller,
        bill_nos,
        output_dir,
        attachment_batch_size,
        limit,
        reuse_existing=reuse_existing,
        attachment_workers=attachment_workers,
        retry_attempts=retry_attempts,
        retry_backoff_seconds=retry_backoff_seconds,
    )
    data5_seconds = time.perf_counter() - data5_started_at
    script_paths = {
        "data1": _relative_to_runtime(saved_paths["data1"]),
        "data2": _relative_to_runtime(saved_paths["data2"]),
        "data4": [_relative_to_runtime(path) for path in data4_paths],
        "data5": [_relative_to_runtime(path) for path in data5_paths],
    }
    command = [
        "python", "banned-supplier-report/scripts/main.py",
        "--company-code", company_code,
        "--period-start", period_start,
        "--period-end", period_end,
        "--data1-json", script_paths["data1"],
        "--data2-json", script_paths["data2"],
    ]
    for path in script_paths["data4"]:
        command.extend(["--data4-json", path])
    for path in script_paths["data5"]:
        command.extend(["--data5-json", path])

    return {
        "mode": "single",
        "company_code": company_code,
        "period_start": period_start,
        "period_end": period_end,
        "output_dir": str(output_dir),
        "data1": str(saved_paths["data1"]),
        "data2": str(saved_paths["data2"]),
        "data4": [str(path) for path in data4_paths],
        "data5": [str(path) for path in data5_paths],
        "script_paths": script_paths,
        "next_command": shlex.join(command),
        "row_counts": {
            **counts,
            "data4_request_bills": requested,
            "data4_rows": data4_rows,
            "data5_request_bills": requested,
            "data5_rows": data5_rows,
        },
        "reuse": {
            "primary": primary_reused,
            "data4_pages": reused_data4_pages,
            "data4_total_pages": len(data4_paths),
            "data5_pages": reused_data5_pages,
            "data5_total_pages": len(data5_paths),
        },
        "timing_seconds": {
            "primary": round(primary_seconds, 3),
            "data4": round(data4_seconds, 3),
            "data5": round(data5_seconds, 3),
            "total": round(time.perf_counter() - started_at, 3),
        },
    }


class FetchBatchError(RuntimeError):
    """批量公司取数失败，附带可编程访问的失败清单。"""

    def __init__(
        self,
        message: str,
        *,
        failed_companies: list[str],
        not_processed_companies: list[str] | None = None,
        status_path: Path | None = None,
    ) -> None:
        super().__init__(message)
        self.failed_companies = failed_companies
        self.not_processed_companies = not_processed_companies or []
        self.status_path = status_path


def fetch_batch(
    period_start: str,
    period_end: str,
    base_dir: str | Path | None = None,
    *,
    company_codes: list[str] | None = None,
    attachment_batch_size: int = 0,
    workers: int = 32,
    max_inflight: int | None = None,
    reuse_existing: bool = False,
    retry_attempts: int = DEFAULT_RETRY_ATTEMPTS,
    retry_backoff_seconds: float = DEFAULT_RETRY_BACKOFF_SECONDS,
    insights_only: bool = False,
    call_mcp: McpCaller | None = None,
) -> dict[str, Any]:
    """Fetch a company list and each company's complete JSON inputs.

    ``workers`` bounds how many companies are processed at once; ``max_inflight``
    bounds the total concurrent client calls across all companies and
    defaults to ``2 * workers`` (one data1 plus one data2 call per worker).
    """
    started_at = time.perf_counter()
    period_start, period_end = _validate_periods(period_start, period_end)
    attachment_batch_size = _validate_attachment_batch_size(attachment_batch_size)
    retry_attempts, retry_backoff_seconds = _validate_retry_settings(
        retry_attempts, retry_backoff_seconds)
    caller = call_mcp or _default_call_mcp()
    selected = _unique_codes([
        str(code).strip() for code in company_codes or [] if str(code).strip()
    ])
    accounts_document = _invoke(
        caller,
        "finance-reports",
        "JR_RPT03",
        {
            "companyInnerCode": selected,
            "yMonStart": period_start,
            "yMonEnd": period_end,
        },
        retry_attempts=retry_attempts,
        retry_backoff_seconds=retry_backoff_seconds,
    )
    account_rows = document_rows(accounts_document)
    if not account_rows:
        raise RuntimeError("JR_RPT03 返回空结果")

    if base_dir:
        base_dir = runtime_output_path(path=base_dir)
    else:
        base_dir = runtime_output_path(
            "banned_supplier", "batch", f"{period_start}_{period_end}")
    accounts_path = write_json(base_dir / "accounts.json", accounts_document)
    returned_codes: set[str] = set()
    companies_by_code: dict[str, str] = {}
    duplicate_company_codes: list[str] = []
    for row in account_rows:
        company_code = _first_field(row, COMPANY_CODE_FIELDS)
        if not company_code:
            management_code = _first_field(row, MANAGEMENT_CODE_FIELDS)
            if management_code:
                raise ValueError(
                    "JR_RPT03 仅返回管理合并编码 "
                    f"{management_code}，不能直接作为 JR_RPT01/JR_RPT02 的 companyCode；"
                    "请提供报支公司 COMPANY_CODE，或先建立明确的代码映射"
                )
            continue
        returned_codes.add(company_code)
        if company_code in companies_by_code:
            duplicate_company_codes.append(company_code)
            continue
        companies_by_code[company_code] = _first_field(
            row, COMPANY_NAME_FIELDS)

    if selected:
        missing_codes = [code for code in selected if code not in returned_codes]
        if missing_codes:
            raise ValueError(
                "JR_RPT03 未返回指定公司代码: " + ", ".join(missing_codes))
        selected_set = set(selected)
        companies_by_code = {
            code: name for code, name in companies_by_code.items()
            if code in selected_set
        }
    if not companies_by_code:
        raise RuntimeError(
            "JR_RPT03 结果中没有可用于报告查询的 COMPANY_CODE/company_code/companyCode；"
            "不能把 SECOND_INNER_CODE_GL/companyInnerCode 管理合并编码当作 companyCode")

    worker_count, inflight = _validate_worker_settings(workers, max_inflight)
    limit = threading.Semaphore(inflight)

    def fetch_company(item: tuple[str, str]) -> dict[str, Any]:
        company_code, company_name = item
        result = fetch_single(
            company_code,
            period_start,
            period_end,
            base_dir / account_workdir_name(
                company_code, period_start, period_end),
            attachment_batch_size=attachment_batch_size,
            reuse_existing=reuse_existing,
            retry_attempts=retry_attempts,
            retry_backoff_seconds=retry_backoff_seconds,
            attachment_workers=1,
            call_mcp=caller,
            limit=limit,
        )
        return {
            "company_code": company_code,
            "company_name": company_name,
            "data1": _relative_to_runtime(Path(result["data1"])),
            "data2": _relative_to_runtime(Path(result["data2"])),
            "data4": [
                _relative_to_runtime(Path(path)) for path in result["data4"]
            ],
            "data5": [
                _relative_to_runtime(Path(path)) for path in result["data5"]
            ],
            "reuse": result["reuse"],
        }

    with ThreadPoolExecutor(max_workers=worker_count) as executor:
        futures: dict[Future[dict[str, Any]], tuple[str, str]] = {
            executor.submit(fetch_company, item): item
            for item in companies_by_code.items()
        }
        company_results: dict[str, dict[str, Any]] = {}
        for future in as_completed(futures):
            company_code, company_name = futures[future]
            try:
                company_results[company_code] = future.result()
            except Exception as exc:
                failed_companies = [company_code]
                not_processed_companies: list[str] = []
                statuses: list[dict[str, Any]] = [{
                    "company_code": company_code,
                    "company_name": company_name,
                    "status": "failed",
                    "error": str(exc),
                }]
                for other_future in futures:
                    if other_future is future or not other_future.done():
                        continue
                    other_code, other_name = futures[other_future]
                    try:
                        other_future.result()
                    except Exception as other_exc:
                        failed_companies.append(other_code)
                        statuses.append({
                            "company_code": other_code,
                            "company_name": other_name,
                            "status": "failed",
                            "error": str(other_exc),
                        })
                for pending_future in futures:
                    if pending_future is future or pending_future.done():
                        continue
                    if pending_future.cancel():
                        pending_code, pending_name = futures[pending_future]
                        not_processed_companies.append(pending_code)
                        statuses.append({
                            "company_code": pending_code,
                            "company_name": pending_name,
                            "status": "not_processed",
                            "error": "前序公司取数失败，任务已取消",
                        })
                status_path: Path | None = base_dir / "fetch_status.json"
                try:
                    write_json(status_path, statuses)
                except Exception:
                    status_path = None
                detail = f"公司 {company_code}: {exc}"
                if not_processed_companies:
                    detail += "；未处理: " + ", ".join(not_processed_companies)
                if status_path is not None:
                    detail += f"；诊断: {status_path}"
                raise FetchBatchError(
                    f"批量取数失败: {detail}",
                    failed_companies=failed_companies,
                    not_processed_companies=not_processed_companies,
                    status_path=status_path,
                ) from exc
    companies = [company_results[code] for code in companies_by_code]
    manifest_path = write_json(
        base_dir / "manifest.json",
        {"accounts": _relative_to_runtime(accounts_path), "companies": companies},
    )
    script_manifest = _relative_to_runtime(manifest_path)
    script_base_dir = _relative_to_runtime(base_dir)
    next_command = shlex.join([
        "python", "banned-supplier-report/scripts/main.py",
        "--batch",
        "--period-start", period_start,
        "--period-end", period_end,
        "--input-manifest", script_manifest,
        "--base-dir", script_base_dir,
        "--workers", "8",
        *(["--insights-only"] if insights_only else []),
    ])
    return {
        "mode": "batch",
        "period_start": period_start,
        "period_end": period_end,
        "base_dir": str(base_dir),
        "accounts": str(accounts_path),
        "manifest": str(manifest_path),
        "script_accounts": _relative_to_runtime(accounts_path),
        "script_manifest": script_manifest,
        "script_base_dir": script_base_dir,
        "next_command": next_command,
        "insights_only": insights_only,
        "company_count": len(companies),
        "company_codes": list(companies_by_code),
        "duplicate_company_codes": duplicate_company_codes,
        "accounts_rows": len(account_rows),
        "duration_seconds": round(time.perf_counter() - started_at, 3),
    }


def _company_codes(value: str | None) -> list[str]:
    return _unique_codes([
        item.strip()
        for item in str(value or "").split(",")
        if item.strip()
    ])


def _resolve_company_code(parser: argparse.ArgumentParser, args) -> None:
    company_code = str(args.company_code or "").strip()
    if not args.company_name or company_code:
        return
    abbr_match, abbr_candidates = match_company(args.company_name)
    if abbr_match is not None:
        print(
            f"[解析] 公司简称匹配: {abbr_match.code} {abbr_match.name} "
            f"(关键词: {abbr_match.keyword})"
        )
        args.company_code = abbr_match.code
        return
    if abbr_candidates:
        print("[解析] 公司简称匹配到多个候选：")
        for candidate in abbr_candidates:
            print(
                f"  {candidate.code} {candidate.name} "
                f"(关键词: {candidate.keyword})"
            )
        parser.error("公司名称匹配到多个公司；请补充 --company-code")
    parser.error("未在 assets/abbr.xlsx 中匹配到该公司；请补充 --company-code")


def main() -> None:
    started_at = time.perf_counter()
    parser = argparse.ArgumentParser(
        description="通过 ReportDataClient 取数并在工作区保存完整 JSON",
        allow_abbrev=False,
    )
    parser.add_argument(
        "--company-code",
        default="",
        help="公司代码 companyCode；多个公司用逗号分隔")
    parser.add_argument(
        "--company-name",
        help="单公司全称或 assets/abbr.xlsx 中的简称；唯一命中时解析为公司代码")
    parser.add_argument("--period-start", required=True, help="起始期间 YYYYMM")
    parser.add_argument("--period-end", required=True, help="截止期间 YYYYMM")
    parser.add_argument("--output-dir", help="单公司输出目录短名")
    parser.add_argument("--base-dir", help="批量输出根目录短名")
    parser.add_argument(
        "--attachment-batch-size", type=int, default=0,
        help="data4 每次请求的 billNo 数量；0 表示一次提交全部")
    parser.add_argument(
        "--attachment-workers", type=int, default=DEFAULT_ATTACHMENT_WORKERS,
        help="单公司 data4 分页并发数，默认 8")
    parser.add_argument(
        "--workers", type=int, default=32,
        help="批量取数并发数，默认 32")
    parser.add_argument(
        "--max-inflight", type=int, default=None,
        help="全部并发取数调用上限，默认 2×workers")
    parser.add_argument(
        "--retry-attempts", type=int, default=DEFAULT_RETRY_ATTEMPTS,
        help="每个 ReportDataClient 调用的最大尝试次数，默认 3")
    parser.add_argument(
        "--retry-backoff", type=float,
        default=DEFAULT_RETRY_BACKOFF_SECONDS,
        help="ReportDataClient 重试退避基数秒，默认 0.5")
    parser.add_argument(
        "--reuse-existing", action="store_true",
        help="显式复用完整 data1/data2 和已存在的 data4 分页")
    parser.add_argument(
        "--insights-only", action="store_true",
        help="下游仅生成批量洞察 JSON，不生成正文报告")
    args = parser.parse_args()
    if args.workers <= 0:
        parser.error("--workers 必须大于 0")
    if args.max_inflight is not None and args.max_inflight <= 0:
        parser.error("--max-inflight 必须大于 0")
    try:
        _validate_periods(args.period_start, args.period_end)
        _validate_attachment_batch_size(args.attachment_batch_size)
        _validate_attachment_workers(args.attachment_workers)
        _validate_retry_settings(args.retry_attempts, args.retry_backoff)
    except ValueError as exc:
        parser.error(str(exc))

    _resolve_company_code(parser, args)

    codes = _company_codes(args.company_code)
    # 唯一公司标识优先：即使带 --insights-only，也按单公司取数，
    # 下游将生成单公司报告而不是批量洞察。
    # 多公司跟随 --insights-only；缺省不带该参数，直接生成批量报告。
    if len(codes) > 1:
        result = fetch_batch(
            args.period_start,
            args.period_end,
            args.base_dir,
            company_codes=codes,
            attachment_batch_size=args.attachment_batch_size,
            workers=args.workers,
            max_inflight=args.max_inflight,
            reuse_existing=args.reuse_existing,
            retry_attempts=args.retry_attempts,
            retry_backoff_seconds=args.retry_backoff,
            insights_only=args.insights_only,
        )
    elif codes:
        result = fetch_single(
            codes[0],
            args.period_start,
            args.period_end,
            args.output_dir,
            attachment_batch_size=args.attachment_batch_size,
            attachment_workers=args.attachment_workers,
            reuse_existing=args.reuse_existing,
            retry_attempts=args.retry_attempts,
            retry_backoff_seconds=args.retry_backoff,
        )
    else:
        result = fetch_batch(
            args.period_start,
            args.period_end,
            args.base_dir,
            attachment_batch_size=args.attachment_batch_size,
            workers=args.workers,
            max_inflight=args.max_inflight,
            reuse_existing=args.reuse_existing,
            retry_attempts=args.retry_attempts,
            retry_backoff_seconds=args.retry_backoff,
            insights_only=args.insights_only,
        )

    print(json.dumps(result, ensure_ascii=False, indent=2))
    print(f"[取数] 耗时: {time.perf_counter() - started_at:.2f}s")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
