"""账套信息：从 YFZK_RPT02 按公司代码拉取/解析账套清单。

RPT02 返回的列名按宝信平台通用命名兼容（COMPANY_CODE / COMPANY_CODE_CN），
如实际接口列名不同，调整 parse_accounts_csv 中的候选列即可。
"""
from pathlib import Path

# from . import call_api_accounts as _api  # noqa: E402
from . import config  # noqa: E402
from scripts.reporting.sandbox_paths import runtime_output_path, upload_input_path

# 候选列名：公司代码 / 公司名称 / 期间
CODE_COLS = ("COMPANY_CODE", "company_code", "ACCOUNT_CODE", "account_code")
NAME_COLS = ("COMPANY_CODE_CN", "company_code_cn", "COMPANY_NAME", "company_name", "ACCOUNT_NAME", "account_name")
PERIOD_COLS = ("PERIOD", "period", "UPDATE_TIME", "update_time")
BRANCH_COLS = ("SHARE_CENTER_BRANCH_CN", "share_center_branch_cn")
EMAIL_COLS = ("EMAIL", "email", "EMAILS", "emails", "USER_EMAIL", "user_email")
CC_COLS = ("CC", "cc", "CC_EMAILS", "cc_emails")
ACCOUNT_COLS = ("COMPANY_ACCOUNT", "company_account")


def parse_accounts_csv(csv_path, period=""):
    """把 RPT02 返回的账套 CSV 解析为账套清单列表。

    每项：{company_code, company_name, company_account, period, note, emails, cc_emails}；
    公司代码为空的行跳过。
    """
    import pandas as pd

    dataframe = pd.read_csv(upload_input_path(csv_path), dtype=str).fillna("")
    if dataframe.empty:
        return []

    code_col = next((column for column in CODE_COLS if column in dataframe.columns), None)
    if code_col is None:
        raise ValueError(
            "Accounts CSV from RPT02 is missing the company code column; "
            f"actual columns: {list(dataframe.columns)}"
        )
    name_col = next((column for column in NAME_COLS if column in dataframe.columns), None)
    period_col = next((column for column in PERIOD_COLS if column in dataframe.columns), None)
    branch_col = next((column for column in BRANCH_COLS if column in dataframe.columns), None)
    email_col = next((column for column in EMAIL_COLS if column in dataframe.columns), None)
    cc_col = next((column for column in CC_COLS if column in dataframe.columns), None)
    account_col = next((column for column in ACCOUNT_COLS if column in dataframe.columns), None)

    accounts = []
    for _, row in dataframe.iterrows():
        company_code = str(row[code_col]).strip()
        if not company_code:
            continue
        accounts.append({
            "company_code": company_code,
            "company_name": str(row[name_col]).strip() if name_col else "",
            "company_account": str(row[account_col]).strip() if account_col else "",
            "period": (
                str(period or row.get(period_col, "")).strip()
                if period_col else str(period or "").strip()
            ),
            "note": "RPT02 账套全集",
            "share_center_branch_cn": str(row[branch_col]).strip() if branch_col else "",
            "emails": str(row[email_col]).strip() if email_col else "",
            "cc_emails": str(row[cc_col]).strip() if cc_col else "",
        })
    return accounts


def fetch_account(company_code, period=None, output_path=None, region=None):
    """按公司代码从 RPT02 拉取账套信息，保存 CSV 并返回账套清单。"""
    output_path = (
        runtime_output_path(path=output_path) if output_path
        else runtime_output_path("prepay_overdue", "accounts.csv"))
    rows = _api.call_api_accounts(
        period or None,
        company_code=company_code,
        output_path=str(output_path),
        region=region,
    )
    if rows is None:
        raise RuntimeError(f"RPT02 accounts API fetch failed; CSV not saved: {output_path}")
    return parse_accounts_csv(output_path, period or "")


def fetch_accounts(period=None, output_path=None, company_codes=None, region=None):
    """拉取账套清单；必须提供公司代码或地区，不允许拉取账套全集。"""
    codes = list(company_codes or [])
    region = list(region) if isinstance(region, (list, tuple)) else ([region] if region else [])
    if not codes and not region:
        raise ValueError(
            "RPT02 requires company_code or region; for batch generation, "
            "pass a local accounts list (accounts.csv)"
        )
    accounts = []
    if codes:
        for company_code in codes:
            accounts.extend(
                fetch_account(company_code, period, output_path, region=region or None)
            )
    else:
        output_path = (
            runtime_output_path(path=output_path) if output_path
            else runtime_output_path("prepay_overdue", "accounts.csv"))
        rows = _api.call_api_accounts(
            period or None,
            company_code=None,
            output_path=str(output_path),
            region=region,
        )
        if rows is None:
            raise RuntimeError(f"RPT02 accounts API fetch failed; CSV not saved: {output_path}")
        accounts = parse_accounts_csv(output_path, period or "")
    return accounts


def lookup_account(company_code, accounts_csv="accounts.csv"):
    """从 RPT02 账套 CSV 反查公司信息，找不到返回 None。"""
    path = upload_input_path(accounts_csv)
    if not path.exists():
        return None
    for account in parse_accounts_csv(path, ""):
        if account["company_code"] == str(company_code):
            return {
                "company_code": account["company_code"],
                "company_name": account["company_name"],
                "company_account": account.get("company_account", ""),
                "share_center_branch_cn": account.get("share_center_branch_cn", ""),
                "emails": account.get("emails", ""),
                "cc_emails": account.get("cc_emails", ""),
            }
    return None


def lookup_branch_cn(company_code, accounts_csv="accounts.csv", period=""):
    """从 RPT02 账套 CSV 反查共享中心分支，找不到返回空串。"""
    info = lookup_account(company_code, accounts_csv)
    return info.get("share_center_branch_cn", "") if info else ""
