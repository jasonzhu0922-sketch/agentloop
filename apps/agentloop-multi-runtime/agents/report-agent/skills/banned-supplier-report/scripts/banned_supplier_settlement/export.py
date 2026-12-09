"""禁入供应商结算提示 DOCX 导出。"""
from __future__ import annotations

from datetime import datetime
from pathlib import Path

from docx import Document
from docx.enum.section import WD_ORIENT, WD_SECTION
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING, WD_TAB_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

from .aggregate import _is_posted, _is_rejected
from .ole_embed import OleGenerationError, embed_docx_objects
from scripts.reporting.sandbox_paths import skill_package_path
from scripts.reporting.csv_io import read_csv_compat

ATTACHMENT1_DOCX_FILENAME = (
    "附件1：《关于进一步规范领导人员和管理者及其亲属、其他特定关系人经商办企业行为"
    "及禁入管理的规定》相关规定.docx"
)
ATTACHMENT1_PACKAGE_FILENAME = "attachment1.docx"
ATTACHMENT2_PACKAGE_FILENAME = "attachment2.docx"
ATTACHMENT2_DOCX_FILENAME = "附件2：禁入供应商报支拦截情况.docx"
BODY_FONT = "仿宋_GB2312"
TITLE_FONT = "宋体"
HEADING_FONT = "黑体"
BODY_SIZE_PT = 16
MIN_LINE_SPACING_PT = 29
SMALL_SIZE_PT = 14
DISTRIBUTION_SIZE_PT = 16


def _font(run, name=BODY_FONT, size=BODY_SIZE_PT, bold=False):
    run.font.name = name
    run._element.rPr.rFonts.set(qn("w:eastAsia"), name)
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = RGBColor(0, 0, 0)


def _set_left_indent_chars(paragraph, chars, font_size=BODY_SIZE_PT):
    """按“字符数”设置左缩进，保证不同设备下附件序号对齐。"""
    paragraph.paragraph_format.left_indent = Pt(font_size * chars)
    ind = paragraph._p.get_or_add_pPr().get_or_add_ind()
    ind.set(qn("w:leftChars"), str(chars * 100))


def _para(doc, text="", font=BODY_FONT, size=BODY_SIZE_PT, bold=False,
          align=None, indent=False):
    p = doc.add_paragraph()
    if align is not None:
        p.alignment = align
    if indent:
        p.paragraph_format.first_line_indent = Pt(size * 2)
        p._p.get_or_add_pPr().get_or_add_ind().set(
            qn("w:firstLineChars"), "200")
    p.paragraph_format.line_spacing = Pt(MIN_LINE_SPACING_PT)
    p.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
    p.paragraph_format.space_after = Pt(0)
    run = p.add_run(text)
    _font(run, font, size, bold)
    return p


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
                paragraph.paragraph_format.right_indent = Pt(SMALL_SIZE_PT)
            else:
                paragraph.paragraph_format.left_indent = Pt(SMALL_SIZE_PT)
            for text in ("—", " ", None, " ", "—"):
                if text is None:
                    for field_type, field_text in (
                        ("begin", None), (None, " PAGE \\* MERGEFORMAT "), ("end", None)
                    ):
                        field_run = paragraph.add_run()
                        _font(field_run, BODY_FONT, SMALL_SIZE_PT)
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
                    _font(run, BODY_FONT, SMALL_SIZE_PT)


def _set_paragraph_border(paragraph, edge="bottom", sz=12, space=6):
    """给段落添加整行黑色边框线：bottom=文字下方，top=文字上方。"""
    pPr = paragraph._p.get_or_add_pPr()
    pBdr = pPr.find(qn("w:pBdr"))
    if pBdr is None:
        pBdr = OxmlElement("w:pBdr")
        pPr.append(pBdr)
    border = OxmlElement(f"w:{edge}")
    border.set(qn("w:val"), "single")
    border.set(qn("w:sz"), str(sz))
    border.set(qn("w:space"), str(space))
    border.set(qn("w:color"), "000000")
    pBdr.append(border)


def _merge_vertical_cells(table, col_index, detail_row_count):
    """用 Word 原生 vMerge 纵向合并指定列中连续相同的明细单元格。

    直接按表格物理行/列操作 XML，避免前序列合并后 python-docx 的单元格索引
    被映射到合并区域首格，导致 continue 被误写成 restart。
    """
    body_rows = table._tbl.tr_lst[1:1 + detail_row_count]
    if len(body_rows) <= 1:
        return

    values = ["".join(tc.itertext()).strip() for tc in (
        tr.tc_lst[col_index] for tr in body_rows)]
    i = 0
    while i < len(values):
        j = i + 1
        while j < len(values) and values[j] == values[i]:
            j += 1
        if j - i > 1:
            for offset in range(i, j):
                tc = body_rows[offset].tc_lst[col_index]
                tcPr = tc.get_or_add_tcPr()
                vMerge = tcPr.find(qn("w:vMerge"))
                if vMerge is None:
                    vMerge = tcPr.makeelement(qn("w:vMerge"), {})
                    tcPr.append(vMerge)
                vMerge.set(qn("w:val"), "restart" if offset == i else "continue")
        i = j


def _set_cell_background(cell, fill):
    tc_pr = cell._tc.get_or_add_tcPr()
    shading = tc_pr.find(qn("w:shd"))
    if shading is None:
        shading = tc_pr.makeelement(qn("w:shd"), {})
        tc_pr.append(shading)
    shading.set(qn("w:val"), "clear")
    shading.set(qn("w:color"), "auto")
    shading.set(qn("w:fill"), fill)


def _export_attachment2_docx(
    data1_path, output_path, bill_details=None, company_code=""
):
    """生成附件二《禁入供应商报支拦截情况》独立 DOCX。"""
    import pandas as pd
    data1_path, output_path = Path(data1_path), Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    doc = Document()
    section = doc.sections[0]
    # 附件二使用纵向页面；表格通过固定列宽和紧凑字号适配可用宽度。
    section.orientation = WD_ORIENT.PORTRAIT
    section.page_width = Cm(21)
    section.page_height = Cm(29.7)
    section.top_margin = section.bottom_margin = Cm(3.3)
    section.left_margin = Cm(2.8)
    section.right_margin = Cm(2.6)

    style = doc.styles["Normal"]
    style.font.name = BODY_FONT
    style._element.get_or_add_rPr().get_or_add_rFonts().set(
        qn("w:eastAsia"), BODY_FONT)
    style.font.size = Pt(BODY_SIZE_PT)
    style.font.color.rgb = RGBColor(0, 0, 0)

    _para(doc, "附件2", "黑体", 14, True, WD_ALIGN_PARAGRAPH.LEFT)
    _para(doc, "禁入供应商报支拦截情况", "黑体", 14, True, WD_ALIGN_PARAGRAPH.CENTER)

    df = read_csv_compat(data1_path, dtype=str).fillna("")
    # 仅涉及本部一家公司时，公司名称列冗余，正式表样改为 4 列。
    # “说明”为复核表状态 + 报支状态说明；22-复核通过临时映射为待付款。
    all_cols = [
        ("COMPANY_CODE_CN", "公司名称"),
        ("VENDOR_NAME", "禁入供应商名称"),
        ("BILL_NO", "报支单号"),
        ("BILL_ALL_AMT", "报支金额（元）"),
        ("__DESCRIPTION", "说明"),
    ]
    company_codes = set(df.get("COMPANY_CODE", pd.Series(dtype=str)).dropna()) - {""}
    selected_company_prefix = str(company_code or "").strip()[:4]
    company_codes = {
        str(code).removesuffix(".0") for code in company_codes
    }
    only_selected_company = (
        len(company_codes) == 1
        and df["COMPANY_CODE_CN"].nunique(dropna=False) == 1
        and selected_company_prefix
        and next(iter(company_codes))[:4] == selected_company_prefix
    )
    include_company_column = not only_selected_company
    cols = all_cols if include_company_column else all_cols[1:]
    details_by_bill = {
        item["bill_no"]: item for item in (bill_details or [])
    }

    def description(row):
        detail = details_by_bill.get(str(row.get("BILL_NO", "")), {})
        missing_review = bool(detail.get("missing_review"))
        status_cn = str(row.get("BILL_STATUS_CN", ""))
        status_code = str(row.get("BILL_STATUS", "")).removesuffix(".0")
        if status_code == "22" or status_cn == "复核通过" or "22-复核通过" in status_cn:
            payment_status = "待付款"
        else:
            payment_status = status_cn.strip()
            # amount = float(row.get("BILL_ALL_AMT") or 0)
            # paid = float(row.get("PAY_AMT") or 0)
            # if "部分" in status_cn:
            #     payment_status = "部分付款"
            # elif amount > 0 and paid <= 0:
            #     payment_status = "待付款"
            # elif amount > 0 and paid < amount:
            #     payment_status = "部分付款"
            # else:
            #     payment_status = "已付款"
        if bool(detail.get("data_missing")):
            return f"数据缺失，{payment_status}"
        review_status = (
            "未提供结算复核表" if missing_review else "已提供结算复核表"
        )
        return f"{review_status}，{payment_status}"

    table = doc.add_table(rows=1 + len(df) + 3, cols=len(cols))
    table.style = "Table Grid"
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False

    # 固定表格布局，明确压缩列宽，避免 Word 按长文本自动撑宽到横向表样式。
    tblPr = table._tbl.tblPr
    tblLayout = tblPr.makeelement(qn("w:tblLayout"), {qn("w:type"): "fixed"})
    tblPr.append(tblLayout)
    if include_company_column:
        column_widths_cm = (2.7, 3.4, 2.2, 2.0, 5.3)  # 合计 15.6cm
    else:
        column_widths_cm = (5.2, 2.6, 2.2, 5.6)  # 合计 15.6cm

    def fill_cell(cell, value, bold=False, align=WD_ALIGN_PARAGRAPH.CENTER):
        cell.text = ""
        paragraph = cell.paragraphs[0]
        paragraph.paragraph_format.line_spacing = 1
        paragraph.paragraph_format.space_before = Pt(0)
        paragraph.paragraph_format.space_after = Pt(0)
        paragraph.alignment = align
        run = paragraph.add_run(str(value))
        _font(run, BODY_FONT, 11, bold)

    header_cells = table.rows[0].cells
    for col, (_, label) in enumerate(cols):
        cell = header_cells[col]
        cell.width = Cm(column_widths_cm[col])
        fill_cell(cell, label, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)
    amount_col = len(cols) - 2

    def format_amount(value):
        return f"{float(value):,.2f}"

    # 逐行取得单元格，避免 table.cell() 每次重建整表索引导致长表近似平方级耗时。
    for table_row, (_, row) in zip(table.rows[1:-3], df.iterrows()):
        row_cells = table_row.cells
        detail = details_by_bill.get(str(row.get("BILL_NO", "")), {})
        data_missing = bool(detail.get("data_missing"))
        highlight = (
            data_missing
            or (_is_rejected(row) and not data_missing and not detail.get("missing_review"))
            or (not _is_rejected(row) and not data_missing and detail.get("missing_review"))
        )
        for col, (key, _) in enumerate(cols):
            cell = row_cells[col]
            cell.width = Cm(column_widths_cm[col])
            if key == "__DESCRIPTION":
                value = description(row)
            elif key == "BILL_ALL_AMT":
                value = format_amount(row.get(key, 0))
            else:
                value = str(row.get(key, ""))
            fill_cell(
                cell, value,
                align=(
                    WD_ALIGN_PARAGRAPH.RIGHT
                    if col == amount_col
                    else WD_ALIGN_PARAGRAPH.CENTER
                ),
            )
            if highlight:
                _set_cell_background(cell, "FFFF00")

    # 附件二纵向合并：公司名称、禁入供应商名称、说明分别按连续相同值合并。
    for key in ("COMPANY_CODE_CN", "VENDOR_NAME", "__DESCRIPTION"):
        if key not in [item[0] for item in cols]:
            continue
        column_index = [item[0] for item in cols].index(key)
        _merge_vertical_cells(table, column_index, len(df))

    # 末尾三行汇总：金额列展示，前三列横向合并，说明列留空。
    def _set_cell(cell, value, bold=False, align=WD_ALIGN_PARAGRAPH.CENTER):
        fill_cell(cell, value, bold=bold, align=align)

    def _row_text(start_index, label):
        row = table._tbl.tr_lst[start_index]
        label_tc = row.tc_lst[0]
        tcPr = label_tc.get_or_add_tcPr()
        label_span = len(cols) - 2
        gridSpan = tcPr.makeelement(
            qn("w:gridSpan"), {qn("w:val"): str(label_span)})
        tcPr.append(gridSpan)
        for tc in list(row.tc_lst[1:label_span]):
            row.remove(tc)
        label_cell = table.rows[start_index].cells[0]
        _set_cell(label_cell, label, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)

    def _money(value):
        return format_amount(value)

    summary_start = 1 + len(df)
    total_amount = pd.to_numeric(df["BILL_ALL_AMT"], errors="raise").sum()
    rejected_mask = df.apply(_is_rejected, axis=1)
    rejected_amount = pd.to_numeric(
        df.loc[rejected_mask, "BILL_ALL_AMT"], errors="raise").sum()
    posted_mask = df.apply(_is_posted, axis=1)
    paid_amount = pd.to_numeric(
        df.loc[posted_mask, "PAYED_RMB_AMT"], errors="raise").sum()

    summary_rows = [
        ("标财拦截报支金额合计", total_amount),
        ("其中：驳回金额", rejected_amount),
        ("其中：入账金额", paid_amount),
    ]
    for offset, (label, amount) in enumerate(summary_rows):
        row_index = summary_start + offset
        _row_text(row_index, label)
        summary_cells = table.rows[row_index].cells
        _set_cell(
            summary_cells[len(cols) - 2], _money(amount), bold=True,
            align=WD_ALIGN_PARAGRAPH.RIGHT,
        )
        _set_cell(summary_cells[len(cols) - 1], "")

    doc.save(output_path)
    return output_path


def export_docx(md_path, data1_path, output_path, period_label="", bill_details=None,
                attachment2_filename=None, on_ole_generation_error=None,
                group_name="", company_code=""):
    """导出正文与“禁入供应商报支拦截情况”附表。

    正文中的附件标题段（1.禁入供应商相关文件规定 / 2.禁入供应商报支拦截情况）
    以 OLE Package 图标嵌入对应附件 DOCX，替代外部文件超链接（见 ole_embed.py）。
    """
    md_path, data1_path, output_path = map(Path, (md_path, data1_path, output_path))
    output_path.parent.mkdir(parents=True, exist_ok=True)
    doc = Document()
    section = doc.sections[0]
    section.page_width = Cm(21)
    section.page_height = Cm(29.7)
    section.top_margin = section.bottom_margin = Cm(3.3)
    section.left_margin = Cm(2.8)
    section.right_margin = Cm(2.6)

    style = doc.styles["Normal"]
    style.font.name = BODY_FONT
    style._element.get_or_add_rPr().get_or_add_rFonts().set(
        qn("w:eastAsia"), BODY_FONT)
    style.font.size = Pt(BODY_SIZE_PT)
    style.font.color.rgb = RGBColor(0, 0, 0)

    # 抬头与正文分隔线
    letterhead = _para(doc)
    letterhead.paragraph_format.tab_stops.add_tab_stop(Cm(15.6), WD_TAB_ALIGNMENT.RIGHT)
    run = letterhead.add_run("运营共享服务中心")
    _font(run, "黑体", 12, True)
    letterhead.add_run("\t")
    run = letterhead.add_run("工作联络函【2026】00X号")
    _font(run, "黑体", 12, True)
    pPr = letterhead._p.get_or_add_pPr()
    pBdr = pPr.makeelement(qn("w:pBdr"), {})
    bottom = pPr.makeelement(qn("w:bottom"), {
        qn("w:val"): "single", qn("w:sz"): "12",
        qn("w:space"): "6", qn("w:color"): "000000",
    })
    pBdr.append(bottom)
    pPr.append(pBdr)

    # 附件以 OLE Package 对象（图标）嵌入正文对应段落行尾（保留原文），替代外部文件超链接。
    ole_embed_sources = []
    greeting_seen = False
    for line in md_path.read_text(encoding="utf-8").splitlines():
        text = line.strip()
        if not text:
            continue
        if text.startswith("# "):
            _para(doc)
            _para(doc, text[2:], TITLE_FONT, 22, True, WD_ALIGN_PARAGRAPH.CENTER)
            _para(doc)
        elif "1.禁入供应商相关文件规定" in text:
            # 固定制度文件：复制到输出目录 attachments/ 作为 OLE 嵌入源。
            attachment1_path = skill_package_path(
                "assets", "banned_supplier_attachment1.docx")
            if not attachment1_path.exists():
                raise FileNotFoundError(f"附件一制度文件不存在: {attachment1_path}")
            attachments_dir = output_path.parent / "attachments"
            attachments_dir.mkdir(parents=True, exist_ok=True)
            attachment1_copy = attachments_dir / ATTACHMENT1_DOCX_FILENAME
            if not attachment1_copy.exists() or (
                    attachment1_copy.read_bytes() != attachment1_path.read_bytes()):
                attachment1_copy.write_bytes(attachment1_path.read_bytes())
            ole_embed_sources.append({
                "docx": attachment1_copy,
                "target_text": text,
                "filename": ATTACHMENT1_PACKAGE_FILENAME,
            })
            _para(doc, text, BODY_FONT, BODY_SIZE_PT, False, None, True)
        elif "2.禁入供应商报支拦截情况" in text:
            # 附件二生成独立 DOCX 作为 OLE 嵌入源。
            attachment2_path = _export_attachment2_docx(
                data1_path,
                output_path.parent / "attachments" / ATTACHMENT2_DOCX_FILENAME,
                bill_details=bill_details,
                company_code=company_code,
            )
            ole_embed_sources.append({
                "docx": attachment2_path,
                "target_text": text,
                "filename": ATTACHMENT2_PACKAGE_FILENAME,
            })
            item_para = _para(
                doc, text, BODY_FONT, BODY_SIZE_PT, False, None, False)
            # “附件：”占3字符，正文首行缩进2字符，因此“2.”与“1.”在5字符处对齐。
            _set_left_indent_chars(item_para, 5, BODY_SIZE_PT)
        elif text == "附件：":
            _para(doc)
            _para(doc)
            _para(doc, text, BODY_FONT, BODY_SIZE_PT, False, None, True)
        else:
            is_greeting = not greeting_seen
            greeting_seen = True
            _para(doc, text, BODY_FONT, BODY_SIZE_PT, False, None,
                  not is_greeting)
    # 页底落款：新节完整沿用第一节的页面尺寸/方向/页边距，避免落款页被误置为横版比例。
    first_section = doc.sections[0]
    sign_section = doc.add_section(WD_SECTION.NEW_PAGE)
    sign_section.orientation = first_section.orientation
    sign_section.page_width = first_section.page_width
    sign_section.page_height = first_section.page_height
    sign_section.top_margin = first_section.top_margin
    sign_section.bottom_margin = first_section.bottom_margin
    sign_section.left_margin = first_section.left_margin
    sign_section.right_margin = first_section.right_margin
    for _ in range(5):
        _para(doc)
    _para(doc, "运营共享服务中心", BODY_FONT, BODY_SIZE_PT, False, WD_ALIGN_PARAGRAPH.RIGHT)
    _para(doc, datetime.now().strftime("%Y年%-m月%-d日"), BODY_FONT, BODY_SIZE_PT,
          False, WD_ALIGN_PARAGRAPH.RIGHT)

    # 抄送信息与拟稿/审核之间用整行长横线分隔。
    distribution = _para(
        doc, f"送：{group_name}" if group_name else "送：相关单位",
        BODY_FONT, DISTRIBUTION_SIZE_PT,
    )
    _set_paragraph_border(distribution, "bottom", sz=12, space=6)

    sign = _para(doc)
    sign.paragraph_format.tab_stops.add_tab_stop(Cm(15.6), WD_TAB_ALIGNMENT.RIGHT)
    run = sign.add_run("拟稿：     \t审核：   ")
    _font(run)

    for _ in range(3):
        _para(doc)
    ai_note = _para(doc, "此报告为AI生成，请谨慎使用。", TITLE_FONT, 9, False, WD_ALIGN_PARAGRAPH.CENTER)
    ai_note.paragraph_format.space_before = Pt(0)
    ai_note.paragraph_format.space_after = Pt(0)
    ai_note.paragraph_format.line_spacing = 1.0
    ai_note.runs[0].font.color.rgb = RGBColor(0x59, 0x59, 0x59)

    _add_page_numbers(doc)
    doc.save(output_path)
    if ole_embed_sources:
        # 图标预览图：assets/icons/attachment_icon.png（可选，缺省回退内置 Package 图标）
        icon_path = skill_package_path(
            "assets", "icons", "attachment_icon.png")
        try:
            embed_docx_objects(
                output_path, output_path, ole_embed_sources,
                icon_png=icon_path if icon_path.exists() else None)
        except OleGenerationError as exc:
            warning = (
                "正文 OLE 附件嵌入失败，交付 ZIP 将仅包含三份独立 DOCX；"
                f"原因：{exc}")
            print(f"[警告] {warning}", flush=True)
            if on_ole_generation_error:
                on_ole_generation_error(warning)
    return str(output_path)
