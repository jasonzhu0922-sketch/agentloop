"""prepay_letter 路径与 LLM 配置。

本包位于 prepay-overdue-report/scripts/prepay_letter/ 下（标准技能架构：可执行代码放 scripts/）。
"""
import os
from pathlib import Path

from dotenv import load_dotenv
from scripts.reporting.sandbox_paths import runtime_output_path

# prepay-overdue-report/ 目录
SKILL_DIR = Path(__file__).resolve().parent.parent.parent
# 项目根目录（prepay-overdue-report 的父目录）
PROJECT_DIR = SKILL_DIR.parent
ASSETS_DIR = SKILL_DIR / "assets"
TEMPLATES_DIR = ASSETS_DIR / "templates"
# 兼容常量；所有实际生成入口仍在调用时通过 runtime_output_path() 动态解析。
PRODUCTS_DIR = runtime_output_path()
# 预付账款超期提示专用产物目录
PREPAY_PRODUCTS_DIR = PRODUCTS_DIR / "prepay_overdue"
SCRIPTS_DIR = SKILL_DIR / "scripts"
TEMPLATE_PATH = TEMPLATES_DIR / "prepay_overdue.md"
# 账套-邮箱映射（可独立维护，也可在账套清单中直接加 email 列）
EMAIL_MAP_PATH = Path(os.getenv(
    "UPLOAD_INPUT_PATH", PROJECT_DIR
)) / "recipients.csv"

# 批量开发调试：仅处理账套清单前 N 条（0=全部）
BATCH_LIMIT = 0


def load_env():
    """加载项目根目录 .env。

    override=True：以 .env 为唯一权威源，覆盖环境中已存在的同名变量，
    保证修改 .env 后无需重启/清理 shell 环境即可生效（热更新）。
    """
    load_dotenv(PROJECT_DIR / ".env", override=True)


def get_llm_config():
    """返回 LLM 配置 dict；未配置 key 时抛错。"""
    load_env()
    api_key = os.getenv("LLM_API_KEY")
    if not api_key:
        raise RuntimeError("未配置 LLM_API_KEY，请在 .env 中设置")
    return {
        "api_key": api_key,
        "base_url": os.getenv("LLM_BASE_URL"),
        "model": os.getenv("LLM_MODEL", "gpt-4o"),
    }
