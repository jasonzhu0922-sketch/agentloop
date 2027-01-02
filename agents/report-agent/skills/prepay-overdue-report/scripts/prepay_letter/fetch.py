"""取数：从宝信平台拉取预付账款明细（实现层 prepay_letter/call_api.py）。"""
from .call_api import call_api


def fetch_data(company_code, period, output_path="data.csv"):
    """拉取指定账套数据并保存为 CSV。返回原始数据（失败时返回 None）。"""
    return call_api(company_code, period, output_path)
