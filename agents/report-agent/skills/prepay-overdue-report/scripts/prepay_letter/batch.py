"""多账套批量生成：清单驱动 + 状态跟踪 + 失败重试 + 汇总。

任何中枢可复用：generate_batch(accounts, base_dir=...) 或
CLI：python prepay-overdue-report/scripts/batch_generate.py --accounts batch/accounts.csv
"""
import csv
import json
import os
import re
import calendar
import shutil
import threading
import tempfile
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import date, datetime
from pathlib import Path
import zipfile

from . import config
from .aggregate import BIZ_COLS
from .aggregate_prepay import build_rankings, weighted_overdue_rmb_amt
from .pipeline import docx_filename, generate_one
from .render import render_rankings_md
from scripts.reporting.sandbox_paths import runtime_output_path, upload_input_path


def _available_cpu_count():
    """返回当前进程可用的 CPU 数，兼容不支持 affinity 的平台。"""
    try:
        return len(os.sched_getaffinity(0))
    except AttributeError:
        return os.cpu_count() or 1


def _generate_batch_item(item):
    """在独立进程中生成一个账套，返回可 pickle 的结果字典。"""
    if item["skip"]:
        return {
            "company_code": item["company_code"],
            "company_name": item["company_name"],
            "period": item["period"],
            "status": "skipped",
            "error": "",
            "workdir": str(item["workdir"]),
            "outputs": {"docx": str(item["workdir"] / item["docx_name"])},
            "duration_s": 0.0,
            "docx_name": item["docx_name"],
            "note": item.get("note", ""),
        }
    result = generate_one(
        item["company_code"],
        item["company_name"],
        item["period"],
        workdir=item["workdir"],
        skip_fetch=item["skip_fetch"],
        llm_config=item.get("llm_config"),
        no_dedup=item["no_dedup"],
        retries=item["retries"],
        docx_name=item.get("docx_name"),
        company_account=item.get("company_account", ""),
    )
    result["note"] = item.get("note", "")
    result["docx_name"] = item["docx_name"]
    return result


def load_accounts(path):
    """读取账套清单（CSV 或 JSON）。

    CSV 列：company_code, company_name, company_account, period, enabled, note，
    以及可选 emails / cc_emails。
    JSON 可为数组或 {"accounts": [...]}。enabled 为 0/false/no 时跳过该项。
    """
    path = upload_input_path(path)
    if path.suffix.lower() == ".json":
        data = json.loads(path.read_text(encoding="utf-8"))
        rows = data.get("accounts", data) if isinstance(data, dict) else data
    else:
        with open(path, encoding="utf-8") as f:
            rows = list(csv.DictReader(f))

    accounts = []
    for r in rows:
        # 兼容手工清单（company_code...）与 RPT02 原始输出（COMPANY_CODE...）两种列名
        enabled = str(r.get("enabled", r.get("ENABLED", "1"))).strip().lower()
        if enabled in ("0", "false", "no", "n", ""):
            continue
        code = str(r.get("company_code", r.get("COMPANY_CODE", ""))).strip()
        if not code:
            continue
        accounts.append({
            "company_code": code,
            "company_name": str(r.get("company_name", r.get("COMPANY_CODE_CN", ""))).strip(),
            "company_account": str(
                r.get("company_account", r.get("COMPANY_ACCOUNT", ""))).strip(),
            "period": str(r.get("period", r.get("PERIOD", ""))).strip(),
            "note": str(r.get("note", r.get("NOTE", ""))).strip(),
            "share_center_branch_cn": str(
                r.get("share_center_branch_cn", r.get("SHARE_CENTER_BRANCH_CN", ""))).strip(),
            "emails": str(r.get("emails", r.get("EMAILS", r.get("email", r.get("EMAIL", ""))))).strip(),
            "cc_emails": str(r.get("cc_emails", r.get("CC_EMAILS", r.get("cc", r.get("CC", ""))))).strip(),
        })
    return accounts


def build_batch_rankings(results, report_date=None):
    """批量账套排名：对比各输入账套的汇总情况（金额/笔数/时间/综合）。

    从每个账套的 aggregated.json 读取汇总指标（total_rmb_amt / total_record_count /
    max_overdue_expire）构造实体；超期天数按“该账套查询月份最后一天-最早合同截止日”
    重算，不依赖 aggregated.json 当初生成时的报告日期。
    返回 rankings dict（供 render_rankings_md 渲染）。
    """
    report_date = report_date or datetime.now().date()
    entities = []
    for res in results:
        workdir = Path(res.get("workdir") or "")
        agg_path = workdir / "aggregated.json"
        if not agg_path.exists():
            continue
        try:
            agg = json.loads(agg_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        code = str(res.get("company_code", "")).strip()
        name = str(res.get("company_name", "") or agg.get("company_name", "")).strip()
        period = str(res.get("period") or agg.get("period_end") or "").strip()
        weighted_overdue = agg.get("total_weighted_overdue_rmb_amt")
        if weighted_overdue is None:
            data_path = workdir / "data.csv"
            if data_path.exists():
                import pandas as pd
                data = pd.read_csv(data_path).drop_duplicates(subset=BIZ_COLS)
                if not period:
                    weighted_overdue = 0.0
                else:
                    try:
                        weighted_overdue = weighted_overdue_rmb_amt(data, period=period)
                    except ValueError:
                        weighted_overdue = 0.0
            else:
                weighted_overdue = 0.0
        entities.append({
            "name": f"{code} {name}".strip(),
            "rmb_amt": agg.get("total_rmb_amt",
                               float(agg.get("total_rmb_amt_wan", 0)) * 10000),
            "record_count": agg.get("total_record_count", 0),
            "weighted_overdue_rmb_amt": weighted_overdue,
            "max_overdue_days": _overdue_days_at_period_end(
                period, agg.get("max_overdue_expire", "")),
            "max_overdue_expire": agg.get("max_overdue_expire", ""),
        })
    return build_rankings(entities, report_date)


def _overdue_days_at_period_end(period, expire_text):
    """按查询月份最后一天计算最长超期天数。

    period 为 YYYYMM；expire_text 为 aggregated.json 中的中文日期。
    期间缺失或截止日无法解析时不参与时间/综合排名。
    """
    period = str(period or "").strip()
    expire_text = str(expire_text or "").strip()
    if len(period) != 6 or not period.isdigit() or not expire_text:
        return None
    try:
        year, month = int(period[:4]), int(period[4:6])
        expire = datetime.strptime(expire_text, "%Y年%m月%d日").date()
        _, last_day = calendar.monthrange(year, month)
    except (ValueError, OverflowError):
        return None
    return (date(year, month, last_day) - expire).days


def generate_batch(accounts, base_dir=None, *, workers=None, retries=3,
                   skip_fetch=False, force=False, llm_config=None,
                   no_dedup=False, dry_run=False, limit=0, report_date=None):
    """批量生成多账套提示函。

    每个账套独立工作目录 <base>/<code>_<period>/（默认 base=products/prepay_overdue）；
    状态逐项追加到 <base>/status.jsonl，最终汇总 <base>/summary.csv。
    limit：仅处理清单前 N 条（0=全部，开发调试用）。
    workers：缺省为 min(CPU 数, 待生成账套数)；多 worker 使用独立进程。
    返回结果列表（与 status.jsonl 一致）。
    """
    if limit and limit > 0:
        accounts = list(accounts)[:limit]
    base_dir = (
        runtime_output_path(path=base_dir) if base_dir
        else runtime_output_path("prepay_overdue"))
    runs_dir = base_dir
    runs_dir.mkdir(parents=True, exist_ok=True)
    status_path = base_dir / "status.jsonl"
    summary_path = base_dir / "summary.csv"

    plan = []
    for a in accounts:
        workdir = runs_dir / f"{a['company_code']}_{a['period']}"
        docx_name = docx_filename(
            a.get("share_center_branch_cn", ""), a["company_code"], a["company_name"])
        skip = (not force) and (workdir / docx_name).exists()
        plan.append({
            **a,
            "workdir": workdir,
            "docx_name": docx_name,
            "skip": skip,
            "skip_fetch": skip_fetch,
            "no_dedup": no_dedup,
            "retries": retries,
            "llm_config": llm_config,
        })

    if dry_run:
        todo = sum(1 for p in plan if not p["skip"])
        skipped = sum(1 for p in plan if p["skip"])
        print(f"[批量] dry-run：共 {len(plan)} 项，待生成 {todo} 项，"
              f"跳过 {skipped} 项（已存在 docx）")
        return [{
            "company_code": p["company_code"], "company_name": p["company_name"],
            "period": p["period"], "status": "skipped" if p["skip"] else "pending",
            "error": "", "workdir": str(p["workdir"]), "outputs": {},
            "duration_s": 0.0, "note": p.get("note", ""),
        } for p in plan]

    # 清空本次状态，逐项追加（线程安全）
    status_path.write_text("", encoding="utf-8")
    lock = threading.Lock()

    def record(res):
        with lock:
            with open(status_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(res, ensure_ascii=False) + "\n")

    def run_one(item):
        res = _generate_batch_item(item)
        res["docx_name"] = item["docx_name"]
        record(res)
        return res

    results = []
    if workers is None:
        workers = _available_cpu_count()
    worker_count = max(1, min(workers, len(plan)))
    print(f"[批量] 进程数 {worker_count}")
    if worker_count > 1:
        with ProcessPoolExecutor(max_workers=worker_count) as ex:
            futures = {ex.submit(_generate_batch_item, item): item for item in plan}
            for fut in as_completed(futures):
                res = fut.result()
                res["docx_name"] = futures[fut]["docx_name"]
                record(res)
                results.append(res)
    else:
        for item in plan:
            results.append(run_one(item))

    write_summary(summary_path, results)
    successful_results = [r for r in results if r["status"] == "success"]
    if successful_results:
        print(
            "[阶段计时] "
            f"aggregate_sum_s={sum(r.get('aggregate_s', 0) for r in successful_results):.3f} "
            f"render_sum_s={sum(r.get('render_s', 0) for r in successful_results):.3f} "
            f"export_sum_s={sum(r.get('export_s', 0) for r in successful_results):.3f}; "
            f"aggregate_max_s={max(r.get('aggregate_s', 0) for r in successful_results):.3f} "
            f"render_max_s={max(r.get('render_s', 0) for r in successful_results):.3f} "
            f"export_max_s={max(r.get('export_s', 0) for r in successful_results):.3f}"
        )

    # 批量账套排名：对比各输入账套汇总情况，写入 <base>/rankings.md
    rankings = build_batch_rankings(results, report_date=report_date)
    rankings_path = base_dir / "rankings.md"
    rankings_path.write_text(render_rankings_md(rankings), encoding="utf-8")
    print(f"[批量] 账套排名 -> {rankings_path}（{rankings.get('total_entities', 0)} 个账套，"
          f"列示前 {rankings.get('top_n', 0)} 名）")
    top_summary = {
        key: [
            {"name": item["name"], **{
                metric: item[metric]
                for metric in metrics if metric in item
            }}
            for item in rankings.get(key, [])[:3]
        ]
        for key, metrics in {
            "by_amount": ("rmb_amt",),
            "by_count": ("record_count",),
            "by_time": ("overdue_days", "expire_date"),
            "overall": ("composite",),
        }.items()
    }
    print("[批量Top] " + json.dumps(top_summary, ensure_ascii=False))
    return results


def default_delivery_zip_path(base_dir, period, regions=None):
    """返回批量 DOCX 交付 ZIP 的默认路径；地区必须明确，禁止默认 all。"""
    if regions is None:
        regions = []
    elif isinstance(regions, str):
        regions = [regions]
    else:
        regions = list(regions)
    regions = [str(region).strip() for region in regions if str(region).strip()]
    if not regions:
        raise ValueError("delivery ZIP requires at least one region")
    region_part = "_".join(regions)
    region_part = re.sub(r"[^\w\-.]+", "_", region_part).strip("_") or "all"
    period = str(period or "unknown")
    return Path(base_dir) / f"{period}_{region_part}_预付账款超期提示.zip"


_ZIP_UTF8_FLAG = 0x800


class _Utf8ZipInfo(zipfile.ZipInfo):
    """ZIP entry whose filename is always declared as UTF-8 (EFS bit)."""

    def _encodeFilenameFlags(self):
        # ZIP spec bit 11 marks filename/comment as UTF-8.  Some unzip and
        # preview components fall back to CP437/local codepage when the flag
        # is omitted, so set it even for ASCII names.
        return (
            self.filename.encode("utf-8"),
            self.flag_bits | _ZIP_UTF8_FLAG,
        )


def _utf8_zip_info(document: Path) -> zipfile.ZipInfo:
    """Create metadata for a document entry with explicit UTF-8 naming."""
    info = _Utf8ZipInfo.from_file(document, document.name)
    info.compress_type = zipfile.ZIP_STORED
    return info


def package_batch_docx(results, output_path):
    """把批量结果中的成功与历史跳过 DOCX 打包为交付 ZIP。

    只归档最终交付文件，不包含 data.csv / aggregated.json / report.md 等过程产物。
    返回 dict：path / count / files / missing。
    """
    output_path = Path(output_path)
    documents = []
    seen_paths = set()
    seen_names = {}
    missing = []

    for result in results:
        if result.get("status") not in {"success", "skipped"}:
            continue
        value = (result.get("outputs") or {}).get("docx")
        if not value:
            missing.append(str(result.get("company_code", "")))
            continue
        document = Path(value)
        if not document.is_file():
            missing.append(str(document))
            continue
        resolved = document.resolve()
        if resolved in seen_paths:
            continue
        if document.name in seen_names:
            raise ValueError(
                f"DOCX 文件名重复，无法平铺打包: {document.name} "
                f"({seen_names[document.name]} / {document})"
            )
        seen_paths.add(resolved)
        seen_names[document.name] = str(document)
        documents.append(document)

    if missing:
        raise FileNotFoundError("批量结果缺少待交付 DOCX: " + ", ".join(missing))

    if not documents:
        output_path.unlink(missing_ok=True)
        return {
            "path": str(output_path),
            "count": 0,
            "files": [],
            "missing": missing,
        }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
            prefix=f".{output_path.name}.", suffix=".tmp",
            dir=output_path.parent, delete=False) as temporary:
        temporary_path = Path(temporary.name)
    try:
        with zipfile.ZipFile(temporary_path, "w", zipfile.ZIP_STORED) as archive:
            for document in documents:
                info = _utf8_zip_info(document)
                with archive.open(info, "w") as destination, \
                        document.open("rb") as source:
                    shutil.copyfileobj(source, destination, 1024 * 8)
        temporary_path.replace(output_path)
    finally:
        temporary_path.unlink(missing_ok=True)

    return {
        "path": str(output_path),
        "count": len(documents),
        "files": [document.name for document in documents],
        "missing": missing,
    }


def write_summary(summary_path, results):
    """写汇总 CSV：公司、期间、结果、输出路径、耗时。"""
    with open(summary_path, "w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["company_code", "company_name", "period", "status",
                         "error", "docx", "workdir", "duration_s",
                         "aggregate_s", "render_s", "export_s",
                         "email_status", "email_recipients", "email_error"])
        for r in results:
            writer.writerow([
                r["company_code"], r.get("company_name", ""), r["period"],
                r["status"], r.get("error", ""),
                (r.get("outputs") or {}).get("docx", ""),
                r.get("workdir", ""), r.get("duration_s", 0),
                r.get("aggregate_s", 0), r.get("render_s", 0),
                r.get("export_s", 0),
                r.get("email_status", ""), ";".join(r.get("email_recipients", [])),
                r.get("email_error", ""),
            ])
