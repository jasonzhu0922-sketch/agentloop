"""禁入供应商结算提示生成流水线。"""
from __future__ import annotations

import time
import json
import re
from pathlib import Path
import tempfile
from zipfile import BadZipFile, ZipFile
import zipfile

import pandas as pd

from .aggregate import aggregate_files
from .call_api import call_api_04, call_api_05, fetch_report_data
from .export import ATTACHMENT1_DOCX_FILENAME, ATTACHMENT2_DOCX_FILENAME, export_docx
from .insights import insights_filename, write_insights
from .render import render_report
from scripts.reporting.sandbox_paths import runtime_output_path
from scripts.reporting.csv_io import read_csv_compat


def period_label(period_start, period_end=None):
    """兼容单参数；统一输出期间范围文本。"""
    from scripts.reporting.periods import period_range_label
    end = period_end or period_start
    return period_range_label(period_start, end)


def sanitize_filename(name):
    """清理公司简称中不适合出现在 Windows/macOS 文件名中的字符。"""
    return re.sub(r'[\\/:*?"<>|\r\n\t]', "_", str(name)).strip()


def report_docx_filename(group_name):
    """主 DOCX 文件名：{公司简称}_关于加强禁入供应商结算管理的提示.docx。"""
    group_name = sanitize_filename(group_name)
    prefix = f"{group_name}_" if group_name else ""
    return f"{prefix}关于加强禁入供应商结算管理的提示.docx"


def attachment2_docx_filename(group_name):
    """附件二 OLE Package 打开时显示的文件名。"""
    return ATTACHMENT2_DOCX_FILENAME


def delivery_zip_filename(group_name):
    """返回单报告最终交付 ZIP 文件名。"""
    group_name = sanitize_filename(group_name)
    prefix = f"{group_name}_" if group_name else ""
    return f"{prefix}禁入供应商结算管理提示.zip"


def _cache_is_current(data1_path: Path, data2_path: Path, data4_path: Path, data5_path: Path,
                      aggregated_path: Path) -> bool:
    """Cached outputs are reusable only when all source CSVs are not newer."""
    if not aggregated_path.is_file():
        return False
    aggregated_mtime = aggregated_path.stat().st_mtime_ns
    return all(
        path.is_file() and path.stat().st_mtime_ns <= aggregated_mtime
        for path in (data1_path, data2_path, data4_path, data5_path)
    )


def _has_embedded_attachments(docx_path):
    """校验主 DOCX 是否已内嵌两个 OLE 附件，避免旧产物被误判为可跳过。"""
    try:
        with ZipFile(docx_path) as archive:
            names = archive.namelist()
            ole_parts = [
                name for name in names
                if name.startswith("word/embeddings/oleObject")
                and name.endswith(".bin")
            ]
            relations = archive.read("word/_rels/document.xml.rels").decode("utf-8")
            return len(ole_parts) >= 2 and "oleObject" in relations
    except (OSError, KeyError, TypeError, ValueError, BadZipFile):
        return False


def package_report_delivery(docx_path, attachment1_path, attachment2_path,
                            output_path, *, folder="", require_ole=True):
    """打包正文、附件一、附件二；默认要求正文已内嵌两个 OLE 附件。"""
    docx_path = Path(docx_path)
    attachment1_path = Path(attachment1_path)
    attachment2_path = Path(attachment2_path)
    output_path = Path(output_path)
    documents = (docx_path, attachment1_path, attachment2_path)
    missing = [str(path) for path in documents if not path.is_file()]
    if missing:
        raise FileNotFoundError("交付文件缺失: " + ", ".join(missing))
    if require_ole and not _has_embedded_attachments(docx_path):
        raise ValueError(f"正文缺少内嵌 OLE 附件: {docx_path}")

    prefix = f"{folder.strip('/')}/" if folder else ""
    entries = [(path, f"{prefix}{path.name}") for path in documents]
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
            prefix=f".{output_path.name}.", suffix=".tmp",
            dir=output_path.parent, delete=False) as temporary:
        temporary_path = Path(temporary.name)
    try:
        with zipfile.ZipFile(
                temporary_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for source, arcname in entries:
                archive.write(source, arcname=arcname)
        temporary_path.replace(output_path)
    finally:
        temporary_path.unlink(missing_ok=True)
    return {
        "path": str(output_path),
        "count": len(entries),
        "files": [arcname for _source, arcname in entries],
    }


def generate_report(data1_path, data2_path, period_start, period_end, output_dir,
                    template_path, report_date=None, force=False, company_code=None,
                    skip_fetch=False, package_delivery=True, *, data4_path=None,
                    data5_path=None,
                    insights_only=False,
                    ):
    """生成 aggregated.json / report.md / DOCX；data 缺失时自动调用专用 API。"""
    output_dir = runtime_output_path(path=output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    data4_path = Path(data4_path) if data4_path else output_dir / "data4.csv"
    data5_path = Path(data5_path) if data5_path else output_dir / "data5.csv"
    data1_path = Path(data1_path)
    data2_path = Path(data2_path)
    data4_path = Path(data4_path)
    data5_path = Path(data5_path)
    json_path = output_dir / "aggregated.json"
    md_path = output_dir / "report.md"
    legacy_docx_path = output_dir / "关于加强禁入供应商结算管理的提示.docx"
    docx_filename = None
    cached_group_name = ""
    if json_path.exists():
        try:
            aggregated = json.loads(json_path.read_text(encoding="utf-8"))
            cached_group_name = aggregated.get("group_name", "")
            docx_filename = report_docx_filename(cached_group_name)
        except (OSError, ValueError, TypeError):
            docx_filename = None
    docx_path = output_dir / (docx_filename or legacy_docx_path.name)
    attachment1_path = output_dir / "attachments" / ATTACHMENT1_DOCX_FILENAME
    attachment2_path = output_dir / "attachments" / ATTACHMENT2_DOCX_FILENAME
    if (not force and docx_filename and not docx_path.exists()
            and legacy_docx_path.exists()):
        legacy_docx_path.rename(docx_path)

    complete_outputs = (
        all(path.exists() for path in (docx_path, attachment1_path, attachment2_path))
        and data4_path.exists() and data5_path.exists() and _has_embedded_attachments(docx_path)
    )
    if complete_outputs and not force and _cache_is_current(
            data1_path, data2_path, data4_path, data5_path, json_path):
        delivery_zip_path = output_dir / delivery_zip_filename(cached_group_name)
        try:
            package_report_delivery(
                docx_path, attachment1_path, attachment2_path, delivery_zip_path)
        except Exception as exc:
            return {
                "status": "failed", "error": f"{type(exc).__name__}: {exc}",
                "period": str(period_end), "period_start": str(period_start),
                "period_end": str(period_end), "workdir": str(output_dir),
                "outputs": {}, "duration_s": 0,
            }
        return {
            "status": "skipped", "error": "", "period": str(period_end),
            "workdir": str(output_dir),
            "warnings": [], "ole_embedded": True,
            "outputs": {
                "json": str(json_path), "md": str(md_path), "docx": str(docx_path),
                "attachment1": str(attachment1_path), "attachment2": str(attachment2_path),
                "data4": str(data4_path),
                "data5": str(data5_path),
                "insights": str(output_dir / insights_filename(period_start, period_end)),
                "delivery_zip": str(delivery_zip_path),
            },
            "duration_s": 0,
        }

    start = time.time()
    ole_warnings = []
    try:
        if not data1_path.exists() or not data2_path.exists():
            if skip_fetch:
                raise FileNotFoundError(
                    "已指定 --skip-fetch，但 data1/data2/data4/data5 存在缺失，不能调用 API 取数")
            missing = [str(p) for p in (data1_path, data2_path) if not p.exists()]
            print(f"[禁入供应商] 本地数据缺失，调用 API 生成: {', '.join(missing)}")
            data1_path, data2_path = fetch_report_data(
                company_code, period_start, period_end, data1_path, data2_path)
        if not data4_path.exists():
            if skip_fetch:
                raise FileNotFoundError(
                    "已指定 --skip-fetch，但 data4 存在缺失，不能调用 API 取数")
            bills = read_csv_compat(data1_path, dtype=str).fillna("")
            if "BILL_NO" not in bills.columns:
                raise ValueError("data1 缺少字段: BILL_NO，无法调用 S_BZ_OC_996")
            bill_nos = [
                str(value).strip() for value in bills["BILL_NO"]
                if str(value).strip()
            ]
            if not bill_nos:
                raise ValueError("data1 没有报支单号，无法调用 S_BZ_OC_996")
            print(f"[禁入供应商] data4 缺失，调用 S_BZ_OC_996 获取附件上传记录")
            call_api_04(
                bill_nos, [], output_path=data4_path)
        if not data5_path.exists():
            if skip_fetch:
                raise FileNotFoundError(
                    "已指定 --skip-fetch，但 data5 存在缺失，不能调用 API 取数")
            bills = read_csv_compat(data1_path, dtype=str).fillna("")
            if "BILL_NO" not in bills.columns:
                raise ValueError("data1 缺少字段: BILL_NO，无法调用 S_BZ_OC_995")
            bill_nos = [
                str(value).strip() for value in bills["BILL_NO"]
                if str(value).strip()
            ]
            if not bill_nos:
                raise ValueError("data1 没有报支单号，无法调用 S_BZ_OC_995")
            print(f"[禁入供应商] data5 缺失，调用 S_BZ_OC_995 获取智能审单标记")
            call_api_05(
                bill_nos, [], output_path=data5_path)
        aggregated = aggregate_files(
            data1_path, data2_path, period_start, period_end, json_path,
            data4_path=data4_path, data5_path=data5_path)
        insights_path = output_dir / insights_filename(period_start, period_end)
        write_insights(aggregated, insights_path, scope_code=str(company_code or ""))
        if insights_only:
            return {
                "status": "success", "error": "", "period": str(period_end),
                "period_start": str(period_start), "period_end": str(period_end),
                "workdir": str(output_dir), "warnings": [], "ole_embedded": False,
                "outputs": {
                    "data1": str(data1_path), "data2": str(data2_path),
                    "data4": str(data4_path), "json": str(json_path),
                    "data5": str(data5_path),
                    "insights": str(insights_path),
                },
                "duration_s": round(time.time() - start, 2),
            }
        docx_path = output_dir / report_docx_filename(aggregated["group_name"])
        markdown = render_report(aggregated, template_path)
        md_path.write_text(markdown, encoding="utf-8")
        export_docx(
                md_path, data1_path, docx_path,
                period_label(period_start, period_end),
                bill_details=aggregated["bill_details"],
                attachment2_filename=attachment2_docx_filename(
                    aggregated["group_name"]),
                on_ole_generation_error=ole_warnings.append,
                group_name=aggregated["group_name"],
                company_code=company_code)
        delivery_zip_path = output_dir / delivery_zip_filename(
            aggregated["group_name"])
        if package_delivery:
            package_report_delivery(
                docx_path, attachment1_path, attachment2_path, delivery_zip_path,
                require_ole=not ole_warnings)
        if legacy_docx_path.exists() and legacy_docx_path != docx_path:
            legacy_docx_path.unlink()
        return {
            "status": "success", "error": "", "period": str(period_end), "period_start": str(period_start),
            "period_end": str(period_end), "workdir": str(output_dir),
            "warnings": ole_warnings, "ole_embedded": not ole_warnings,
            "outputs": {
                "data1": str(data1_path), "data2": str(data2_path),
                "data4": str(data4_path),
                "data5": str(data5_path),
                "json": str(json_path), "md": str(md_path), "docx": str(docx_path),
                "insights": str(insights_path),
                "attachment1": str(attachment1_path), "attachment2": str(attachment2_path),
                **({"delivery_zip": str(delivery_zip_path)} if package_delivery else {}),
            },
            "duration_s": round(time.time() - start, 2),
        }
    except Exception as e:
        return {
            "status": "failed", "error": f"{type(e).__name__}: {e}",
            "period": str(period_end), "period_start": str(period_start),
            "period_end": str(period_end), "workdir": str(output_dir), "outputs": {},
            "duration_s": round(time.time() - start, 2),
        }
