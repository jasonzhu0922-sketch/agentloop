"""Adapter from the upstream enterprise Skill client shape to report-agent."""
from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

from report_agent_runtime.mcp_client import ReportDataClient

_mcp_client: ReportDataClient | None = None


def _get_mcp_client() -> ReportDataClient:
    global _mcp_client
    if _mcp_client is None:
        _mcp_client = ReportDataClient()
    return _mcp_client


def configure_result_client(input_file):
    global _mcp_client
    _mcp_client = ReportDataClient(input_file=input_file)


def get_mcp_client() -> ReportDataClient:
    return _get_mcp_client()


def call_mcp(*, source: str, operation: str, arguments: dict, timeout: int = 30):
    """Call the platform-selected Report Data MCP.

    The time service is intentionally local and non-business; enterprise data
    always comes from the selected Report Data MCP.
    """
    if source == "time_service" and operation == "get_current_datetime":
        return datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds")
    payload = _get_mcp_client()(
        source=source,
        operation=operation,
        arguments=arguments,
    )
    return {"data": payload}

