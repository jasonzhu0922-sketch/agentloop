"""内置报告模板与模板加载。

受保护 Skill 包会把 Markdown 资源加密落盘，脚本无法通过 Path.read_text
直接读取。默认模板随 Python 脚本内置；自定义 --template 仍按文件读取。
"""
from __future__ import annotations

from pathlib import Path

from scripts.reporting.text_io import read_text_compat


DEFAULT_TEMPLATE_PATH = (
    Path(__file__).resolve().parents[2]
    / "assets/templates/banned_supplier_settlement.md"
)

DEFAULT_TEMPLATE = """# 关于加强禁入供应商结算管理的提示

{公司名简称}：

{期间标签}，{涉及主体}涉及禁入供应商A家，标财拦截报支结算共B笔。其中结算复核表报支附件完整C笔，实际入账金额D万元，未提供结算复核表驳回报支E笔，被驳回金额F万元，主要包括：

{{#contains_sub}}
{序号}、{下属单位}：涉及禁入供应商x家，标财拦截报支y笔，{结算复核表情况}。
{{/contains_sub}}

{{#contains_no_sub}}
{序号}、供应商{供应商}：标财拦截报支x笔、实际入账金额y万元，{结算复核表情况}
{{/contains_no_sub}}

请相关单位配合尽快提供相关材料，并提请关注后续禁入供应商结算事项的风险。
特此联络。

附件：1.禁入供应商相关文件规定
     2.禁入供应商报支拦截情况
"""


def load_template(template_path=None) -> str:
    """读取模板；内置默认模板不依赖磁盘资源。"""
    if template_path is None:
        return DEFAULT_TEMPLATE
    path = Path(template_path)
    try:
        if path.resolve() == DEFAULT_TEMPLATE_PATH.resolve():
            return DEFAULT_TEMPLATE
    except OSError:
        pass
    return read_text_compat(path)
