"""Normalize connector JSON inputs into the CSVs consumed by report code."""
from __future__ import annotations

import csv
import json
import re
import tempfile
from pathlib import Path
from typing import Any

from scripts.reporting.sandbox_paths import runtime_output_path, upload_input_path


INPUT_KINDS = ("data1", "data2", "data4", "data5")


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
            candidate = runtime_output_path(path=argument)
            if candidate.is_file():
                path = candidate
        if not path.is_file():
            raise FileNotFoundError(f"输入 JSON 不存在: {path}")
        paths.append(path)
    return paths


def _unwrap_result(document: Any) -> Any:
    if isinstance(document, list):
        return document
    if document is None:
        return None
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
    if result is None:
        return [], [], False
    if isinstance(result, list):
        rows, metadata = result, None
    elif isinstance(result, dict):
        if (not isinstance(result.get("rows"), list)
                and not isinstance(result.get("records"), list)
                and isinstance(result.get("result"), (list, dict))):
            return _json_page(result["result"])
        if "billno" in result and "value" in result:
            bill_nos = result["billno"]
            values = result["value"]
            if isinstance(bill_nos, list) or isinstance(values, list):
                if not isinstance(bill_nos, list) or not isinstance(values, list):
                    raise ValueError("JSON result 的 billNo/value 必须同为数组")
                if len(bill_nos) != len(values):
                    raise ValueError("JSON result 的 billNo/value 数量不一致")
                rows = [
                    {"billno": bill_no, "value": value}
                    for bill_no, value in zip(bill_nos, values)
                ]
            else:
                rows = [{"billno": bill_nos, "value": values}]
            return ["billno", "value"], rows, False
        if result and all(
            not isinstance(value, (dict, list))
            and str(value) in {"0", "1"}
            for value in result.values()
        ):
            rows = [
                {"billno": bill_no, "value": value}
                for bill_no, value in result.items()
            ]
            return ["billno", "value"], rows, False
        metadata = result.get("meta") or result.get("metadata") or result.get("columns")
        rows = result.get("rows")
        if rows is None:
            rows = result.get("records")
        if rows is None:
            rows = result.get("list")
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
            raise ValueError(f"JSON 行必须是 object 或 array，实际为 {type(row).__name__}")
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

    if columns is None:
        columns = []
    output_path = Path(output_path)
    _write_csv(output_path, columns, rows)
    print(f"[JSON输入] {label} -> {output_path}（{len(paths)} 个JSON / {len(rows)} 行）")
    return output_path


def normalize_input_argument(argument, json_arguments, output_path: Path,
                             label: str) -> Path:
    """Resolve the legacy --data1 argument or its newer JSON page arguments."""
    if json_arguments:
        return normalize_json_to_csv(json_arguments, output_path, label)
    if argument:
        path = upload_input_path(argument)
        if not path.is_file():
            raise FileNotFoundError(f"本地输入文件不存在: {path}")
        if path.suffix.lower() == ".json":
            return normalize_json_to_csv([argument], output_path, label)
        return path
    return output_path


def _manifest_paths(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [str(item) for item in value]
    return [str(value)]


def _manifest_companies(document: dict[str, Any]) -> list[tuple[str, str, dict[str, Any]]]:
    companies = document.get("companies")
    if not isinstance(companies, (list, dict)):
        raise ValueError("manifest companies 必须是数组或 object")
    result = []
    entries = companies.items() if isinstance(companies, dict) else enumerate(companies)
    for key, entry in entries:
        if not isinstance(entry, dict):
            entry = {"data1": entry}
        code = str(entry.get("company_code") or entry.get("companyInnerCode") or key or "").strip()
        if not code:
            raise ValueError("manifest company 缺少 company_code")
        name = str(entry.get("company_name") or entry.get("companyInnerName") or "").strip()
        result.append((code, name, entry))
    return result


def _workdir_name(code: str, period_start: str, period_end: str) -> str:
    safe_code = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", str(code)).strip()
    return f"{safe_code}_{period_start}_{period_end}"


def materialize_manifest(manifest_argument, base_dir: Path, period_start: str,
                         period_end: str) -> tuple[Path, list[str]]:
    """Materialize a batch manifest's JSON files into canonical CSV paths."""
    manifest_path = upload_input_path(manifest_argument)
    if not manifest_path.is_file():
        raise FileNotFoundError(f"输入 manifest 不存在: {manifest_path}")
    document = _read_json(manifest_path)
    if not isinstance(document, dict):
        raise ValueError("输入 manifest 根节点必须是 object")

    materialized: list[str] = []
    accounts_paths = _manifest_paths(document.get("accounts"))
    accounts_path = base_dir / "accounts.csv"
    if accounts_paths:
        normalize_json_to_csv(accounts_paths, accounts_path, "accounts")
        materialized.append(str(accounts_path))

    for code, _name, entry in _manifest_companies(document):
        workdir = base_dir / _workdir_name(code, period_start, period_end)
        for kind in INPUT_KINDS:
            paths = _manifest_paths(entry.get(kind))
            if not paths:
                continue
            output = workdir / f"{kind}.csv"
            normalize_json_to_csv(paths, output, f"{code} {kind}")
            materialized.append(str(output))

    if not accounts_paths:
        raise ValueError("输入 manifest 缺少 accounts JSON")
    if len(materialized) < 2:
        raise ValueError("输入 manifest 缺少公司 data1/data2/data4/data5 JSON")
    return accounts_path, materialized
