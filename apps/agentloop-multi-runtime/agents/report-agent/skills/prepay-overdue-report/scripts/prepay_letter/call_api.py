"""RPT01 legacy entry; all retrieval is delegated to the platform connector."""


def call_api(company_code, period, output_path="data.csv", expire_num=1, busi_type=[]):
    raise RuntimeError(
        "脚本内取数已停用：请使用 report-eplat-connector.ctool 调用 "
        "YFZK_RPT01，保存 JSON 后以 --data-json 离线生成"
    )
