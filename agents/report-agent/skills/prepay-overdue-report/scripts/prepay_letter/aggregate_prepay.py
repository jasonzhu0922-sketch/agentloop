"""
预付账款超期数据聚合脚本。

读取 CSV 原始行数据，按供应商聚合，输出结构化 JSON 供模型填充模板。
"""
import argparse
import calendar
import json
import math
import sys
from pathlib import Path
from datetime import date, datetime

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.reporting.sandbox_paths import runtime_output_path, upload_input_path



# pandas 空单元格会读成 NaN，str(NaN) == 'nan'；数字型日期列会被读成 float（20260105.0）
_MISSING_DATE = {"", "nan", "none", "nat", "<na>", "null", "na"}
# API 返回的“无相关合同备案信息”占位：无合同截止日期
NO_EXPIRE_TEXT = "无相关合同备案信息"

# ===== 供应商排名口径（需要调整公式时改这里即可）=====
# 综合排名：按账套对每笔“未核销金额（人民币折算）× 超期天数”求和，降序排名
# 每张排名表仅列示前 20%（向上取整，至少 1 名）
RANKING_TOP_RATIO = 0.2
# 批量时间口径：查询月份最后一天 - 合同截止日（天数差），取每家最长超期记录
# ==============================================


def parse_date(s):
    """将 '20251104' 解析为 datetime；空白/缺失/非法日期返回 None。

    兼容 pandas 读成的 float（20260105.0 -> '20260105'）与字符串 'nan'。
    """
    if pd.isna(s):
        return None
    value = str(s).strip()
    if not value or value.lower() in _MISSING_DATE:
        return None
    if value.endswith(".0") and value[:-2].isdigit():
        value = value[:-2]
    if len(value) != 8 or not value.isdigit():
        return None
    try:
        return datetime.strptime(value, "%Y%m%d")
    except ValueError:
        return None


def _parse_date_series(series):
    """按行批量解析 YYYYMMDD，保持 parse_date 的兼容和失败语义。"""
    values = pd.Series(series).astype("string").str.strip()
    normalized = values.str.lower()
    values = values.mask(normalized.isin(_MISSING_DATE), pd.NA)
    canonical = values.str.replace(r"\.0$", "", regex=True)
    parsed = pd.to_datetime(canonical, format="%Y%m%d", errors="coerce")
    return pd.Series(parsed, index=values.index, dtype="datetime64[ns]")


def fmt_date(dt):
    if dt is None:
        return "未提供合同截止日"
    return f"{dt.year}年{dt.month}月{dt.day}日"


def fmt_month(dt):
    """输出'YYYY年M月'格式，用于合同时间跨度。"""
    if dt is None:
        return "日期缺失"
    return f"{dt.year}年{dt.month}月"


def _period_end(period):
    period = str(period or "").strip()
    if len(period) != 6 or not period.isdigit():
        raise ValueError(f"period 必须为 YYYYMM，实际为 {period!r}")
    year, month = int(period[:4]), int(period[4:6])
    if not 1 <= month <= 12:
        raise ValueError(f"period 月份不合法: {period}")
    return date(year, month, calendar.monthrange(year, month)[1])


def weighted_overdue_rmb_amt(df, period=None, report_date=None):
    """按基准日计算逐笔“未核销金额×超期天数”的和。"""
    basis = _period_end(period) if period else (
        report_date or datetime.now().date())
    df = pd.DataFrame(df)
    amounts = pd.to_numeric(df["RMB_AMT"], errors="coerce").fillna(0)
    expire_dates = _parse_date_series(df["EXPIRE_DATE"])
    overdue_days = (
        (pd.Timestamp(basis) - expire_dates).dt.days.clip(lower=0).fillna(0))
    return round(float((amounts * overdue_days).sum()), 2)


def _currency_of(series):
    """取一组行中出现最多的币种代码/名称；为空时返回空串。"""
    vals = series.astype(str).str.strip()
    vals = vals[vals != ""]
    if vals.empty:
        return ""
    return vals.value_counts().idxmax()


def _currency_mode_by_vendor(df, column):
    """按供应商取出现最多的币种；并列时保持首个出现顺序。"""
    values = df[column].astype(str).str.strip()
    valid = df.loc[values != "", ["VENDOR_NAME"]].copy()
    if valid.empty:
        return pd.Series(dtype=object, name=column)
    valid["_value"] = values[values != ""]
    counts = valid.groupby(["VENDOR_NAME", "_value"], sort=False).size()
    counts = counts.rename("_count").reset_index()
    counts = counts.sort_values(
        ["VENDOR_NAME", "_count"], ascending=[True, False], kind="mergesort")
    return counts.drop_duplicates("VENDOR_NAME").set_index("VENDOR_NAME")["_value"]


def _rank_items(items, key):
    """竞争排名：按 key 降序，相同值并列名次且后续跳过（1、2、2、4）。"""
    ordered = sorted(items, key=key, reverse=True)
    ranked = []
    prev_key = None
    prev_rank = 0
    for i, item in enumerate(ordered, 1):
        k = key(item)
        if prev_key is not None and k == prev_key:
            rank = prev_rank
        else:
            rank = i
            prev_rank = i
        prev_key = k
        ranked.append((rank, item))
    return ranked


def build_rankings(entities, report_date):
    """账套/实体排名（前 RANKING_TOP_RATIO）。

    entities：每个含 name / rmb_amt / record_count / max_overdue_days（可 None）/
              max_overdue_expire（可省略）。批量场景传入各输入账套的汇总情况。

    四张表：
    - by_amount：按未核销金额人民币折算（rmb_amt）降序；
    - by_count ：按记录笔数（record_count）降序；
    - by_time  ：按“查询月份最后一天-合同截止日”天数差取最长超期记录，降序；
    - overall  ：综合分 = ∑(每笔未核销金额 × 每笔超期天数)，降序排名；
      无合同截止日的记录超期天数按 0 计。
    """
    n = len(entities)
    empty = {
        "generated_date": str(report_date), "total_entities": 0, "top_n": 0,
        "by_amount": [], "by_count": [], "by_time": [], "overall": [],
    }
    if n == 0:
        return empty
    top_n = max(1, math.ceil(n * RANKING_TOP_RATIO))

    def composite(x):
        weighted = x.get("weighted_overdue_rmb_amt")
        if weighted is not None:
            return weighted
        days = x.get("max_overdue_days")
        return x["rmb_amt"] * (days or 0)

    by_amount = [
        {"rank": r, "name": x["name"], "rmb_amt": x["rmb_amt"]}
        for r, x in _rank_items(entities, lambda x: x["rmb_amt"])[:top_n]
    ]
    by_count = [
        {"rank": r, "name": x["name"], "record_count": x["record_count"]}
        for r, x in _rank_items(entities, lambda x: x["record_count"])[:top_n]
    ]
    time_entities = [x for x in entities if x.get("max_overdue_days") is not None]
    by_time = [
        {"rank": r, "name": x["name"], "overdue_days": x["max_overdue_days"],
         "expire_date": x.get("max_overdue_expire", "")}
        for r, x in _rank_items(time_entities, lambda x: x["max_overdue_days"])[:top_n]
    ]
    overall = [
        {"rank": r, "name": x["name"], "rmb_amt": x["rmb_amt"],
         "overdue_days": x["max_overdue_days"], "composite": round(composite(x), 2)}
        for r, x in _rank_items(entities, composite)[:top_n]
    ]
    return {
        "generated_date": str(report_date),
        "total_entities": n,
        "top_n": top_n,
        "by_amount": by_amount,
        "by_count": by_count,
        "by_time": by_time,
        "overall": overall,
    }


def aggregate(df, report_date=None, period=None, company_account=""):
    df = pd.DataFrame(df).copy()
    report_date = report_date or datetime.now().date()
    base_currency = str(company_account or "").strip().upper()
    # --- 解析日期列 ---
    # 形成日期（FASH_DATE）跨度：fash_start=最早，fash_end=最晚
    df["_fash"] = _parse_date_series(df["FASH_DATE"])
    # 合同有效期截止日仍用于 latest_expire；历史数据可能为空，排序时回退形成日期。
    df["_end"] = _parse_date_series(df["EXPIRE_DATE"])
    # “无相关合同备案信息”：无合同截止日期，需与普通缺失区分，报告中单独表述
    df["_no_expire"] = (df["EXPIRE_DATE"].astype(str).str.strip() == NO_EXPIRE_TEXT)
    df["ORI_ACCT_AMT"] = pd.to_numeric(df["ORI_ACCT_AMT"]).astype(float)
    df["RMB_AMT"] = pd.to_numeric(df["RMB_AMT"]).astype(float)
    df["YU_RADIO"] = pd.to_numeric(df["YU_RADIO"], errors="coerce").astype(float)
    # 新版含原币未核销余额 ACCT_AMT 与币种列；旧版回退为公司本位币口径
    if "ACCT_AMT" not in df.columns:
        df["ACCT_AMT"] = df["RMB_AMT"]
    df["ACCT_AMT"] = pd.to_numeric(df["ACCT_AMT"]).astype(float)
    if "CURRENCY_CODE" not in df.columns:
        default_currency = base_currency or "CNY"
        df["CURRENCY_CODE"] = default_currency
        df["CURRENCY_NAME"] = "人民币" if default_currency == "CNY" else default_currency
    df["CURRENCY_CODE"] = df["CURRENCY_CODE"].fillna("").astype(str).str.strip()
    df["CURRENCY_NAME"] = df["CURRENCY_NAME"].fillna("").astype(str).str.strip()

    # --- 全局汇总 ---
    supplier_names = df["VENDOR_NAME"].unique()
    currency_totals = []
    for (code, name), grp in df.groupby(["CURRENCY_CODE", "CURRENCY_NAME"], dropna=False):
        currency_totals.append({
            "currency_code": code,
            "currency_name": name,
            "total_acct_amt": round(float(grp["ACCT_AMT"].sum()), 2),
        })
    # 本位币在前，其余按币种代码排序（与附表分表顺序一致）；旧调用默认人民币在前。
    sort_currency = base_currency or "CNY"
    currency_totals.sort(
        key=lambda t: (
            str(t["currency_code"]).strip().upper() != sort_currency,
            str(t["currency_code"]).strip().upper(),
        )
    )

    # 账套级汇总指标（供批量 rankings.md 对比各账套）
    valid_ends_all = df.loc[df["_end"].notna(), "_end"]
    if not valid_ends_all.empty:
        earliest = valid_ends_all.min()
        account_max_overdue_days = int((report_date - earliest.date()).days)
        account_max_overdue_expire = fmt_date(earliest)
    else:
        account_max_overdue_days = None
        account_max_overdue_expire = ""

    result = {
        "total_supplier_count": len(supplier_names),
        "total_record_count": len(df),
        "total_ori_amt_wan": round(df["ORI_ACCT_AMT"].sum() / 1e4, 2),
        "total_rmb_amt_wan": round(df["RMB_AMT"].sum() / 1e4, 2),
        "total_rmb_amt": round(float(df["RMB_AMT"].sum()), 2),
        "total_weighted_overdue_rmb_amt": weighted_overdue_rmb_amt(
            df, period=period, report_date=report_date),
        "max_overdue_days": account_max_overdue_days,
        "max_overdue_expire": account_max_overdue_expire,
        "currency_totals": currency_totals,
        "company_account": base_currency,
        "suppliers": [],
        "company_name": df["COMPANY_CODE_CN"].iloc[0],
        "has_ar": bool((df["HAS_AR"] == "Y").any()),
    }

    # --- 按供应商聚合 ---
    order_nos = df["ORDER_NO"].astype(str).str.strip()
    contract_counts = (
        df.loc[order_nos != ""].groupby("VENDOR_NAME")["ORDER_NO"].nunique())
    currency_codes = _currency_mode_by_vendor(df, "CURRENCY_CODE")
    currency_names = _currency_mode_by_vendor(df, "CURRENCY_NAME")
    supplier_summary = df.groupby("VENDOR_NAME", sort=False).agg(
        record_count=("VENDOR_NAME", "size"),
        rmb_amt=("RMB_AMT", "sum"),
        ori_amt=("ORI_ACCT_AMT", "sum"),
        acct_amt=("ACCT_AMT", "sum"),
        yu_radio_min=("YU_RADIO", "min"),
        yu_radio_max=("YU_RADIO", "max"),
        fash_start=("_fash", "min"),
        fash_end=("_fash", "max"),
        latest_expire_dt=("_end", "max"),
        no_expire_count=("_no_expire", "sum"),
    )

    for name, row in supplier_summary.iterrows():
        latest_expire_dt = row["latest_expire_dt"]
        if pd.isna(latest_expire_dt):
            latest_expire_dt = None
        # 合同有效期截止日与形成日期都缺失时，用最小日期兜底保证排序不报错
        fash_end = row["fash_end"]
        sort_key = latest_expire_dt or (
            fash_end if pd.notna(fash_end) else datetime.min)
        # 合同份数按合同号（ORDER_NO）去重合并：一份合同多次预付款只算一份
        record_count = int(row["record_count"])
        n_contracts = int(contract_counts.get(name, record_count))
        # 合同截止日期口径：
        # - none ：全部行均返回“无相关合同备案信息” → 报告展示“无相关合同备案信息”
        # - mixed：部分行有截止日、部分行“无相关合同备案信息” → 报告展示
        #   “部分合同有效期至{最新截止日}，部分无相关合同备案信息”
        # - normal：其余情况（含历史缺失“未提供合同截止日”），保持原口径
        no_expire_count = int(row["no_expire_count"])
        if no_expire_count == record_count:
            expire_status = "none"
            latest_expire = NO_EXPIRE_TEXT
        elif no_expire_count > 0 and latest_expire_dt is not None:
            expire_status = "mixed"
            latest_expire = fmt_date(latest_expire_dt)
        else:
            expire_status = "normal"
            latest_expire = (
                fmt_date(latest_expire_dt) if latest_expire_dt else "未提供合同截止日")

        result["suppliers"].append({
            "name": name,
            "contract_count": n_contracts if n_contracts > 0 else record_count,
            "rmb_amt_wan": round(float(row["rmb_amt"]) / 1e4, 2),
            "ori_amt_wan": round(float(row["ori_amt"]) / 1e4, 2),
            "ori_amt": round(float(row["ori_amt"]), 2),
            "acct_amt": round(float(row["acct_amt"]), 2),
            "currency_code": currency_codes.get(name, ""),
            "currency_name": currency_names.get(name, ""),
            "yu_radio_min": (
                round(float(row["yu_radio_min"]), 4)
                if pd.notna(row["yu_radio_min"]) else None
            ),
            "yu_radio_max": (
                round(float(row["yu_radio_max"]), 4)
                if pd.notna(row["yu_radio_max"]) else None
            ),
            "fash_start": (
                fmt_month(row["fash_start"])
                if pd.notna(row["fash_start"]) else "日期缺失"
            ),
            "fash_end": (
                fmt_month(fash_end) if pd.notna(fash_end) else "日期缺失"
            ),
            "expire_status": expire_status,
            "latest_expire": latest_expire,
            "_sort_key": sort_key,
        })

    # 按合同有效期截止日从新到旧排列（单家多合同取最新日期），全部保留。
    # 指定本位币时，按币种分组并将本位币供应商放在最前，使正文与分币种附表顺序一致。
    result["suppliers"].sort(key=lambda x: x["_sort_key"], reverse=True)
    if base_currency:
        result["suppliers"].sort(
            key=lambda x: str(x.get("currency_code", "")).strip().upper()
        )
        result["suppliers"].sort(
            key=lambda x: str(x.get("currency_code", "")).strip().upper() != base_currency
        )
    for s in result["suppliers"]:
        s.pop("_sort_key", None)
    return result


def main():
    ap = argparse.ArgumentParser(description="聚合预付账款超期数据为 JSON")
    ap.add_argument("csv_path", nargs="?", default="data.csv")
    ap.add_argument("-o", "--output", default="aggregated.json")
    ap.add_argument("--no-dedup", action="store_true",
                    help="禁用默认去重（采集端重复行会导致笔数和金额虚增）")
    args = ap.parse_args()

    csv_path = upload_input_path(args.csv_path)
    output_path = runtime_output_path(path=args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    df = pd.read_csv(csv_path)
    raw_count = len(df)

    if not args.no_dedup:
        # 按业务关键字段去重，避免因 MONTH_DIF 等非业务列差异导致去重失效
        biz_cols = ["VENDOR_NAME", "ORI_ACCT_AMT", "YU_RADIO", "RMB_AMT", "EXPIRE_DATE"]
        df = df.drop_duplicates(subset=biz_cols)
        deduped_count = len(df)
        print(f"去重: {raw_count} -> {deduped_count} 行（按 {', '.join(biz_cols)}）")

    result = aggregate(df)
    result["raw_record_count"] = raw_count

    with output_path.open("w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
