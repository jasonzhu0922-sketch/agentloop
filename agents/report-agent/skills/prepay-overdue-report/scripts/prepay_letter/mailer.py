"""报告邮件发送：账套 -> 收件人映射 + SMTP 附件发送。

映射来源支持两种：
1. 独立 CSV（默认项目根目录 recipients.csv）：
   company_code,emails,cc,period,enabled
2. 账套清单 CSV 中直接带 email / emails / recipient_emails 列

为避免误发，发送必须显式开启（CLI 使用 --send-email）；--email-dry-run 只预览。
"""
from __future__ import annotations

import csv
import json
import os
import re
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from pathlib import Path

from scripts.reporting.sandbox_paths import upload_input_path


from . import config
from .pipeline import period_label


EMAIL_SPLIT_RE = re.compile(r"[\s,;，；、]+")
EMAIL_RE = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$"
)

CODE_KEYS = ("company_code", "COMPANY_CODE", "ACCOUNT_CODE", "account_code")
EMAIL_KEYS = (
    "emails", "EMAILS", "email", "EMAIL", "recipient_emails", "RECIPIENT_EMAILS",
    "user_email", "USER_EMAIL", "to", "TO",
)
CC_KEYS = ("cc", "CC", "cc_emails", "CC_EMAILS")
PERIOD_KEYS = ("period", "PERIOD")
ENABLED_KEYS = ("enabled", "ENABLED")


def _first(row, keys, default=""):
    """按候选列名取第一个非空值，兼容手工清单与 API 大写列名。"""
    for key in keys:
        if key in row and str(row[key]).strip():
            return str(row[key]).strip()
    return default


def _bool_env(name, default=False):
    """读取 .env 中的布尔值。"""
    value = str(os.getenv(name, default)).strip().lower()
    return value in ("1", "true", "yes", "on", "y")


def parse_email_addresses(value):
    """把单元格中的一个/多个邮箱解析为列表，保留顺序去重。"""
    if not value:
        return []
    values = value if isinstance(value, (list, tuple, set)) else [value]
    result = []
    for item in values:
        for email in EMAIL_SPLIT_RE.split(str(item).strip()):
            email = email.strip("<>")
            if not email:
                continue
            if not EMAIL_RE.fullmatch(email):
                raise ValueError(f"邮箱格式不正确: {email}")
            if email not in result:
                result.append(email)
    return result


def _read_rows(path):
    path = upload_input_path(path)
    if path.suffix.lower() == ".json":
        data = json.loads(path.read_text(encoding="utf-8"))
        return data.get("recipients", data.get("accounts", data)) if isinstance(data, dict) else data
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def _merge_target(target, row):
    emails = parse_email_addresses(_first(row, EMAIL_KEYS))
    cc_emails = parse_email_addresses(_first(row, CC_KEYS))
    for email in emails:
        if email not in target["emails"]:
            target["emails"].append(email)
    for email in cc_emails:
        if email not in target["cc_emails"]:
            target["cc_emails"].append(email)
    return target


def load_email_map(path, period=""):
    """读取独立邮箱映射 CSV/JSON。

    period 为空时返回所有行；否则只保留 period 为空的全局映射和 period 完全相等的映射。
    同一账套多行会合并收件人，便于维护多个联系人。
    """
    path = Path(path)
    if not path.exists():
        raise FileNotFoundError(f"邮箱映射文件不存在: {path}")

    result = {}
    for row in _read_rows(path):
        enabled = _first(row, ENABLED_KEYS, "1").lower()
        if enabled in ("0", "false", "no", "n"):
            continue
        code = _first(row, CODE_KEYS)
        if not code:
            continue
        row_period = _first(row, PERIOD_KEYS)
        if period and row_period and row_period != str(period):
            continue
        target = result.setdefault(code, {"emails": [], "cc_emails": []})
        _merge_target(target, row)
    return result


def build_email_targets(accounts, email_map_path=None, period=""):
    """合并账套清单内嵌邮箱列与独立邮箱映射，返回 {company_code: {...}}。"""
    targets = {}

    # 账套清单自身带邮箱列时先加载，便于手工 accounts.csv 一份文件维护
    for account in accounts or []:
        code = str(account.get("company_code", "")).strip()
        if not code:
            continue
        row = {
            "emails": account.get("emails", account.get("email", "")),
            "cc": account.get("cc_emails", account.get("cc", "")),
        }
        target = targets.setdefault(code, {"emails": [], "cc_emails": []})
        _merge_target(target, row)

    # 独立映射文件优先于“文件不存在”；两者同时存在时合并
    if email_map_path and (Path(email_map_path).exists() or not targets):
        for code, target in load_email_map(email_map_path, period=period).items():
            merged = targets.setdefault(code, {"emails": [], "cc_emails": []})
            merged["emails"].extend(
                e for e in target["emails"] if e not in merged["emails"])
            merged["cc_emails"].extend(
                e for e in target["cc_emails"] if e not in merged["cc_emails"])

    return {code: target for code, target in targets.items()
            if target["emails"] or target["cc_emails"]}


def get_smtp_config():
    """读取 SMTP 配置；host 未配置时抛错，避免误用默认服务器。"""
    config.load_env()
    host = os.getenv("SMTP_HOST", "").strip()
    if not host:
        raise RuntimeError("未配置 SMTP_HOST，请在 .env 中设置邮件服务器")

    use_ssl = _bool_env("SMTP_SSL")
    use_tls = _bool_env("SMTP_USE_TLS")
    default_port = 465 if use_ssl else (587 if use_tls else 25)
    if use_ssl and use_tls:
        raise RuntimeError("SMTP_SSL 与 SMTP_USE_TLS 不能同时开启：465 使用 SSL，587 使用 STARTTLS")

    user = os.getenv("SMTP_USER", "").strip()
    password = os.getenv("SMTP_PASSWORD", "")
    sender = os.getenv("SMTP_SENDER", user).strip()
    if not sender:
        raise RuntimeError("未配置 SMTP_SENDER 或 SMTP_USER，无法确定发件人")
    if user and not password:
        raise RuntimeError("已配置 SMTP_USER，但未配置 SMTP_PASSWORD")

    return {
        "host": host,
        "port": int(os.getenv("SMTP_PORT", default_port)),
        "user": user,
        "password": password,
        "sender": sender,
        "use_ssl": use_ssl,
        "use_tls": use_tls,
    }


def _email_body(company_name, period):
    label = period_label(period)
    name = company_name or "贵司"
    return f"""{name}：

您好！

附件为 {name} {label}《关于预付账款超期提示》，请查收并跟进处理。

运营共享服务中心
"""


def send_report_email(docx_path, company_code, company_name, period, recipients,
                      cc=None, smtp_config=None, dry_run=False):
    """发送单个 DOCX 报告，返回发送结果 dict。dry_run 时不连接 SMTP。"""
    docx_path = Path(docx_path)
    recipients = parse_email_addresses(recipients or [])
    cc = parse_email_addresses(cc or [])
    base = {
        "company_code": str(company_code), "company_name": company_name or "",
        "period": str(period), "recipients": recipients, "cc": cc,
        "docx": str(docx_path), "error": "",
    }

    if not recipients:
        return {**base, "status": "no_recipient"}
    if not docx_path.is_file():
        return {**base, "status": "missing_report",
                "error": f"报告不存在: {docx_path}"}
    if dry_run:
        return {**base, "status": "dry_run"}
    return {
        **base,
        "status": "failed",
        "error": (
            "脚本内 SMTP 发送已停用；请使用平台 email.send 发送已生成的 DOCX"
        ),
    }

    try:
        cfg = smtp_config or get_smtp_config()
    except Exception as e:
        return {**base, "status": "failed", "error": f"{type(e).__name__}: {e}"}

    msg = EmailMessage()
    msg["From"] = cfg["sender"]
    msg["To"] = ", ".join(recipients)
    if cc:
        msg["Cc"] = ", ".join(cc)
    msg["Subject"] = f"{company_name or company_code} {period_label(period)}预付账款超期提示"
    msg["Date"] = formatdate(localtime=True)
    msg["Message-ID"] = make_msgid()
    msg.set_content(_email_body(company_name, period), charset="utf-8")

    try:
        content = docx_path.read_bytes()
    except OSError as e:
        return {**base, "status": "failed", "error": f"{type(e).__name__}: {e}"}

    msg.add_attachment(
        content,
        maintype="application",
        subtype="vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename=docx_path.name,
    )

    try:
        context = ssl.create_default_context()
        if cfg["use_ssl"]:
            server = smtplib.SMTP_SSL(cfg["host"], cfg["port"], context=context)
        else:
            server = smtplib.SMTP(cfg["host"], cfg["port"])
        with server:
            server.ehlo()
            if cfg["use_tls"]:
                server.starttls(context=context)
                server.ehlo()
            if cfg["user"]:
                server.login(cfg["user"], cfg["password"])
            server.send_message(msg)
        return {**base, "status": "sent"}
    except Exception as e:
        return {**base, "status": "failed", "error": f"{type(e).__name__}: {e}"}


def _result_docx(result, workdir=None):
    """从批量结果中定位最终 DOCX；兼容 skipped 项没有 outputs 的情况。"""
    if workdir is None:
        workdir = result.get("workdir", "")
    path = Path(workdir) if workdir else Path()
    if result.get("docx_name") and (path / result["docx_name"]).is_file():
        return path / result["docx_name"]

    output = (result.get("outputs") or {}).get("docx", "")
    if output and Path(output).is_file():
        return Path(output)

    # 兜底：取独立目录内除 report.docx 以外的最终命名文件
    candidates = [p for p in path.glob("*.docx") if p.name != "report.docx"]
    if candidates:
        return max(candidates, key=lambda p: p.stat().st_mtime)
    return path / (result.get("docx_name") or "report.docx")


def write_email_summary(summary_path, results):
    """写邮件发送汇总 CSV。"""
    with open(summary_path, "w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow([
            "company_code", "company_name", "period", "status",
            "recipients", "cc", "docx", "error",
        ])
        for r in results:
            writer.writerow([
                r["company_code"], r.get("company_name", ""), r["period"], r["status"],
                ";".join(r.get("recipients", [])), ";".join(r.get("cc", [])),
                r.get("docx", ""), r.get("error", ""),
            ])


def send_generated_reports(results, email_targets, base_dir=None, *,
                            smtp_config=None, dry_run=False):
    """批量发送生成结果；返回邮件状态列表，并把状态回写到 result。"""
    base_dir = (
        runtime_output_path(path=base_dir) if base_dir
        else runtime_output_path("prepay_overdue"))
    status_path = base_dir / "email_status.jsonl"
    summary_path = base_dir / "email_summary.csv"
    status_path.parent.mkdir(parents=True, exist_ok=True)

    sent = []
    for result in results:
        code = str(result.get("company_code", ""))
        target = (email_targets or {}).get(code, {})
        docx_path = _result_docx(result)
        email_result = send_report_email(
            docx_path, code, result.get("company_name", ""), result.get("period", ""),
            target.get("emails", []), cc=target.get("cc_emails", []),
            smtp_config=smtp_config, dry_run=dry_run,
        )
        if result.get("status") == "missing":
            email_result["status"] = "missing_report"
            email_result["error"] = "未找到最终命名 DOCX"
        elif result.get("status") not in ("success", "skipped"):
            email_result["status"] = "generation_failed"
            email_result["error"] = email_result["error"] or result.get("error", "")
        result["email_status"] = email_result["status"]
        result["email_recipients"] = email_result["recipients"]
        result["email_error"] = email_result["error"]
        sent.append(email_result)

    with open(status_path, "w", encoding="utf-8") as f:
        for item in sent:
            f.write(json.dumps(item, ensure_ascii=False) + "\n")
    write_email_summary(summary_path, sent)
    # 批量生成入口已有 summary.csv 时，同步补充邮件结果，避免看板需要拼接两份文件
    generation_summary = base_dir / "summary.csv"
    if generation_summary.exists():
        from .batch import write_summary
        write_summary(generation_summary, results)
    return sent
