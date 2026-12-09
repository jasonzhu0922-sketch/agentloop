"""转 DOCX 前的报告校验与自动修复。

- 空报告 → 抛 ValueError
- 首行非标题（缺 #）→ 自动补为一级标题 "# "
- 残留模板占位符（如 {total_supplier_count} / {{#suppliers}}）→ `raise_on_issue=True` 时抛 ValueError
"""
import re

PLACEHOLDER_RE = re.compile(r"\{\{[^}]*\}\}|\{[A-Za-z_][A-Za-z0-9_]*\}")


def validate_report(text, raise_on_issue=True):
    """校验并修复报告 Markdown，返回 (fixed_text, issues)。

    issues 为修复/告警说明列表；校验不通过时抛 ValueError。
    """
    issues = []
    if not text or not text.strip():
        raise ValueError("报告为空，无法导出 DOCX")

    lines = text.splitlines()
    first_idx = next((i for i, l in enumerate(lines) if l.strip()), 0)
    if not re.match(r"^#{1,6}\s+", lines[first_idx].strip()):
        lines[first_idx] = "# " + lines[first_idx].lstrip()
        issues.append("标题缺少 # 标记，已自动补全为一级标题")

    fixed = "\n".join(lines)

    leftovers = sorted(set(PLACEHOLDER_RE.findall(fixed)))
    if leftovers:
        msg = f"报告残留模板占位符: {', '.join(leftovers[:10])}"
        if raise_on_issue:
            raise ValueError(msg)
        issues.append(msg)

    return fixed, issues
