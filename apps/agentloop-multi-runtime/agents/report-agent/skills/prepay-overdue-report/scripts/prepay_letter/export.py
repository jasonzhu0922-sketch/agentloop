"""导出：Markdown 转 DOCX（实现层 scripts/md_to_docx.py）。"""
import sys
from pathlib import Path

# prepay-overdue-report 根目录（保证 scripts 包可导入）
sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))

from scripts.md_to_docx import md_to_docx  # noqa: E402


def export_docx(md_path, output_path=None, csv_path=None, period=None,
                company_account="", table_rows=None, table_columns=None):
    """将 Markdown 报告导出为 DOCX；返回输出路径。"""
    return md_to_docx(
        md_path, output_path, csv_path, period,
        company_account=company_account,
        table_rows=table_rows,
        table_columns=table_columns)
