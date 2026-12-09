"""RPT02 legacy entry; all retrieval is delegated to the platform connector."""


API_NAME = "YFZK_RPT02"


def call_api_accounts(period, company_code=None, output_path="accounts.csv",
                      expire_num=1, region=None, branch=None, busi_type=None):
    raise RuntimeError(
        "脚本内取数已停用：请使用 report-eplat-connector.ctool 调用 "
        f"{API_NAME}，保存 JSON 后以 --account-json 或批量 manifest 离线生成"
    )
