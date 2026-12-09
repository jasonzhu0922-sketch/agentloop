"""禁入供应商取数旧入口；JR_RPT 系列统一由平台 connector 完成。"""
from __future__ import annotations

import argparse


ATTACHMENT_API = "S_BZ_OC_996"
AUDIT_FLAG_API = "S_BZ_OC_995"


def _disabled(api_name: str):
    raise RuntimeError(
        "脚本内取数已停用：请使用 report-eplat-connector.ctool 调用 "
        f"{api_name}，保存 JSON/CSV 后以对应离线参数交给 main.py"
    )


def _fetch_block(api_name, company_code, start, end, *, page_size):
    _disabled(api_name)


def _save_block(api_name, company_code, start, end, *, page_size,
                output_path, label):
    _disabled(api_name)


def _attachment_rows(payload):
    _disabled(ATTACHMENT_API)


def call_api_01(company_code, start, end, output_path="data1.csv"):
    """RPT01 legacy entry; retrieval belongs to the platform fetch tool."""
    _disabled("JR_RPT01")


def call_api_02(company_code, start, end, output_path="data2.csv"):
    """RPT02 legacy entry; retrieval belongs to the platform fetch tool."""
    _disabled("JR_RPT02")


def call_api_03(start, end, company_inner_codes=None, output_path="accounts.csv"):
    """RPT03 legacy entry; retrieval belongs to the platform fetch tool."""
    _disabled("JR_RPT03")


def call_api_04(bill_no, company_code=None, output_path="data4.csv"):
    """S_BZ_OC_996 legacy entry; retrieval belongs to the platform fetch tool."""
    if not bill_no:
        raise ValueError("S_BZ_OC_996 必须提供至少一个报支单号 billNo")
    _disabled(ATTACHMENT_API)


def call_api_05(bill_no, company_code=None, output_path="data5.csv"):
    """S_BZ_OC_995 legacy entry; retrieval belongs to the platform fetch tool."""
    if not bill_no:
        raise ValueError("S_BZ_OC_995 必须提供至少一个报支单号 billNo")
    _disabled(AUDIT_FLAG_API)


def fetch_report_data(company_code, period_start, period_end,
                      data1_path, data2_path):
    """Compatibility entry for callers that previously fetched CSV inline."""
    if not str(company_code or "").strip():
        raise ValueError("生成单报告数据必须提供公司/板块内部代码")
    _disabled("RPT01/RPT02")


def main():
    parser = argparse.ArgumentParser(
        description="禁入供应商取数旧入口；请改用 report-eplat-connector.ctool",
        allow_abbrev=False,
    )
    parser.parse_args()
    _disabled("RPT01/RPT02/RPT03/S_BZ_OC_995/S_BZ_OC_996")


if __name__ == "__main__":
    main()
