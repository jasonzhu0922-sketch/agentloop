"""Read fixed report directory APIs and preserve source evidence."""
import argparse
import json
import re
from .connectors import Connector

PERIOD = re.compile(r"20[0-9]{2}(0[1-9]|1[0-2])")

DIRECTORY_SOURCES = {
    "catalog": {
        "kind": "ledger",
        "ctool_id": "YFZK_RPT02",
        "arguments": lambda period: {"params": {
            "companyFlag": "集团外",
            "updateTime": period,
            "companyCode": [],
            "expireMonthNum": "1",
            "shareCenterBranch": [],
            "shareCenterBranchCn": [],
        }},
    },
    "company-catalog": {
        "kind": "company",
        "ctool_id": "JR_RPT03",
        "arguments": lambda period: {"params": {
            "companyInnerCode": [],
            "yMonStart": period,
            "yMonEnd": period,
        }},
    },
}


def read_directory(action, period, connector=None):
    if action not in DIRECTORY_SOURCES:
        raise ValueError("目录 action 无效")
    if not isinstance(period, str) or not PERIOD.fullmatch(period):
        raise ValueError("目录期间必须为 YYYYMM")
    source = DIRECTORY_SOURCES[action]
    connector = connector or Connector()
    rows = connector(
        connector_id="report-eplat-connector",
        ctool_id=source["ctool_id"],
        arguments=source["arguments"](period),
    )
    calls = list(connector.calls)
    call = calls[-1] if calls else None
    return {
        "schema": "report-agent.directory/v1",
        "directoryKind": source["kind"],
        "period": period,
        "dataMode": connector.data_mode,
        "transport": connector.mode,
        "complete": True,
        "rowCount": len(rows),
        "rows": rows,
        "selectionGuidance": {
            "explicitCodeIsAuthoritative": True,
            "message": "目录仅用于发现范围。用户已提供明确报支公司代码时，必须原样传给报告接口，不得用管理合并编码替换。",
            "managementCodeFields": ["SECOND_INNER_CODE_GL", "companyInnerCode"],
            "reportCodeFields": ["COMPANY_CODE", "companyCode"],
        },
        "source": {
            "connector_id": "report-eplat-connector",
            "ctool_id": source["ctool_id"],
        },
        "connectorCalls": calls,
        "evidenceReceipt": {
            "schema": "agentloop.toolEvidenceReceipt/v1",
            "evidenceKinds": {
                "satisfied": ["source_summary", "record_counts"],
                "caveated": [],
                "failed": [],
            },
            "source": call,
        },
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=sorted(DIRECTORY_SOURCES))
    parser.add_argument("--period", required=True)
    args = parser.parse_args()
    connector = None
    try:
        connector = Connector()
        print(json.dumps(read_directory(args.action, args.period, connector=connector), ensure_ascii=False))
        return 0
    except Exception as exc:
        failure = {"schema": "report-agent.directory/v1", "status": "failed", "error": str(exc)}
        if hasattr(exc, "to_dict"):
            failure["error_detail"] = exc.to_dict()
        if connector is not None and connector.calls:
            failure["connectorCalls"] = connector.calls
        print(json.dumps(failure, ensure_ascii=False))
        return 2
