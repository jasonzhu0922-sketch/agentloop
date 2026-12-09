"""
Markdown 转 DOCX 导出脚本。
纯文本转换，不依赖浏览器渲染，仅用 python-docx。
支持：标题(#/##/###)、段落、行内加粗(**text**)。
"""
import os
import re
import sys
import csv
from datetime import date, datetime
from pathlib import Path
from xml.sax.saxutils import escape

from docx import Document
from docx.shared import Pt, Cm, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING, WD_TAB_ALIGNMENT
from docx.enum.section import WD_ORIENT, WD_SECTION
from docx.oxml import OxmlElement
from docx.oxml import parse_xml
from docx.oxml.ns import qn
from docx.oxml.ns import nsdecls


# 附表去重口径：与正文聚合 scripts/prepay_letter/aggregate.py 的 BIZ_COLS 保持一致
try:
    from scripts.prepay_letter.aggregate import BIZ_COLS as TABLE_DEDUP_COLS
    from scripts.prepay_letter.aggregate_prepay import NO_EXPIRE_TEXT
except Exception:  # 独立运行 md_to_docx.py（不在项目 sys.path 下）时回退同口径字段
    TABLE_DEDUP_COLS = ["VENDOR_NAME", "ORI_ACCT_AMT", "YU_RADIO", "RMB_AMT", "EXPIRE_DATE"]
    NO_EXPIRE_TEXT = "无相关合同备案信息"


def set_chinese_font(run, font_name="宋体", font_size=None):
    """设置中英文字体。"""
    run.font.name = font_name
    rFonts = run._element.get_or_add_rPr().get_or_add_rFonts()
    rFonts.set(qn("w:eastAsia"), font_name)
    if font_size:
        run.font.size = font_size


def set_body_font(run, font_name="仿宋", font_size=None):
    """设置正文文字字体（默认仿宋）并强制黑色。"""
    set_chinese_font(run, font_name, font_size)
    run.font.color.rgb = RGBColor(0, 0, 0)


def set_para_border(paragraph, edge="bottom", sz=12, space=6):
    """给段落添加整行边框线：bottom=文字下方，top=文字上方。"""
    pPr = paragraph._p.get_or_add_pPr()
    pBdr = pPr.find(qn("w:pBdr"))
    if pBdr is None:
        pBdr = OxmlElement("w:pBdr")
        pPr.append(pBdr)
    el = OxmlElement(f"w:{edge}")
    el.set(qn("w:val"), "single")
    el.set(qn("w:sz"), str(sz))        # 线宽，1/8 磅（12 = 1.5 磅）
    el.set(qn("w:space"), str(space))  # 线与文字间距（磅）
    el.set(qn("w:color"), "000000")
    pBdr.append(el)


def add_runs_with_bold(paragraph, text, font_size=None):
    """解析 **加粗** 标记，添加到段落。"""
    parts = re.split(r"(\*\*[^*]+\*\*)", text)
    for part in parts:
        if not part:
            continue
        if part.startswith("**") and part.endswith("**"):
            run = paragraph.add_run(part[2:-2])
            run.bold = True
            set_body_font(run, _BODY_FONT, font_size)
        else:
            run = paragraph.add_run(part)
            set_body_font(run, _BODY_FONT, font_size)


def add_body_blank_paragraph(doc):
    """添加一个与正文行高一致的空行。"""
    blank = doc.add_paragraph()
    blank.paragraph_format.space_after = Pt(0)
    blank.paragraph_format.line_spacing = _MIN_LINE_SPACING
    blank.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
    return blank


def format_period(period):
    """YYYYMM → Y年M月（如 202606 → 2026年6月）。"""
    if not period:
        return ""
    period = str(period).strip()
    if len(period) != 6 or not period.isdigit():
        return period
    return f"{period[:4]}年{int(period[4:]):d}月"


# --- 附表列格式口径 ---
# 百分比列：原始值为小数（0.0885），展示为 8.85%
_PERCENT_COLS = {"YU_RADIO"}
# 溢装比接口值已放大，直接附加 % 展示，不再乘 100
_RATIO_COLS = {"OVERLOADING_SCALE"}
# 金额列：保留两位小数并加千分位（ACCT_AMT 为原币未核销余额）
_MONEY_COLS = {"RMB_AMT", "ACCT_AMT", "CONTRACT_ALL_AMT", "CAN_PRE_AMT_CUR",
               "ORI_ACCT_AMT", "ACCT_CANED_AMT"}
# 整数列：预付账龄（月）
_INT_COLS = {"MONTH_DIF"}
# 需要右对齐的数字列
_RIGHT_ALIGN_COLS = _PERCENT_COLS | _RATIO_COLS | _MONEY_COLS | _INT_COLS
_TABLE_FONT_SIZE = Pt(8)
_ENLARGE_FONT_SIZE = Pt(10)
_BODY_FONT = "仿宋_GB2312"
_TITLE_FONT = "宋体"
_HEADING_FONT = "黑体"
_BODY_SIZE = Pt(16)
_MIN_LINE_SPACING = Pt(29)
_PAGE_WIDTH = Cm(21)
_PAGE_HEIGHT = Cm(29.7)
_SMALL_SIZE = Pt(14)
# 附表数据行按供应商分组交替换色（白 / 浅灰）
_SUPPLIER_SHADE_COLORS = ("FFFFFF", "F2F2F2")


def _add_page_numbers(doc):
    """添加公文奇偶页页码：单页右空一字，双页左空一字。"""
    doc.settings.odd_and_even_pages_header_footer = True
    for section in doc.sections:
        for footer, alignment in (
            (section.footer, WD_ALIGN_PARAGRAPH.RIGHT),
            (section.even_page_footer, WD_ALIGN_PARAGRAPH.LEFT),
        ):
            footer.is_linked_to_previous = False
            paragraph = footer.paragraphs[0]
            paragraph.clear()
            paragraph.alignment = alignment
            paragraph.paragraph_format.space_before = Pt(0)
            paragraph.paragraph_format.space_after = Pt(0)
            if alignment == WD_ALIGN_PARAGRAPH.RIGHT:
                paragraph.paragraph_format.right_indent = _SMALL_SIZE
            else:
                paragraph.paragraph_format.left_indent = _SMALL_SIZE
            for text in ("—", " ", None, " ", "—"):
                if text is None:
                    for field_type, field_text in (
                        ("begin", None), (None, " PAGE \\* MERGEFORMAT "), ("end", None)
                    ):
                        field_run = paragraph.add_run()
                        set_chinese_font(field_run, _BODY_FONT, _SMALL_SIZE)
                        if field_type:
                            field_char = OxmlElement("w:fldChar")
                            field_char.set(qn("w:fldCharType"), field_type)
                            field_run._r.append(field_char)
                        else:
                            instruction = OxmlElement("w:instrText")
                            instruction.set(qn("xml:space"), "preserve")
                            instruction.text = field_text
                            field_run._r.append(instruction)
                else:
                    run = paragraph.add_run(text)
                    set_chinese_font(run, _BODY_FONT, _SMALL_SIZE)


def set_cell_shading(cell, fill):
    """设置表格单元格底色（fill 为十六进制色值，如 'F2F2F2'）。"""
    tcPr = cell._tc.get_or_add_tcPr()
    shd = tcPr.find(qn("w:shd"))
    if shd is None:
        shd = OxmlElement("w:shd")
        tcPr.append(shd)
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)


def format_cell_number(key, value):
    """按列口径格式化附表数字：百分比带 %，金额/整数加千分位。"""
    raw = "" if value is None else str(value).strip()
    try:
        num = float(raw)
    except (TypeError, ValueError):
        return raw
    if key in _PERCENT_COLS:
        return f"{num * 100:.2f}%"
    if key in _RATIO_COLS:
        return f"{num:.2f}%"
    if key in _MONEY_COLS:
        return f"{num:,.2f}"
    if key in _INT_COLS:
        return f"{num:,.0f}"
    return raw


def _currency_unit(currency_code, currency_name):
    """附表单位：人民币用“元”，其他币种用币种名称。"""
    code = (currency_code or "").strip().upper()
    if code == "CNY":
        return "元"
    return (currency_name or "").strip() or code or "元"


def _expire_sort_key(row) -> str:
    """附表排序用的截止日键：“无相关合同备案信息”按缺失处理，避免排到真实日期之前。"""
    value = (row.get("EXPIRE_DATE") or "").strip()
    return "" if value == NO_EXPIRE_TEXT else value


def _date_sort_value(value) -> int:
    try:
        return datetime.strptime(str(value).strip(), "%Y%m%d").date().toordinal()
    except (TypeError, ValueError):
        return date.min.toordinal()


def _vendor_key(row):
    return (row.get("VENDOR_NAME") or "").strip()


def _sort_table_rows(rows):
    """附表排序：供应商之间按各自最新合同截止日从新到旧；同一供应商内部按截止日从旧到新。"""
    latest_by_vendor = {}
    for r in rows:
        v = _vendor_key(r)
        expire = _date_sort_value(r.get("EXPIRE_DATE"))
        formed = _date_sort_value(r.get("FASH_DATE"))
        effective_date = expire if expire != date.min.toordinal() else formed
        current = latest_by_vendor.get(v)
        if current is None or effective_date > current:
            latest_by_vendor[v] = effective_date
    vendor_rank = {
        v: i for i, v in enumerate(
            sorted(latest_by_vendor, key=lambda v: (-latest_by_vendor[v], v)))
    }
    return sorted(
        rows,
        key=lambda r: (vendor_rank[_vendor_key(r)], _expire_sort_key(r)),
    )


def _add_page_break(doc):
    """插入分页符：让后续附表另起一页。"""
    from docx.enum.text import WD_BREAK

    br = doc.add_paragraph()
    br.paragraph_format.space_after = Pt(0)
    run = br.add_run()
    run.add_break(WD_BREAK.PAGE)


def _add_attachment_table(
    doc,
    rows,
    col_map,
    *,
    title,
    unit_label,
    period_label,
    balance_col,
    sequence_by_vendor,
):
    """渲染横置附表；默认走 OOXML 快路径，可用环境变量回退原实现。"""
    rows = _sort_table_rows(rows)
    if _use_legacy_attachment_table():
        _add_attachment_table_python_docx(
            doc, rows, col_map, title=title, unit_label=unit_label,
            period_label=period_label, balance_col=balance_col,
            sequence_by_vendor=sequence_by_vendor)
    else:
        _add_attachment_table_ooxml(
            doc, rows, col_map, title=title, unit_label=unit_label,
            period_label=period_label, balance_col=balance_col,
            sequence_by_vendor=sequence_by_vendor)


def _use_legacy_attachment_table():
    """OOXML 为默认实现；PREPAY_DOCX_MODE=legacy 保留原版渲染路径。"""
    return os.getenv("PREPAY_DOCX_MODE", "ooxml").strip().lower() in {
        "legacy", "python-docx", "python_docx",
    }


def _attachment_paragraph_xml(
        text, *, font=_BODY_FONT, size_pt=12, bold=False,
        alignment=None, line_spacing=None, space_after_pt=None):
    """生成附表标题块的 WordprocessingML 段落。"""
    properties = []
    if line_spacing is not None:
        properties.append(
            f'<w:spacing w:after="{int(space_after_pt or 0) * 20}" '
            f'w:line="{int(float(line_spacing) * 240)}" w:lineRule="auto"/>')
    if alignment:
        properties.append(f'<w:jc w:val="{escape(alignment)}"/>')
    p_pr = f"<w:pPr>{''.join(properties)}</w:pPr>" if properties else ""
    size_half_points = int(round(float(size_pt) * 2))
    run_properties = (
        f'<w:rFonts w:ascii="{escape(font)}" w:hAnsi="{escape(font)}" '
        f'w:eastAsia="{escape(font)}"/>'
        + ("<w:b/>" if bold else "")
        + '<w:color w:val="000000"/>'
        + f'<w:sz w:val="{size_half_points}"/>'
    )
    return (
        f'<w:p {nsdecls("w")}>{p_pr}<w:r><w:rPr>{run_properties}</w:rPr>'
        f'<w:t xml:space="preserve">{escape(text)}</w:t></w:r></w:p>'
    )


def _append_body_xml(doc, xml):
    """把附表 XML 插入 body 末尾的 sectPr 之前，保持 OOXML 子元素顺序。"""
    element = parse_xml(xml)
    section_properties = doc.element.body.find(qn("w:sectPr"))
    if section_properties is None:
        doc.element.body.append(element)
    else:
        section_properties.addprevious(element)


def _add_attachment_table_ooxml(
        doc, rows, col_map, *, title, unit_label, period_label,
        balance_col, sequence_by_vendor):
    """字符串化生成附表，避免长表逐 Cell/Paragraph/Run 构建对象。"""
    balance_index = next(
        index for index, (key, _) in enumerate(col_map) if key == balance_col
    )
    table_font = doc.styles["Normal"].font
    table_font.name = "宋体"
    table_font.size = _TABLE_FONT_SIZE
    table_font._element.get_or_add_rPr().get_or_add_rFonts().set(
        qn("w:eastAsia"), "宋体")

    _append_body_xml(doc, _attachment_paragraph_xml(
        title, size_pt=14, bold=True, alignment="center",
        line_spacing=1.5, space_after_pt=4))
    if period_label:
        _append_body_xml(doc, _attachment_paragraph_xml(
            period_label, size_pt=12, alignment="center", line_spacing=1.5))
    _append_body_xml(doc, _attachment_paragraph_xml(
        unit_label, size_pt=12, alignment="right", line_spacing=1.5,
        space_after_pt=6))

    column_width = max(1, 13770 // len(col_map))
    grid = "".join(
        f'<w:gridCol w:w="{column_width}"/>' for _ in col_map)
    row_parts = []
    table_size_half_points = int(_TABLE_FONT_SIZE.pt * 2)
    enlarged_size_half_points = int(_ENLARGE_FONT_SIZE.pt * 2)

    header_cells = []
    for key, label in col_map:
        alignment = ("<w:pPr><w:jc w:val=\"right\"/></w:pPr>"
                     if key in _RIGHT_ALIGN_COLS else "")
        size = ""
        if key == balance_col:
            size = (
                f'<w:rPr><w:b/>'
                f'<w:sz w:val="{enlarged_size_half_points}"/></w:rPr>'
            )
        else:
            size = (
                f'<w:rPr><w:b/>'
                f'<w:sz w:val="{table_size_half_points}"/></w:rPr>'
            )
        header_cells.append(
            f'<w:tc><w:tcPr><w:tcW w:w="{column_width}" w:type="dxa"/></w:tcPr>'
            f'<w:p>{alignment}<w:r>{size}<w:t xml:space="preserve">'
            f'{escape(label)}</w:t></w:r></w:p></w:tc>')
    row_parts.append(f"<w:tr>{''.join(header_cells)}</w:tr>")

    group_index = 0
    previous_vendor = None
    for row in rows:
        vendor = _vendor_key(row)
        if vendor != previous_vendor:
            if previous_vendor is not None:
                group_index += 1
            previous_vendor = vendor
        fill = _SUPPLIER_SHADE_COLORS[group_index % len(_SUPPLIER_SHADE_COLORS)]
        cells = []
        for key, _ in col_map:
            alignment = ("<w:pPr><w:jc w:val=\"right\"/></w:pPr>"
                         if key in _RIGHT_ALIGN_COLS else "")
            if key == "__SEQUENCE__":
                value = str(sequence_by_vendor[vendor])
            elif key == "VENDOR_NAME":
                code = (row.get("VENDOR_CODE") or "").strip()
                name = (row.get("VENDOR_NAME") or "").strip()
                value = f"{code}-{name}" if code else name
            else:
                value = format_cell_number(key, row.get(key, ""))
            size = (
                f'<w:rPr><w:sz w:val="{enlarged_size_half_points}"/></w:rPr>'
                if key == balance_col else
                f'<w:rPr><w:sz w:val="{table_size_half_points}"/></w:rPr>'
            )
            cells.append(
                f'<w:tc><w:tcPr><w:tcW w:w="{column_width}" w:type="dxa"/>'
                f'<w:shd w:val="clear" w:color="auto" w:fill="{fill}"/></w:tcPr>'
                f'<w:p>{alignment}<w:r>{size}<w:t xml:space="preserve">'
                f'{escape(value)}</w:t></w:r></w:p></w:tc>')
        row_parts.append(f"<w:tr>{''.join(cells)}</w:tr>")

    total = 0.0
    for row in rows:
        try:
            total += float(row.get(balance_col) or 0)
        except (TypeError, ValueError):
            pass
    total_cells = []
    for index, (key, _) in enumerate(col_map):
        if index == 0:
            content = (
                f'<w:r><w:rPr><w:b/>'
                f'<w:sz w:val="{enlarged_size_half_points}"/></w:rPr>'
                '<w:t>合计</w:t></w:r>'
            )
        elif index == balance_index:
            content = ('<w:pPr><w:jc w:val="right"/></w:pPr>'
                       '<w:r><w:rPr><w:b/><w:sz w:val="20"/></w:rPr>'
                       f'<w:t xml:space="preserve">{total:,.2f}</w:t></w:r>')
        else:
            content = ""
        body = f"<w:p>{content}</w:p>"
        total_cells.append(
            f'<w:tc><w:tcPr><w:tcW w:w="{column_width}" w:type="dxa"/></w:tcPr>'
            f'{body}</w:tc>')
    row_parts.append(f"<w:tr>{''.join(total_cells)}</w:tr>")

    table_xml = (
        f'<w:tbl {nsdecls("w")}><w:tblPr><w:tblStyle w:val="TableGrid"/>'
        '<w:tblW w:w="0" w:type="auto"/><w:tblLayout w:type="autofit"/>'
        '<w:tblLook w:firstColumn="1" w:firstRow="1" w:lastColumn="0" '
        'w:lastRow="0" w:noHBand="0" w:noVBand="1" w:val="04A0"/></w:tblPr>'
        f'<w:tblGrid>{grid}</w:tblGrid>{"".join(row_parts)}</w:tbl>'
    )
    _append_body_xml(doc, table_xml)
    print(f"[导出] 附表已加入: {len(rows)} 行 + 合计（横置，{unit_label}）")


def _add_attachment_table_python_docx(
        doc, rows, col_map, *, title, unit_label, period_label,
        balance_col, sequence_by_vendor):
    """原版 python-docx 渲染路径；用于兼容比对和异常回退。"""
    balance_index = next(
        index for index, (key, _) in enumerate(col_map) if key == balance_col
    )

    # 标题块：标题居中、日期居中、单位右对齐
    title_para = doc.add_paragraph()
    title_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
    title_para.paragraph_format.space_after = Pt(4)
    title_para.paragraph_format.line_spacing = 1.5
    run = title_para.add_run(title)
    run.bold = True
    set_body_font(run, _BODY_FONT, Pt(14))

    if period_label:
        date_para = doc.add_paragraph()
        date_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
        date_para.paragraph_format.space_after = Pt(4)
        date_para.paragraph_format.line_spacing = 1.5
        run = date_para.add_run(period_label)
        set_body_font(run, _BODY_FONT, Pt(12))

    unit_para = doc.add_paragraph()
    unit_para.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    unit_para.paragraph_format.space_after = Pt(6)
    unit_para.paragraph_format.line_spacing = 1.5
    run = unit_para.add_run(unit_label)
    set_body_font(run, _BODY_FONT, Pt(12))

    table = doc.add_table(rows=2 + len(rows), cols=len(col_map))
    table.style = "Table Grid"
    table_font = doc.styles["Normal"].font
    table_font.name = "宋体"
    table_font.size = _TABLE_FONT_SIZE
    table_font._element.get_or_add_rPr().get_or_add_rFonts().set(
        qn("w:eastAsia"), "宋体")

    # 表头
    header_cells = table.rows[0].cells
    for j, (key, label) in enumerate(col_map):
        cell = header_cells[j]
        p = cell.paragraphs[0]
        run = p.add_run(label)
        run.bold = True
        size = _ENLARGE_FONT_SIZE if key == balance_col else _TABLE_FONT_SIZE
        if size is not _TABLE_FONT_SIZE:
            run.font.size = size

    # 数据行
    # 逐行取得单元格，避免 table.cell() 每次重建整表索引导致长表近似平方级耗时。
    # 底色按供应商分组交替：同一供应商连续行同色，切换供应商时换色。
    group_idx = 0
    prev_vendor = None
    for table_row, row in zip(table.rows[1:-1], rows):
        vendor = _vendor_key(row)
        if vendor != prev_vendor:
            if prev_vendor is not None:
                group_idx += 1
            prev_vendor = vendor
        fill = _SUPPLIER_SHADE_COLORS[group_idx % len(_SUPPLIER_SHADE_COLORS)]
        row_cells = table_row.cells
        for j, (key, _) in enumerate(col_map):
            cell = row_cells[j]
            set_cell_shading(cell, fill)
            p = cell.paragraphs[0]
            # 序号按供应商公司分组；名称列按 VENDOR_CODE-VENDOR_NAME 拼接显示。
            if key == "__SEQUENCE__":
                value = str(sequence_by_vendor[_vendor_key(row)])
            elif key == "VENDOR_NAME":
                code = (row.get("VENDOR_CODE") or "").strip()
                name = (row.get("VENDOR_NAME") or "").strip()
                value = f"{code}-{name}" if code else name
            else:
                value = format_cell_number(key, row.get(key, ""))
            if key in _RIGHT_ALIGN_COLS:
                p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            size = _ENLARGE_FONT_SIZE if key == balance_col else _TABLE_FONT_SIZE
            run = p.add_run(value)
            if size is not _TABLE_FONT_SIZE:
                run.font.size = size

    # 合计行：合计写在第 0 列，仅对"预付账款未核销余额"求和，其余列留空
    total_row_idx = 1 + len(rows)
    total = 0.0
    for row in rows:
        try:
            total += float(row.get(balance_col) or 0)
        except (TypeError, ValueError):
            pass
    total_cells = table.rows[total_row_idx].cells
    for j, (key, label) in enumerate(col_map):
        cell = total_cells[j]
        p = cell.paragraphs[0]
        if j == 0:
            run = p.add_run("合计")
            run.bold = True
        elif j == balance_index:
            p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            run = p.add_run(f"{total:,.2f}")
            run.bold = True
            run.font.size = _ENLARGE_FONT_SIZE

    print(f"[导出] 附表已加入: {len(rows)} 行 + 合计（横置，{unit_label}）")


def append_signature(doc):
    """在当前节追加报告落款。"""
    from datetime import datetime
    today = datetime.now()
    date_str = f"{today.year}年{today.month}月{today.day}日"

    for _ in range(5):
        blank = doc.add_paragraph()
        blank.paragraph_format.line_spacing = _MIN_LINE_SPACING
        blank.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
        run = blank.add_run("")
        set_body_font(run, _BODY_FONT, _BODY_SIZE)

    for text in ["运营共享服务中心", date_str]:
        sign = doc.add_paragraph()
        sign.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        sign.paragraph_format.space_after = Pt(2)
        sign.paragraph_format.line_spacing = _MIN_LINE_SPACING
        sign.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
        run = sign.add_run(text)
        set_body_font(run, _BODY_FONT, _BODY_SIZE)

    sign = doc.add_paragraph()
    sign.paragraph_format.tab_stops.add_tab_stop(Cm(15.6), WD_TAB_ALIGNMENT.RIGHT)
    sign.paragraph_format.space_before = Pt(24)
    sign.paragraph_format.line_spacing = _MIN_LINE_SPACING
    sign.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
    run = sign.add_run("拟稿：")
    run.bold = False
    set_body_font(run, _BODY_FONT, _BODY_SIZE)
    sign.add_run("     \t")
    run = sign.add_run("审核：   ")
    run.bold = False
    set_body_font(run, _BODY_FONT, _BODY_SIZE)
    set_para_border(sign, "top", sz=12, space=6)

def append_ai_note(doc):
    """在文档最后追加 AI 生成提示。"""
    note = doc.add_paragraph()
    note.alignment = WD_ALIGN_PARAGRAPH.CENTER
    note.paragraph_format.space_before = Pt(0)
    note.paragraph_format.space_after = Pt(0)
    note.paragraph_format.line_spacing = 1.0
    run = note.add_run("此报告为AI生成，请谨慎使用。")
    set_chinese_font(run, "宋体", Pt(9))
    run.font.color.rgb = RGBColor(0x59, 0x59, 0x59)


def md_to_docx(md_path, output_path=None, csv_path=None, period=None,
               company_account="", table_rows=None, table_columns=None):
    """将 Markdown 文件转换为 DOCX。"""
    md_path = Path(md_path)
    if output_path is None:
        output_path = md_path.with_suffix(".docx")
    else:
        output_path = Path(output_path)

    lines = md_path.read_text(encoding="utf-8").splitlines()

    doc = Document()

    # A4 公文页面与边距
    for section in doc.sections:
        section.page_width = _PAGE_WIDTH
        section.page_height = _PAGE_HEIGHT
        section.top_margin = Cm(3.3)
        section.bottom_margin = Cm(3.3)
        section.left_margin = Cm(2.8)
        section.right_margin = Cm(2.6)

    # 默认正文样式
    style = doc.styles["Normal"]
    style.font.size = _BODY_SIZE
    style.font.name = _BODY_FONT
    style._element.get_or_add_rPr().get_or_add_rFonts().set(
        qn("w:eastAsia"), _BODY_FONT)
    style.font.color.rgb = RGBColor(0, 0, 0)

    # 抬头：第一页页首（运营共享服务中心 / 工作联络函【2026】00x号）
    letterhead = doc.add_paragraph()
    letterhead.paragraph_format.tab_stops.add_tab_stop(Cm(15.6), WD_TAB_ALIGNMENT.RIGHT)
    letterhead.paragraph_format.first_line_indent = Pt(0)
    letterhead.paragraph_format.line_spacing = _MIN_LINE_SPACING
    letterhead.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
    letterhead.paragraph_format.space_after = Pt(12)
    run = letterhead.add_run("运营共享服务中心")
    run.bold = True
    set_body_font(run, "黑体", Pt(12))
    letterhead.add_run("\t")
    run = letterhead.add_run("工作联络函【2026】00X号")
    run.bold = True
    set_body_font(run, "黑体", Pt(12))
    set_para_border(letterhead, "bottom", sz=12, space=6)

    i = 0
    greeting_seen = False
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        # 空行跳过
        if not stripped:
            i += 1
            continue

        # 标题
        heading_match = re.match(r"^(#{1,3})\s+(.+)$", stripped)
        if heading_match:
            level = len(heading_match.group(1))
            title_text = heading_match.group(2)
            if level == 1:
                add_body_blank_paragraph(doc)
            heading = doc.add_heading(level=level)
            run = heading.add_run(title_text)
            if level == 1:
                heading.alignment = WD_ALIGN_PARAGRAPH.CENTER
                set_body_font(run, _TITLE_FONT, Pt(22))
                run.bold = True
            elif level == 2:
                set_body_font(run, _HEADING_FONT, Pt(16))
                run.bold = True
            else:
                set_body_font(run, _HEADING_FONT, Pt(16))
                run.bold = True
            heading.paragraph_format.line_spacing = _MIN_LINE_SPACING
            heading.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
            heading.paragraph_format.space_after = Pt(0)
            if level == 1:
                add_body_blank_paragraph(doc)
            i += 1
            continue

        # 普通段落
        para = doc.add_paragraph()
        if not greeting_seen:
            greeting_seen = True
            para.paragraph_format.first_line_indent = Pt(0)
        else:
            para.paragraph_format.first_line_indent = Pt(32)
            para._p.get_or_add_pPr().get_or_add_ind().set(
                qn("w:firstLineChars"), "200")
        para.paragraph_format.space_after = Pt(0)
        para.paragraph_format.line_spacing = _MIN_LINE_SPACING
        para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
        add_runs_with_bold(para, stripped, _BODY_SIZE)

        i += 1

    append_signature(doc)

   # --- 附表（CSV 明细，单独一页） ---
    if csv_path:
        csv_path = Path(csv_path)
        if csv_path.exists():
            # 新节：横置，给宽表格更多空间
            section = doc.add_section(WD_SECTION.NEW_PAGE)
            section.orientation = WD_ORIENT.LANDSCAPE
            section.page_width, section.page_height = section.page_height, section.page_width
            section.top_margin = Cm(3.3)
            section.bottom_margin = Cm(3.3)
            section.left_margin = Cm(2.8)
            section.right_margin = Cm(2.6)

            heading = doc.add_heading(level=1)
            run = heading.add_run("附件一：预付账款超期情况一览表")
            set_body_font(run, _BODY_FONT, Pt(14))

            # 附表全部业务列，配中文表头
            if table_rows is not None:
                rows = list(table_rows)
                fieldnames = list(table_columns or ()) or (
                    list(rows[0]) if rows else [])
            else:
                with open(csv_path, encoding="utf-8") as f:
                    reader = csv.DictReader(f)
                    rows = list(reader)
                fieldnames = reader.fieldnames or []

            # 新版 CSV 含币种区分：不同币种各生成一张附表，未核销余额列用原币金额 ACCT_AMT；
            # 旧版无币种列时保持单表，未核销余额列用 RMB_AMT。
            has_currency = "CURRENCY_CODE" in fieldnames and "CURRENCY_NAME" in fieldnames
            balance_col = "ACCT_AMT" if has_currency and "ACCT_AMT" in fieldnames else "RMB_AMT"

            col_map = [
                ("__SEQUENCE__", "序号"),
                ("VENDOR_NAME", "供应商名称"),
                (balance_col, "预付账款未核销余额"),
                ("MONTH_DIF", "预付账龄（月）"),
                ("FASH_DATE", "形成日期"),
                ("BILL_NO", "报支清单号"),
                ("ORDER_NO", "合同号"),
                ("EXPIRE_DATE", "合同有效期截止日"),
                ("CONTRACT_ALL_AMT", "合同总金额"),
                ("OVERLOADING_SCALE", "合同溢装比"),
                ("YU_RADIO", "合同预付百分比"),
                ("CAN_PRE_AMT_CUR", "合同预付款金额"),
                ("ORI_ACCT_AMT", "已预付金额"),
                ("ACCT_CANED_AMT", "已核销金额"),
            ]

            # 与正文聚合同口径去重（按业务关键字段，保留首次出现的行），
            # 保证附表行数与正文统计一致。
            seen = set()
            deduped = []
            for r in rows:
                key = tuple(str(r.get(c, "")).strip() for c in TABLE_DEDUP_COLS)
                if key in seen:
                    continue
                seen.add(key)
                deduped.append(r)
            if len(deduped) != len(rows):
                print(f"[导出] 附表去重: {len(rows)} -> {len(deduped)} 行")
            rows = deduped

            # 按币种分组：不同币种各一张表（本位币在前，其余按币种代码排序）；旧版单表
            if has_currency:
                groups = {}
                for r in rows:
                    code = (r.get("CURRENCY_CODE") or "").strip()
                    name = (r.get("CURRENCY_NAME") or "").strip()
                    groups.setdefault(code, {"name": name, "rows": []})["rows"].append(r)
                base_currency = str(company_account or "CNY").strip().upper()
                group_items = sorted(
                    groups.items(),
                    key=lambda kv: (kv[0].upper() != base_currency, kv[0].upper()),
                )
            else:
                group_items = [("", {"name": "", "rows": rows})]

            period_label = format_period(period)
            # 多币种报告固定本位币表在前；序号跨表连续，同一供应商复用同一序号。
            sequence_by_vendor = {}
            for _, group in group_items:
                for row in _sort_table_rows(group["rows"]):
                    vendor = _vendor_key(row)
                    if vendor not in sequence_by_vendor:
                        sequence_by_vendor[vendor] = len(sequence_by_vendor) + 1

            for idx, (code, group) in enumerate(group_items):
                if idx > 0:
                    _add_page_break(doc)
                display_name = group["name"] or code
                suffix = f"（{display_name}）" if display_name else ""
                _add_attachment_table(
                    doc, group["rows"], col_map,
                    title=f"预付账款超期情况一览表-集团外客商{suffix}",
                    unit_label=f"单位：{_currency_unit(code, group['name'])}",
                    period_label=period_label,
                    balance_col=balance_col,
                    sequence_by_vendor=sequence_by_vendor,
                )
        else:
            print(f"[导出] CSV 不存在，跳过附表: {csv_path}")

    append_ai_note(doc)

    _add_page_numbers(doc)
    doc.save(str(output_path))
    print(f"[导出] DOCX 已保存: {output_path}")
    return str(output_path)


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(description="Markdown 转 DOCX")
    ap.add_argument("md_file", help="Markdown 文件路径")
    ap.add_argument("--csv", help="附表 CSV 路径（不加则无附表）")
    ap.add_argument("-o", "--output", help="DOCX 输出路径（默认同名 .docx）")
    ap.add_argument("--period", help="会计期间，如 202606（附表标题中的日期）")
    ap.add_argument("--company-account", default="CNY",
                    help="RPT02 COMPANY_ACCOUNT（公司本位币代码，默认 CNY）")
    args = ap.parse_args()
    md_to_docx(
        args.md_file, args.output, args.csv, args.period,
        company_account=args.company_account)
