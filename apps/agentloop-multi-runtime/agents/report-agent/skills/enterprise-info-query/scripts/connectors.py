"""Adapter from the upstream enterprise Skill connector shape to report-agent."""
from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

from report_agent_runtime.connectors import Connector

_connector: Connector | None = None


def _get_connector() -> Connector:
    global _connector
    if _connector is None:
        _connector = Connector()
    return _connector


def get_connector() -> Connector:
    return _get_connector()


def call_connector(*, connector_id: str, operation: str, arguments: dict, timeout: int = 30):
    """Call one declared source operation through the host's audited Connector.

    The time service is intentionally local and non-business; enterprise data
    always crosses the declared ``enterprise-info`` Connector boundary.
    """
    if connector_id == "time_service" and operation == "get_current_datetime":
        return datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds")
    payload = _get_connector()(
        connector_id=connector_id,
        # The host still accepts its legacy protocol keyword; it is deliberately
        # hidden behind this Skill-facing operation adapter.
        ctool_id=operation,
        arguments=arguments,
    )
    return {"data": payload}

