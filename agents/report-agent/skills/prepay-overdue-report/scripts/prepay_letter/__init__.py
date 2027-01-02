"""prepay_letter：预付账款超期提示函可复用生成库。

标准技能架构下可执行代码位于 scripts/ 下，本包在 prepay-overdue-report/scripts/prepay_letter/。
任何中枢使用方式：

    import sys
    sys.path.insert(0, "prepay-overdue-report")  # 或其绝对路径
    from scripts.prepay_letter import generate_one, generate_batch

对外能力：
  generate_one     单账套完整流水线
  generate_batch   多账套批量生成（清单驱动 + 状态跟踪 + 重试 + 汇总）
  fetch_data / aggregate_file / render_report / export_docx  各步骤函数
"""
import sys
from pathlib import Path

# 保证 scripts 实现层包可被本包导入（prepay-overdue-report 根目录）
_SKILL_DIR = Path(__file__).resolve().parent.parent.parent
if str(_SKILL_DIR) not in sys.path:
    sys.path.insert(0, str(_SKILL_DIR))

from . import config  # noqa: E402,F401
from .accounts import (  # noqa: E402
    fetch_account, fetch_accounts, lookup_account, lookup_branch_cn, parse_accounts_csv,
)
from .aggregate import aggregate_file  # noqa: E402
from .batch import (  # noqa: E402
    default_delivery_zip_path, generate_batch, load_accounts,
    package_batch_docx, write_summary,
)
from .export import export_docx  # noqa: E402
from .mailer import (  # noqa: E402,F401
    build_email_targets, get_smtp_config, load_email_map,
    parse_email_addresses, send_generated_reports, send_report_email,
)
from .fetch import fetch_data  # noqa: E402
from .fill import build_prompt, fill, parse_query  # noqa: E402
from .render import (  # noqa: E402
    render_rankings_md, render_report, validate_prepared_report,
)
from .pipeline import default_workdir, docx_filename, generate_one, period_label  # noqa: E402
from .validate import validate_report  # noqa: E402

__all__ = [
    "config", "fetch_account", "fetch_accounts", "lookup_account", "lookup_branch_cn", "parse_accounts_csv", "aggregate_file", "default_delivery_zip_path", "generate_batch", "load_accounts", "package_batch_docx", "write_summary",
    "export_docx", "fetch_data", "build_prompt", "fill", "parse_query",
    "render_report", "render_rankings_md", "validate_prepared_report",
    "build_email_targets", "get_smtp_config", "load_email_map",
    "parse_email_addresses", "send_generated_reports", "send_report_email",
    "default_workdir", "docx_filename", "generate_one", "period_label",
    "validate_report",
]
