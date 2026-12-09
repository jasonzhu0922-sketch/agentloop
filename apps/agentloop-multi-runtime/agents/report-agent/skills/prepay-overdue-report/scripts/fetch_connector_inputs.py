#!/usr/bin/env python
"""Fetch prepay-overdue connector inputs and persist complete JSON files."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Callable


SKILL_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_DIR))

from scripts.reporting.sandbox_paths import runtime_output_path
from scripts.reporting.agent_contract import emit_agent_contract

from scripts.abbr import match_company
from scripts.prepay_letter.json_inputs import _json_page, build_manifest


ConnectorCaller = Callable[..., Any]
COMPANY_CODE_COLUMNS = ("COMPANY_CODE", "company_code", "companyInnerCode")
COMPANY_NAME_COLUMNS = (
    "COMPANY_CODE_CN",
    "company_code_cn",
    "COMPANY_NAME",
    "company_name",
)


def _default_call_connector() -> ConnectorCaller:
    try:
        from connectors import call_connector
    except ImportError as exc:
        raise RuntimeError(
            "缺少 connectors SDK；请在 XAgent skill runtime 中执行本脚本"
        ) from exc
    return call_connector


def write_json(path: Path, document: Any) -> Path:
    """Atomically persist a complete JSON document."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
            "w", encoding="utf-8", suffix=".json",
            dir=path.parent, delete=False) as handle:
        json.dump(document, handle, ensure_ascii=False, separators=(",", ":"))
        handle.write("\n")
        temporary = Path(handle.name)
    temporary.replace(path)
    return path


def document_rows(document: Any) -> list[dict[str, Any]]:
    _columns, rows, _explicit = _json_page(document)
    return rows


def _invoke(
    call_connector: ConnectorCaller,
    ctool_id: str,
    params: dict[str, Any],
) -> Any:
    return call_connector(
        connector_id="report-eplat-connector",
        ctool_id=ctool_id,
        arguments={"params": params},
    )


def _fetch_rows(
    call_connector: ConnectorCaller,
    ctool_id: str,
    params: dict[str, Any],
) -> list[dict[str, Any]]:
    return document_rows(_invoke(call_connector, ctool_id, params))


def _timed_fetch_rows(
    call_connector: ConnectorCaller,
    ctool_id: str,
    params: dict[str, Any],
) -> tuple[list[dict[str, Any]], float, float]:
    """Return rows plus connector and local JSON parsing seconds."""
    started = time.perf_counter()
    document = _invoke(call_connector, ctool_id, params)
    connector_seconds = time.perf_counter() - started
    parse_started = time.perf_counter()
    rows = document_rows(document)
    return rows, connector_seconds, time.perf_counter() - parse_started


def _write_merged_rows(path: Path, rows: list[dict[str, Any]]) -> Path:
    return write_json(path, rows)


def _first_field(row: dict[str, Any], columns: tuple[str, ...]) -> str:
    for column in columns:
        value = str(row.get(column, "") or "").strip()
        if value:
            return value
    return ""


def _rpt01_params(
    company_code: str | list[str],
    period: str,
    *,
    company_flag: str,
    expire_num: int,
    busi_types: list[str],
) -> dict[str, Any]:
    return {
        "companyFlag": company_flag,
        "companyCode": [company_code] if isinstance(company_code, str) else list(company_code),
        "expireMonthNum": expire_num,
        "updateTime": period,
        "busiType": busi_types,
    }


def _rpt02_params(
    period: str,
    *,
    company_flag: str,
    expire_num: int,
    company_codes: list[str] | None = None,
    region: str | None = None,
) -> dict[str, Any]:
    return {
        "companyFlag": company_flag,
        "updateTime": period,
        "companyCode": company_codes or [],
        "expireMonthNum": str(expire_num),
        "shareCenterBranch": [],
        "shareCenterBranchCn": [region] if region else [],
    }


def fetch_single(
    company_code: str,
    period: str,
    *,
    output_dir: str | Path | None = None,
    company_flag: str = "集团外",
    expire_num: int = 1,
    busi_types: list[str] | None = None,
    call_connector: ConnectorCaller | None = None,
) -> dict[str, Any]:
    """Fetch one account and save complete JSON inputs under runtime output."""
    company_code = str(company_code or "").strip()
    if not company_code:
        raise ValueError("单账套取数必须提供 company_code")
    caller = call_connector or _default_call_connector()
    busi_types = busi_types or []
    if output_dir is None:
        output_dir = runtime_output_path(
            "prepay_overdue", f"{company_code}_{period}")
    else:
        output_dir = runtime_output_path(path=output_dir)

    account_rows = _fetch_rows(
        caller,
        "YFZK_RPT02",
        _rpt02_params(
            period,
            company_flag=company_flag,
            expire_num=expire_num,
            company_codes=[company_code],
        ),
    )
    if not account_rows:
        raise RuntimeError("YFZK_RPT02 返回空结果")
    account_path = _write_merged_rows(output_dir / "account.json", account_rows)

    data_rows = _fetch_rows(
        caller,
        "YFZK_RPT01",
        _rpt01_params(
            company_code,
            period,
            company_flag=company_flag,
            expire_num=expire_num,
            busi_types=busi_types,
        ),
    )
    data_path = _write_merged_rows(output_dir / "data.json", data_rows)
    return {
        "mode": "single",
        "company_code": company_code,
        "period": period,
        "output_dir": str(output_dir),
        "account": str(account_path),
        "account_rows": len(account_rows),
        "data": str(data_path),
        "data_rows": len(data_rows),
    }


def fetch_region(
    period: str,
    region: str,
    *,
    base_dir: str | Path | None = None,
    company_flag: str = "集团外",
    expire_num: int = 1,
    busi_types: list[str] | None = None,
    workers: int = 32,
    fetch_mode: str = "one-shot",
    call_connector: ConnectorCaller | None = None,
) -> dict[str, Any]:
    """Fetch a region's accounts and every company's RPT01 rows."""
    region = str(region or "").strip()
    if not region:
        raise ValueError("批量取数必须提供 region，禁止拉取全集")
    caller = call_connector or _default_call_connector()
    busi_types = busi_types or []
    if base_dir is None:
        base_dir = runtime_output_path("prepay_overdue", f"batch_{period}")
    else:
        base_dir = runtime_output_path(path=base_dir)

    total_started = time.perf_counter()
    account_rows, rpt02_call_seconds, rpt02_parse_seconds = _timed_fetch_rows(
        caller,
        "YFZK_RPT02",
        _rpt02_params(
            period,
            company_flag=company_flag,
            expire_num=expire_num,
            region=region,
        ),
    )
    account_write_started = time.perf_counter()
    if not account_rows:
        raise RuntimeError("YFZK_RPT02 返回空结果")
    accounts_path = _write_merged_rows(base_dir / "accounts.json", account_rows)
    account_write_seconds = time.perf_counter() - account_write_started

    companies_by_code: dict[str, dict[str, Any]] = {}
    for row in account_rows:
        code = _first_field(row, COMPANY_CODE_COLUMNS)
        if not code:
            continue
        if code in companies_by_code:
            raise ValueError(f"accounts 中公司代码重复: {code}")
        companies_by_code[code] = {
            "company_name": _first_field(row, COMPANY_NAME_COLUMNS),
            "data_path": None,
        }
    if not companies_by_code:
        raise RuntimeError("accounts JSON 中未解析到公司代码")

    if fetch_mode not in {"parallel", "one-shot"}:
        raise ValueError("fetch_mode 只支持 parallel 或 one-shot")

    company_codes = list(companies_by_code)
    split_write_started = time.perf_counter()
    if fetch_mode == "one-shot":
        grouped_rows: dict[str, list[dict[str, Any]]] = {
            code: [] for code in company_codes
        }
        all_rows, rpt01_call_seconds, rpt01_parse_seconds = _timed_fetch_rows(
            caller,
            "YFZK_RPT01",
            _rpt01_params(
                company_codes,
                period,
                company_flag=company_flag,
                expire_num=expire_num,
                busi_types=busi_types,
            ),
        )
        for row in all_rows:
            code = _first_field(row, COMPANY_CODE_COLUMNS)
            if not code:
                raise ValueError(
                    "one-shot RPT01 返回行缺少公司代码，无法按公司拆分")
            if code not in grouped_rows:
                raise ValueError(f"RPT01 返回清单外公司: {code}")
            grouped_rows[code].append(row)
        for code, data_rows in grouped_rows.items():
            workdir = base_dir / f"{code}_{period}"
            companies_by_code[code]["data_path"] = write_json(
                workdir / f"{code}.json", data_rows)
        rpt01_calls = 1
    else:
        worker_count = max(1, int(workers))

        def fetch_company(
                item: tuple[str, dict[str, Any]],
        ) -> tuple[Path, float, float]:
            company_code, company = item
            workdir = base_dir / f"{company_code}_{period}"
            data_rows, call_seconds, parse_seconds = _timed_fetch_rows(
                caller,
                "YFZK_RPT01",
                _rpt01_params(
                    company_code,
                    period,
                    company_flag=company_flag,
                    expire_num=expire_num,
                    busi_types=busi_types,
                ),
            )
            data_path = write_json(workdir / f"{company_code}.json", data_rows)
            company["data_path"] = data_path
            return data_path, call_seconds, parse_seconds

        if worker_count == 1:
            fetch_results = [
                fetch_company(item) for item in companies_by_code.items()
            ]
        else:
            with ThreadPoolExecutor(max_workers=worker_count) as executor:
                fetch_results = list(
                    executor.map(fetch_company, companies_by_code.items())
                )
        rpt01_calls = len(company_codes)
        rpt01_call_seconds = max(item[1] for item in fetch_results)
        rpt01_parse_seconds = sum(item[2] for item in fetch_results)
    split_write_seconds = time.perf_counter() - split_write_started

    manifest_started = time.perf_counter()
    manifest_path = build_manifest(
        accounts_path,
        [
            path
            for company in companies_by_code.values()
            if (path := company["data_path"]) is not None
        ],
        base_dir / f"manifest_{period}.json",
        period,
        region=region,
    )
    manifest_seconds = time.perf_counter() - manifest_started
    total_seconds = time.perf_counter() - total_started
    timing_seconds = {
        "rpt02_call": round(rpt02_call_seconds, 3),
        "rpt02_parse": round(rpt02_parse_seconds, 3),
        "rpt01_call": round(rpt01_call_seconds, 3),
        "rpt01_parse": round(rpt01_parse_seconds, 3),
        "rpt01_phase": round(split_write_seconds, 3),
        "manifest": round(manifest_seconds, 3),
        "total": round(total_seconds, 3),
    }
    return {
        "mode": "region",
        "period": period,
        "region": region,
        "base_dir": str(base_dir),
        "accounts": str(accounts_path),
        "accounts_rows": len(account_rows),
        "company_count": len(companies_by_code),
        "fetch_mode": fetch_mode,
        "rpt01_calls": rpt01_calls,
        "timing_seconds": timing_seconds,
        "manifest": str(manifest_path),
    }


def _busi_types(value: str | None) -> list[str]:
    return [
        item.strip()
        for item in str(value or "").split(",")
        if item.strip()
    ]


def _resolve_company_name(name: str) -> tuple[str, str]:
    """Resolve a company name abbreviation to (code, full_name)."""
    match, candidates = match_company(name)
    if match is not None:
        return match.code, match.name
    if candidates:
        detail = "; ".join(
            f"{item.code} {item.name}" for item in candidates)
        raise ValueError(
            f"公司名称有歧义: {name}，请从以下选项中选择: {detail}")
    raise ValueError(f"公司名称未找到映射: {name}")


def main() -> None:
    started_at = time.perf_counter()
    parser = argparse.ArgumentParser(
        description="通过 Connector SDK 取数并在工作区保存完整 JSON",
        allow_abbrev=False,
    )
    parser.add_argument("--company-code", help="单账套公司代码")
    parser.add_argument(
        "--company-name",
        help="单账套公司名称或简称；自动查表解析为 company_code")
    parser.add_argument("--period", required=True, help="会计期间 YYYYMM")
    parser.add_argument("--region", help="批量共享中心分支中文名，如 上海")
    parser.add_argument("--output-dir", help="单账套输出目录短名")
    parser.add_argument("--base-dir", help="批量输出根目录短名")
    parser.add_argument("--company-flag", default="集团外")
    parser.add_argument("--expire-num", type=int, default=1)
    parser.add_argument("--busi-type", default="", help="逗号分隔业务类型")
    parser.add_argument(
        "--workers", type=int, default=32,
        help="地区批量 RPT01 并发数，默认 32")
    parser.add_argument(
        "--fetch-mode", choices=("parallel", "one-shot"), default="one-shot",
        help="地区批量取数模式：one-shot 一次性传入全部公司代码，parallel 逐公司并发")
    args = parser.parse_args()
    if args.workers <= 0:
        parser.error("--workers 必须大于 0")

    company_code = args.company_code
    if not company_code and args.company_name:
        company_code, _ = _resolve_company_name(args.company_name)

    if company_code:
        result = fetch_single(
            company_code,
            args.period,
            output_dir=args.output_dir,
            company_flag=args.company_flag,
            expire_num=args.expire_num,
            busi_types=_busi_types(args.busi_type),
        )
    else:
        result = fetch_region(
            args.period,
            args.region or "",
            base_dir=args.base_dir,
            company_flag=args.company_flag,
            expire_num=args.expire_num,
            busi_types=_busi_types(args.busi_type),
            fetch_mode=args.fetch_mode,
        )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if timing := result.get("timing_seconds"):
        print(
            "[取数计时] "
            f"RPT02 call={timing['rpt02_call']:.3f}s "
            f"parse={timing['rpt02_parse']:.3f}s; "
            f"RPT01 call={timing['rpt01_call']:.3f}s "
            f"parse={timing['rpt01_parse']:.3f}s; "
            f"RPT01 phase={timing['rpt01_phase']:.3f}s; "
            f"manifest={timing['manifest']:.3f}s"
        )
    print(f"[取数] 耗时: {time.perf_counter() - started_at:.2f}s")
    emit_agent_contract(
        "fetch", "NEXT_COMMAND_ONLY: python prepay-overdue-report/scripts/main.py")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
