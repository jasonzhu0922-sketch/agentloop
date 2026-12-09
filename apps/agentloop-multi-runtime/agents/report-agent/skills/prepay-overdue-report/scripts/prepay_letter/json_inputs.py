"""Normalize connector JSON inputs into the CSV files used by the pipeline."""
from __future__ import annotations

import csv
import json
import re
import tempfile
from collections import defaultdict
from pathlib import Path
from typing import Any

from scripts.reporting.sandbox_paths import upload_input_path


COMPANY_CODE_COLUMNS = ("COMPANY_CODE", "company_code", "companyInnerCode")


def _company_code(row: dict[str, Any]) -> str:
    for column in COMPANY_CODE_COLUMNS:
        value = str(row.get(column, "") or "").strip()
        if value:
            return value
    return ""

def _read_json(path: Path) -> Any:
    try:
        with path.open(encoding="utf-8-sig") as handle:
            return json.load(handle)
    except json.JSONDecodeError as exc:
        raise ValueError(f"JSON 格式错误: {path}: {exc}") from exc


def _resolve_json_inputs(arguments) -> list[Path]:
    paths = []
    for argument in arguments or []:
        path = upload_input_path(argument)
        if not path.is_file():
            raise FileNotFoundError(f"输入 JSON 不存在: {path}")
        paths.append(path)
    return paths


def _unwrap_result(document: Any) -> Any:
    if isinstance(document, list):
        return document
    if not isinstance(document, dict):
        raise ValueError("JSON 根节点必须是 object 或 array")

    candidates = []
    block = document.get("__blocks__")
    if isinstance(block, dict):
        candidates.append(block.get("result"))
    candidates.extend((document.get("result"), document.get("data"),
                       document.get("payload"), document.get("response")))
    for candidate in candidates:
        if isinstance(candidate, (list, dict)):
            return candidate
    return document


def _column_names(metadata: Any) -> list[str]:
    if isinstance(metadata, dict):
        metadata = metadata.get("columns")
    if not isinstance(metadata, list):
        return []
    names = []
    for item in metadata:
        if isinstance(item, str):
            name = item
        elif isinstance(item, dict):
            name = item.get("name") or item.get("field") or item.get(
                "column") or item.get("columnName")
        else:
            name = None
        if not name:
            raise ValueError(f"JSON 列定义缺少字段名: {item!r}")
        names.append(str(name))
    return names


def _json_page(document: Any) -> tuple[list[str], list[dict[str, Any]], bool]:
    result = _unwrap_result(document)
    if isinstance(result, list):
        rows, metadata = result, None
    elif isinstance(result, dict):
        if (not isinstance(result.get("rows"), list)
                and not isinstance(result.get("records"), list)
                and isinstance(result.get("result"), (list, dict))):
            return _json_page(result["result"])
        metadata = result.get("meta") or result.get("metadata") or result.get("columns")
        rows = result.get("rows")
        if rows is None:
            rows = result.get("records")
        if rows is None:
            rows = result.get("list")
        if rows is None:
            rows = result.get("accounts")
    else:
        raise ValueError("JSON 缺少 rows/records 或数组行数据")

    columns = _column_names(metadata)
    if not isinstance(rows, list):
        raise ValueError("JSON 的 rows/records 必须是数组")

    normalized = []
    for row in rows:
        if isinstance(row, dict):
            normalized.append(row)
        elif isinstance(row, list):
            if not columns or len(row) != len(columns):
                raise ValueError("JSON 数组行与列定义数量不一致")
            normalized.append(dict(zip(columns, row)))
        else:
            raise ValueError(
                f"JSON 行必须是 object 或 array，实际为 {type(row).__name__}")
    if not columns:
        columns = list(dict.fromkeys(key for row in normalized for key in row))
    return columns, normalized, bool(metadata)


def _write_csv(path: Path, columns: list[str], rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
            "w", encoding="utf-8", newline="", suffix=".csv",
            dir=path.parent, delete=False) as handle:
        writer = csv.DictWriter(
            handle, fieldnames=columns, extrasaction="raise", restval="",
            lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
        temporary = Path(handle.name)
    temporary.replace(path)


def normalize_json_to_csv(arguments, output_path: Path, label: str) -> Path:
    """Convert one or more ordered JSON pages to one canonical CSV file."""
    paths = _resolve_json_inputs(arguments)
    if not paths:
        raise ValueError(f"{label} 至少需要一个输入 JSON")

    columns: list[str] | None = None
    explicit_columns = False
    rows: list[dict[str, Any]] = []
    for index, path in enumerate(paths, 1):
        page_columns, page_rows, page_explicit = _json_page(_read_json(path))
        if columns is None:
            columns = page_columns
            explicit_columns = page_explicit
        elif page_explicit:
            if explicit_columns and page_columns != columns:
                raise ValueError(
                    f"{label} 第 {index} 页字段与第 1 页不一致: "
                    f"{page_columns} != {columns}"
                )
            if not explicit_columns:
                missing = [column for column in columns if column not in page_columns]
                if missing:
                    raise ValueError(f"{label} 第 {index} 页列定义缺少字段: {missing}")
                columns = page_columns
                explicit_columns = True
        elif page_columns:
            columns.extend(column for column in page_columns if column not in columns)
        rows.extend(page_rows)

    output_path = Path(output_path)
    _write_csv(output_path, columns or [], rows)
    print(f"[JSON输入] {label} -> {output_path} "
          f"({len(paths)} 个JSON / {len(rows)} 行)")
    return output_path


def _manifest_paths(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [str(item) for item in value]
    return [str(value)]


def _combined_data_paths(document: dict[str, Any]) -> list[str]:
    for key in ("data", "data1"):
        paths = _manifest_paths(document.get(key))
        if paths:
            return paths
    return []


def _resolve_manifest_paths(value, manifest_path: Path) -> list[Path]:
    paths = []
    for item in _manifest_paths(value):
        relative = Path(item).expanduser()
        if not relative.is_absolute() and ".." not in relative.parts:
            alongside = manifest_path.parent / relative
            if alongside.exists():
                paths.append(alongside.resolve())
                continue
        paths.append(upload_input_path(item))
    return paths


def _split_combined_data(arguments, base_dir: Path, period: str,
                         company_periods: dict[str, str]) -> bool:
    """Split one multi-company RPT01 result into per-account data.csv files."""
    paths = _resolve_json_inputs(arguments)
    if not paths:
        return False

    columns: list[str] | None = None
    explicit_columns = False
    grouped: dict[str, list[dict[str, Any]]] = {
        code: [] for code in company_periods
    }
    for index, path in enumerate(paths, 1):
        page_columns, page_rows, page_explicit = _json_page(_read_json(path))
        if columns is None:
            columns = page_columns
            explicit_columns = page_explicit
        elif page_explicit:
            if explicit_columns and page_columns != columns:
                raise ValueError(
                    f"RPT01 batch data 第 {index} 页字段与第 1 页不一致: "
                    f"{page_columns} != {columns}"
                )
            if not explicit_columns:
                columns = page_columns
                explicit_columns = True
        elif page_columns:
            columns.extend(
                column for column in page_columns if column not in columns)
        for row in page_rows:
            code = _company_code(row)
            if not code:
                raise ValueError("合并 RPT01 数据缺少公司代码字段")
            if code not in grouped:
                raise ValueError(f"合并 RPT01 数据包含清单外公司: {code}")
            grouped[code].append(row)

    for code, rows in grouped.items():
        row_columns = list(dict.fromkeys(
            key for row in rows for key in row
        ))
        workdir = Path(base_dir) / _workdir_name(code, company_periods[code])
        _write_csv(workdir / "data.csv", row_columns or [], rows)
    print(f"[JSON输入] RPT01 batch data -> {len(grouped)} 个账套 data.csv "
          f"({len(paths)} 个JSON / {sum(len(rows) for rows in grouped.values())} 行)")
    return True


def _manifest_companies(document: dict[str, Any]):
    companies = document.get("companies")
    if not isinstance(companies, (list, dict)):
        raise ValueError("manifest companies 必须是数组或 object")
    entries = companies.items() if isinstance(companies, dict) else enumerate(companies)
    for key, entry in entries:
        if not isinstance(entry, dict):
            entry = {"data": entry}
        code = str(entry.get("company_code") or entry.get("companyInnerCode")
                   or key or "").strip()
        if not code:
            raise ValueError("manifest company 缺少 company_code")
        yield code, str(entry.get("company_name") or ""), entry


def _workdir_name(code: str, period: str) -> str:
    safe_code = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", str(code)).strip()
    return f"{safe_code}_{period}"


def materialize_manifest(manifest_argument, base_dir: Path, period: str) -> Path:
    """Materialize a prepay batch manifest's JSON files as canonical CSV paths."""
    manifest_path = upload_input_path(manifest_argument)
    if not manifest_path.is_file():
        raise FileNotFoundError(f"输入 manifest 不存在: {manifest_path}")
    document = _read_json(manifest_path)
    if not isinstance(document, dict):
        raise ValueError("输入 manifest 根节点必须是 object")

    accounts_paths = _resolve_manifest_paths(document.get("accounts"), manifest_path)
    if not accounts_paths:
        raise ValueError("输入 manifest 缺少 accounts JSON")
    accounts_path = Path(base_dir) / "accounts.csv"
    normalize_json_to_csv(accounts_paths, accounts_path, "accounts")

    company_entries = list(_manifest_companies(document))
    company_periods = {
        code: str(entry.get("period") or period).strip()
        for code, _name, entry in company_entries
    }
    has_combined_data = _split_combined_data(
        _resolve_manifest_paths(
            _combined_data_paths(document), manifest_path),
        Path(base_dir), period, company_periods)
    legacy_data_count = sum(
        1 for _code, _name, entry in company_entries
        if _manifest_paths(entry.get("data"))
    )
    if has_combined_data and legacy_data_count:
        raise ValueError("manifest 顶层 data 与 companies[].data 不能混用")

    company_count = 0
    for code, _name, entry in company_entries:
        company_count += 1
        entry_period = str(entry.get("period") or period).strip()
        paths = _resolve_manifest_paths(entry.get("data"), manifest_path)
        if paths:
            workdir = Path(base_dir) / _workdir_name(code, entry_period)
            normalize_json_to_csv(paths, workdir / "data.csv", f"{code} data")

    if not company_count:
        raise ValueError("输入 manifest 缺少 companies")
    return accounts_path


def _account_field(row: dict[str, Any], candidates: tuple[str, ...]) -> str:
    for column in candidates:
        value = str(row.get(column, "") or "").strip()
        if value:
            return value
    return ""


def _single_company_code(path: Path, rows: list[dict[str, Any]],
                         valid_codes: set[str] | None = None) -> str:
    codes = {_company_code(row) for row in rows}
    codes.discard("")
    if len(codes) > 1:
        raise ValueError(
            f"逐公司模式要求每个 RPT01 JSON 只包含一家公司: {path}: {sorted(codes)}")
    if codes:
        return codes.pop()

    tokens = re.findall(r"\w+", path.stem)
    if valid_codes:
        matched = [token for token in tokens if token in valid_codes]
        if len(matched) == 1:
            return matched[0]
        if len(matched) > 1:
            raise ValueError(f"文件名命中多个公司代码: {path}: {matched}")

    generic_names = {"data", "response", "result", "page"}
    tokens = [token for token in tokens if token.lower() not in generic_names]
    code = tokens[0] if len(tokens) == 1 else ""
    if not code:
        raise ValueError(
            f"空 RPT01 JSON 无法识别公司代码，请命名为 <company_code>.json: {path}")
    return code


def _manifest_reference(path: Path, manifest_dir: Path) -> str:
    try:
        return path.resolve().relative_to(manifest_dir.resolve()).as_posix()
    except ValueError:
        return str(path.resolve())


def build_manifest(accounts_argument, data_arguments, output_argument,
                   period: str, region: str = "") -> Path:
    """Build a per-company manifest from connector JSON files."""
    accounts_path = upload_input_path(accounts_argument)
    if not accounts_path.is_file():
        raise FileNotFoundError(f"输入 accounts 不存在: {accounts_path}")
    _columns, account_rows, _explicit = _json_page(_read_json(accounts_path))

    accounts: dict[str, dict[str, str]] = {}
    for row in account_rows:
        code = _account_field(row, COMPANY_CODE_COLUMNS)
        if not code:
            continue
        if code in accounts:
            raise ValueError(f"accounts 中公司代码重复: {code}")
        accounts[code] = {
            "company_name": _account_field(
                row, ("COMPANY_CODE_CN", "company_code_cn", "COMPANY_NAME",
                      "company_name")),
            "period": _account_field(row, ("PERIOD", "period")),
        }
    if not accounts:
        raise ValueError("accounts JSON 中未解析到公司代码")

    data_paths = _resolve_json_inputs(data_arguments)
    if not data_paths:
        raise ValueError("逐公司 RPT01 JSON 至少需要一个输入文件")
    grouped: dict[str, list[Path]] = defaultdict(list)
    for path in data_paths:
        _columns, rows, _explicit = _json_page(_read_json(path))
        grouped[_single_company_code(path, rows, set(accounts))].append(path)

    missing = sorted(set(accounts) - set(grouped))
    unexpected = sorted(set(grouped) - set(accounts))
    if missing:
        raise ValueError(f"以下公司缺少 RPT01 JSON: {', '.join(missing)}")
    if unexpected:
        raise ValueError(f"RPT01 JSON 包含清单外公司: {', '.join(unexpected)}")

    output_path = Path(str(output_argument)).expanduser()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    companies = []
    for code, account in accounts.items():
        entry = {
            "company_code": code,
            "data": [
                _manifest_reference(path, output_path.parent)
                for path in sorted(grouped[code], key=lambda item: item.name)
            ],
        }
        if account["company_name"]:
            entry["company_name"] = account["company_name"]
        entry["period"] = account["period"] or period
        companies.append(entry)

    document = {
        "accounts": _manifest_reference(accounts_path, output_path.parent),
        "companies": companies,
    }
    if str(region or "").strip():
        document["region"] = str(region).strip()
    output_path.write_text(
        json.dumps(document, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8")
    print(
        f"[Manifest] {len(companies)} 家公司 / {len(data_paths)} 个 RPT01 JSON "
        f"-> {output_path}")
    return output_path
