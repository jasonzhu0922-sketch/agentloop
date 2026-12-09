"""内置预付账款超期提示模板与模板加载。

受保护 Skill 包会把 Markdown 资源加密落盘，脚本无法通过 Path.read_text
直接读取。默认模板随 Python 脚本内置；自定义模板仍按文件读取。
"""
from __future__ import annotations

from pathlib import Path


DEFAULT_TEMPLATE_PATH = (
    Path(__file__).resolve().parents[2]
    / "assets/templates/prepay_overdue.md"
)

DEFAULT_TEMPLATE = """# 关于预付账款超期提示

{完整公司名}：

根据集团穿透式管理要求，结合预付账款相关管理规定，共享中心梳理统计了贵公司近期预付账款长账龄情况如下：
截止Y年M月，贵公司{total_supplier_count}家集团外供应商{total_record_count}笔预付账款超合同有效期未核销，金额{total_rmb_amt_wan}万元，主要包括：

{{#suppliers}}
{序号}、{供应商名称}：{fash_start}至{fash_end}间按{预付比例下限}至{预付比例上限}不同比例预付{合同份数}份合同金额{预付金额}万元，合同有效期最晚至{最晚到期日}，截止M月末尚余{未核销金额}万元未核销。
{{/suppliers}}
（按未核销金额从大到小编号为 一、二、三……，使用汉字，有多少家写多少家）

{{#has_ar}}
{结束语序号}、上述供应商与贵公司有应收往来。
（注：结束语序号 = 供应商数量 + 1，使用汉字。仅当 has_ar 为 true 时出现此句）
{{/has_ar}}

建议贵司尽快核销或清理预付超期挂账，并提请关注与应收关联事项。

特此联络。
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
    return path.read_text(encoding="utf-8-sig")
