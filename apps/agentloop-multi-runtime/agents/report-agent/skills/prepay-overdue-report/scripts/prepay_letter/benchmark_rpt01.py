#!/usr/bin/env python
"""Benchmark concurrent YFZK_RPT01 calls through Connector SDK."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import statistics
import sys
import threading
import time
from typing import Any


SKILL_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(SKILL_DIR))

from scripts.reporting.sandbox_paths import runtime_output_path
from scripts.fetch_connector_inputs import (
    ConnectorCaller,
    _busi_types,
    _default_call_connector,
    _invoke,
    _rpt01_params,
    document_rows,
    write_json,
)


def _unique_values(values: list[Any]) -> list[Any]:
    return list(dict.fromkeys(values))


def _parse_int_list(value: str, option: str) -> list[int]:
    try:
        parsed = [int(item.strip()) for item in value.split(",") if item.strip()]
    except ValueError as exc:
        raise ValueError(f"{option} 必须是逗号分隔的正整数") from exc
    if not parsed or any(item <= 0 for item in parsed):
        raise ValueError(f"{option} 必须是逗号分隔的正整数")
    return _unique_values(parsed)


def _parse_company_codes(values: list[str]) -> list[str]:
    codes = [
        item.strip()
        for value in values
        for item in value.split(",")
        if item.strip()
    ]
    if not codes:
        raise ValueError("至少提供一个公司代码")
    return _unique_values(codes)


def _percentile(values: list[float], percentile: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = max(0, math.ceil(len(ordered) * percentile) - 1)
    return ordered[index]


def _latency_summary(values: list[float]) -> dict[str, float | None]:
    if not values:
        return {
            "min": None,
            "p50": None,
            "p95": None,
            "max": None,
            "mean": None,
        }
    return {
        "min": min(values),
        "p50": _percentile(values, 0.50),
        "p95": _percentile(values, 0.95),
        "max": max(values),
        "mean": statistics.fmean(values),
    }


def _error_record(round_index: int, company_code: str, exc: Exception) -> dict[str, Any]:
    return {
        "round": round_index + 1,
        "company_code": company_code,
        "error_type": type(exc).__name__,
        "error": str(exc)[:500],
    }


def benchmark_rpt01(
    company_codes: list[str],
    period: str,
    *,
    worker_levels: list[int],
    rounds_per_worker: int = 1,
    company_flag: str = "集团外",
    expire_num: int = 1,
    busi_types: list[str] | None = None,
    latency_factor: float = 3.0,
    cooldown_seconds: float = 0.0,
    continue_on_failure: bool = False,
    call_connector: ConnectorCaller | None = None,
) -> dict[str, Any]:
    """Run synchronized RPT01 calls and return metrics without row data."""
    company_codes = _parse_company_codes(
        [str(code) for code in company_codes])
    if not re.fullmatch(r"\d{6}", str(period)):
        raise ValueError("period 必须是 YYYYMM")
    if not worker_levels or any(item <= 0 for item in worker_levels):
        raise ValueError("worker_levels 必须包含正整数")
    if rounds_per_worker <= 0:
        raise ValueError("rounds_per_worker 必须大于 0")
    if expire_num <= 0:
        raise ValueError("expire_num 必须大于 0")
    if latency_factor <= 0:
        raise ValueError("latency_factor 必须大于 0")
    if cooldown_seconds < 0:
        raise ValueError("cooldown_seconds 不能小于 0")

    caller = call_connector or _default_call_connector()
    busi_types = busi_types or []
    levels = _unique_values(sorted(worker_levels))
    level_results: list[dict[str, Any]] = []
    started_at = datetime.now(timezone.utc).isoformat()

    for level_index, worker_count in enumerate(levels):
        barrier = threading.Barrier(worker_count)
        call_results: list[dict[str, Any]] = []
        results_lock = threading.Lock()

        def call_worker(worker_index: int) -> None:
            for round_index in range(rounds_per_worker):
                company_code = company_codes[
                    (round_index * worker_count + worker_index)
                    % len(company_codes)
                ]
                params = _rpt01_params(
                    company_code,
                    period,
                    company_flag=company_flag,
                    expire_num=expire_num,
                    busi_types=busi_types,
                )
                try:
                    barrier.wait(timeout=30)
                except threading.BrokenBarrierError as exc:
                    with results_lock:
                        call_results.append({
                            "success": False,
                            "company_code": company_code,
                            "row_count": 0,
                            "latency_seconds": None,
                            "error": {
                                **_error_record(
                                    round_index, company_code, exc),
                                "error": "并发起跑栅栏超时或已损坏",
                            },
                        })
                    continue

                started = time.perf_counter()
                try:
                    rows = document_rows(_invoke(caller, "YFZK_RPT01", params))
                    latency = time.perf_counter() - started
                    with results_lock:
                        call_results.append({
                            "success": True,
                            "company_code": company_code,
                            "row_count": len(rows),
                            "latency_seconds": latency,
                        })
                except Exception as exc:
                    latency = time.perf_counter() - started
                    with results_lock:
                        call_results.append({
                            "success": False,
                            "company_code": company_code,
                            "row_count": 0,
                            "latency_seconds": latency,
                            "error": _error_record(
                                round_index, company_code, exc),
                        })

        level_started = time.perf_counter()
        with ThreadPoolExecutor(max_workers=worker_count) as executor:
            list(executor.map(call_worker, range(worker_count)))
        wall_seconds = time.perf_counter() - level_started

        latencies = [
            item["latency_seconds"]
            for item in call_results
            if item["success"]
        ]
        errors = [item["error"] for item in call_results if not item["success"]]
        level_result = {
            "workers": worker_count,
            "total_calls": worker_count * rounds_per_worker,
            "success_calls": len(latencies),
            "failure_calls": len(errors),
            "row_count": sum(item["row_count"] for item in call_results),
            "wall_seconds": wall_seconds,
            "latency_seconds": _latency_summary(latencies),
            "errors": errors,
        }
        level_results.append(level_result)

        is_last = level_index == len(levels) - 1
        if level_result["failure_calls"] and not continue_on_failure:
            break
        if not is_last and cooldown_seconds:
            time.sleep(cooldown_seconds)

    successful_levels = [
        item for item in level_results if item["failure_calls"] == 0
    ]
    last_all_success = (
        successful_levels[-1]["workers"] if successful_levels else None
    )
    baseline = next(
        (item for item in successful_levels if item["workers"] == min(levels)),
        successful_levels[0] if successful_levels else None,
    )
    baseline_latency = baseline["latency_seconds"]["p95"] if baseline else None
    latency_limit = (
        baseline_latency * latency_factor
        if baseline_latency is not None else None
    )
    estimated_max = None
    if latency_limit is not None:
        candidates = [
            item["workers"]
            for item in successful_levels
            if item["latency_seconds"]["p95"] is not None
            and item["latency_seconds"]["p95"] <= latency_limit
        ]
        estimated_max = max(candidates) if candidates else None

    return {
        "connector_id": "report-eplat-connector",
        "ctool_id": "YFZK_RPT01",
        "started_at": started_at,
        "period": period,
        "company_codes": company_codes,
        "company_flag": company_flag,
        "expire_num": expire_num,
        "busi_types": busi_types,
        "rounds_per_worker": rounds_per_worker,
        "latency_factor": latency_factor,
        "latency_limit_seconds": latency_limit,
        "levels": level_results,
        "last_all_success_workers": last_all_success,
        "estimated_max_workers": estimated_max,
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="通过 Connector SDK 梯度压测 YFZK_RPT01 并发")
    parser.allow_abbrev = False
    parser.add_argument(
        "--company-code", action="append", required=True,
        help="公司代码，可重复或逗号分隔；尽量提供不同代码")
    parser.add_argument("--period", required=True, help="会计期间 YYYYMM")
    parser.add_argument(
        "--worker-levels", default="1,2,4,8",
        help="并发梯度，如 1,2,4,8,16")
    parser.add_argument(
        "--rounds-per-worker", type=int, default=1,
        help="每个并发档位中每个 worker 串行请求次数")
    parser.add_argument("--company-flag", default="集团外")
    parser.add_argument("--expire-num", type=int, default=1)
    parser.add_argument("--busi-type", default="", help="逗号分隔业务类型")
    parser.add_argument(
        "--latency-factor", type=float, default=3.0,
        help="估算安全并发的 P95 耗时倍数，默认 3")
    parser.add_argument(
        "--cooldown-seconds", type=float, default=0.0,
        help="相邻并发档位之间的等待秒数")
    parser.add_argument(
        "--continue-on-failure", action="store_true",
        help="某档出现失败后继续测试更高并发")
    parser.add_argument("--output", type=Path, help="压测结果 JSON 路径")
    return parser


def main() -> None:
    args = _build_parser().parse_args()
    result = benchmark_rpt01(
        _parse_company_codes(args.company_code),
        args.period,
        worker_levels=_parse_int_list(args.worker_levels, "--worker-levels"),
        rounds_per_worker=args.rounds_per_worker,
        company_flag=args.company_flag,
        expire_num=args.expire_num,
        busi_types=_busi_types(args.busi_type),
        latency_factor=args.latency_factor,
        cooldown_seconds=args.cooldown_seconds,
        continue_on_failure=args.continue_on_failure,
    )
    if args.output:
        output_path = args.output
    else:
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        output_path = runtime_output_path(
            "prepay_overdue", f"rpt01_benchmark_{args.period}_{timestamp}.json")
    write_json(output_path, result)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise
