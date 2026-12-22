"""Export only verified account pages from a Runtime materialization."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from report_agent_runtime.mcp_client import ACCOUNT_LIST, ReportDataClient


def collect(request, reader):
    if (not isinstance(request, dict) or set(request) - {"period", "region"}
            or not re.fullmatch(r"20[0-9]{2}(0[1-9]|1[0-2])", request.get("period", ""))
            or ("region" in request and not request["region"].strip())):
        raise ValueError("需要明确的账套月份和有效的地区范围")
    pages = [(e, d) for e, d in reader.directory_entries(request["period"])
             if d["operation"] == ACCOUNT_LIST and d.get("region") == request.get("region")]
    if not pages:
        return [], [], request
    identities = {(e["value"]["serverKey"], d["source"]["version"], d["source"]["directoryRowCount"],
                   d["matchCount"]) for e, d in pages}
    if len(identities) != 1:
        raise ValueError("账套分页来源或版本冲突")
    rows, refs = [], []
    for entry, page in sorted(pages, key=lambda pair: pair[1]["offset"]):
        if (page["offset"] != len(rows) or ("region" not in request and page["matchCount"] != page["source"]["directoryRowCount"])
                or (page["matchCount"] and not page["matches"])
                or ("region" in request and any(r["shareCenter"] != request["region"].strip() for r in page["matches"]))):
            raise ValueError("账套分页缺失、重复或超出范围")
        rows.extend(page["matches"])
        refs.append(entry["sourceResultRef"])
        cursor = page.get("nextCursor")
        if bool(cursor) != (len(rows) < page["matchCount"]):
            raise ValueError("账套分页与声明总数不一致")
    return rows, refs, {**request, "cursor": cursor} if cursor else None


def workbook(path, period, rows):
    # Inline strings preserve leading zeros and keep user data out of formulas.
    ns = "http://schemas.openxmlformats.org/"
    rel = ns + "officeDocument/2006/relationships"
    main = ns + "spreadsheetml/2006/main"
    def link(kind, target):
        return (f'<Relationships xmlns="{ns}package/2006/relationships">'
                f'<Relationship Id="rId1" Type="{rel}/{kind}" Target="{target}"/></Relationships>')
    content = "application/vnd.openxmlformats-officedocument.spreadsheetml."
    headers = ["期间", "账套代码", "公司名称", "本位币", "共享中心"]
    values = [[period, r["accountCode"], r["companyName"], r.get("currency", ""), r.get("shareCenter", "")] for r in rows]
    sheet = [f'<worksheet xmlns="{main}"><sheetViews><sheetView workbookViewId="0">'
             '<pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><cols>']
    for i, width in enumerate([12, 18, 54, 13, 28], 1):
        sheet.append(f'<col min="{i}" max="{i}" width="{width}" customWidth="1"/>')
    sheet.append("</cols><sheetData>")
    for number, row in enumerate([headers, *values], 1):
        sheet.append(f'<row r="{number}">')
        for col, value in zip("ABCDE", row):
            sheet.append(f'<c r="{col}{number}" t="inlineStr"><is><t>{escape(value)}</t></is></c>')
        sheet.append("</row>")
    sheet.append(f'</sheetData><autoFilter ref="A1:E{len(rows)+1}"/></worksheet>')
    from xml.etree.ElementTree import fromstring
    xml = "".join(sheet)
    fromstring(xml)
    path.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(path, "x", ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", f'<Types xmlns="{ns}package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   f'<Override PartName="/xl/workbook.xml" ContentType="{content}sheet.main+xml"/>'
                   f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{content}worksheet+xml"/></Types>')
        z.writestr("_rels/.rels", link("officeDocument", "xl/workbook.xml"))
        z.writestr("xl/_rels/workbook.xml.rels", link("worksheet", "worksheets/sheet1.xml"))
        z.writestr("xl/workbook.xml", f'<workbook xmlns="{main}" xmlns:r="{rel}"><sheets>'
                   f'<sheet name="账套清单 {period}" sheetId="1" r:id="rId1"/></sheets></workbook>')
        z.writestr("xl/worksheets/sheet1.xml", xml)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["prepare-inputs", "generate"])
    parser.add_argument("--request-json", required=True, type=json.loads)
    parser.add_argument("--input-file", nargs="?")
    parser.add_argument("--output")
    args = parser.parse_args()
    request = args.request_json
    rows, refs, pending = collect(request, ReportDataClient(input_file=args.input_file or None))
    if args.action == "prepare-inputs":
        return {"schema": "report-agent.sourceInputs/v1", "status": "calls_required" if pending else "ready",
                "calls": [{"tool": ACCOUNT_LIST, "arguments": pending}] if pending else [],
                "remainingCallCount": 0, "sourceErrors": [], "rowCount": len(rows)}
    if pending or not refs:
        raise ValueError("账套清单不完整")
    root = Path(os.environ["AGENTLOOP_WORKSPACE_ROOT"]).resolve()
    path = (root / args.output).resolve()
    if not path.is_relative_to(root) or path.suffix != ".xlsx" or any(s.startswith(".") for s in path.relative_to(root).parts):
        raise ValueError("请选择工作区内的新 XLSX 路径")
    workbook(path, request["period"], rows)
    return {"schema": "report-agent.accountExport/v1", "status": "success",
            "rowCount": len(rows), "request": request, "sourceResultRefs": refs,
            "path": str(path.relative_to(root)), "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "evidenceReceipt": {"schema": "agentloop.toolEvidenceReceipt/v1",
                                "evidenceKinds": {"satisfied": ["source_summary", "record_counts"], "caveated": [], "failed": []}}}


if __name__ == "__main__":
    print(json.dumps(main(), ensure_ascii=False))
