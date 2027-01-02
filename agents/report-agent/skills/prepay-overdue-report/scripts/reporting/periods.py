"""预付账款报告期间口径。

统一使用：
- period_start：YYYYMM，统计起始月（含）
- period_end：YYYYMM，统计截止月（含）

单月报告允许二者相等；跨期报告允许不同。CLI 只使用 --period；
本模块保留范围解析能力供内部流水线复用。
"""
from __future__ import annotations

import re
from datetime import date, timedelta

PERIOD_RE = re.compile(r"^\d{6}$")


def _validate(period, name="period"):
    period = str(period)
    if not PERIOD_RE.fullmatch(period):
        raise ValueError(f"{name} 必须为 YYYYMM，实际为 {period!r}")
    year, month = int(period[:4]), int(period[4:6])
    if not 1 <= month <= 12:
        raise ValueError(f"{name} 月份不合法: {period}")
    return period


def previous_month(today=None):
    """返回当前月份前一个月的 YYYYMM；today 仅用于测试注入。"""
    current_day = date.today() if today is None else today
    previous_day = current_day.replace(day=1) - timedelta(days=1)
    return f"{previous_day.year:04d}{previous_day.month:02d}"


def month_label(period):
    """YYYYMM → YYYY年M月，月份不带前导零。"""
    period = _validate(period)
    return f"{period[:4]}年{int(period[4:6]):d}月"


def period_range_label(period_start, period_end):
    """期间展示：单月返回一个月；跨期返回“起始至截止”。"""
    start, end = _validate(period_start, "period_start"), _validate(period_end, "period_end")
    if start > end:
        raise ValueError(f"period_start 不能晚于 period_end: {start} > {end}")
    if start == end:
        return month_label(start)
    return f"{month_label(start)}至{month_label(end)}"


def resolve_period_range(period=None, *, period_start=None, period_end=None):
    """解析并校验期间，返回 (period_start, period_end)。

    两种合法输入：
    - period：单值期间，返回 start == end；
    - period_start + period_end：显式起止期间。

    不做季度起点、结束期间等自动推导。两类参数混用直接报错。
    """
    old = _validate(period, "period") if period else None
    start = _validate(period_start, "period_start") if period_start else None
    end = _validate(period_end, "period_end") if period_end else None

    if old and (start or end):
        raise ValueError("period 与 period_start/period_end 不能混用")
    if old:
        return old, old
    if not start and not end:
        raise ValueError("缺少期间：请提供 period，或同时提供 period_start/period_end")
    if not start:
        raise ValueError("缺少 period_start")
    if not end:
        raise ValueError("缺少 period_end")
    if start > end:
        raise ValueError(f"period_start 不能晚于 period_end: {start} > {end}")
    return start, end
