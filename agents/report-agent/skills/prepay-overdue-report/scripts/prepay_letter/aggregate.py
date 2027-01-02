"""聚合：按供应商去重聚合（实现层 prepay_letter/aggregate_prepay.py）。"""
import csv
import io
import json
from pathlib import Path

from .aggregate_prepay import aggregate

BIZ_COLS = ["VENDOR_NAME", "ORI_ACCT_AMT", "YU_RADIO", "RMB_AMT", "EXPIRE_DATE"]


def load_normalized_csv(csv_path, no_dedup=False):
    """一次读取 CSV，生成聚合与 DOCX 共用的规范化数据。

    dataframe 保留 pandas 类型，供聚合计算；rows 保留 CSV 文本值，供附表展示。
    去重以 dataframe 口径为准，并通过原始行索引同步过滤附表 rows。
    """
    import pandas as pd

    csv_path = Path(csv_path)
    csv_text = csv_path.read_text(encoding="utf-8-sig")
    dataframe = pd.read_csv(io.StringIO(csv_text))
    raw_count = len(dataframe)

    with io.StringIO(csv_text) as source:
        reader = csv.DictReader(source)
        rows = list(reader)
        fieldnames = list(reader.fieldnames or [])

    if not no_dedup:
        dataframe = dataframe.drop_duplicates(subset=BIZ_COLS)
        rows = [rows[index] for index in dataframe.index]
        print(f"去重: {raw_count} -> {len(dataframe)} 行（按 {', '.join(BIZ_COLS)}）")
    return {
        "dataframe": dataframe,
        "rows": rows,
        "fieldnames": fieldnames,
        "raw_count": raw_count,
    }


def aggregate_file(csv_path, output_path, no_dedup=False, report_date=None,
                   period=None, company_account="", normalized=None):
    """聚合 CSV 或规范化缓存，输出 JSON；返回聚合结果 dict。

    API 已按会计期间筛选超期记录，脚本不再做期间过滤。
    report_date：账套级最长超期指标“基准日期-截止日”用的基准日期，缺省今天；
    period：综合排名逐笔加权指标的查询月份，按月末计算超期天数。
    """
    if normalized is None:
        normalized = load_normalized_csv(csv_path, no_dedup=no_dedup)
    df = normalized["dataframe"]
    raw_count = normalized["raw_count"]
    result = aggregate(
        df, report_date=report_date, period=period,
        company_account=company_account)
    result["raw_record_count"] = raw_count
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    return result
