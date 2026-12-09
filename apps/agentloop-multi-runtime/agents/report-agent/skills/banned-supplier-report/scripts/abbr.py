"""Resolve company abbreviations in natural-language banned-supplier queries."""

from __future__ import annotations

import argparse
import json
import re
import zipfile
from dataclasses import dataclass
from pathlib import Path
from xml.etree import ElementTree


SKILL_DIR = Path(__file__).resolve().parent.parent
DEFAULT_MAPPING_PATH = SKILL_DIR / "assets" / "abbr.xlsx"
NS = {"main": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


@dataclass(frozen=True)
class CompanyMatch:
    code: str
    name: str
    keyword: str
    source: str


def _column_index(cell_ref: str) -> int:
    letters = re.match(r"[A-Z]+", cell_ref).group(0)
    result = 0
    for letter in letters:
        result = result * 26 + ord(letter) - ord("A") + 1
    return result - 1


def _cell_value(cell: ElementTree.Element, shared_strings: list[str]) -> str:
    cell_type = cell.get("t")
    if cell_type == "s":
        value = cell.find("main:v", NS)
        if value is None or value.text is None:
            return ""
        return shared_strings[int(value.text)]
    if cell_type == "inlineStr":
        inline = cell.find("main:is/main:t", NS)
        return (inline.text if inline is not None and inline.text else "") or ""
    value = cell.find("main:v", NS)
    return value.text if value is not None and value.text else ""


def _shared_strings(archive: zipfile.ZipFile) -> list[str]:
    if "xl/sharedStrings.xml" not in archive.namelist():
        return []
    root = ElementTree.fromstring(archive.read("xl/sharedStrings.xml"))
    return [
        "".join(item.itertext()).strip()
        for item in root.findall("main:si", NS)
    ]


def _normalize(value: str) -> str:
    return " ".join(value.casefold().split())


def load_companies(path: Path | str = DEFAULT_MAPPING_PATH) -> list[dict[str, str]]:
    """Read the mapping workbook using only the Python standard library."""
    path = Path(path)
    with zipfile.ZipFile(path) as archive:
        strings = _shared_strings(archive)
        root = ElementTree.fromstring(archive.read("xl/worksheets/sheet1.xml"))

    header: list[str] = []
    rows: list[dict[str, str]] = []
    for row in root.findall(".//main:sheetData/main:row", NS):
        values: list[str] = []
        for cell in row.findall("main:c", NS):
            index = _column_index(cell.get("r", "A1"))
            while len(values) <= index:
                values.append("")
            values[index] = _cell_value(cell, strings).strip()
        if not header:
            header = values
            continue
        rows.append({
            key: values[index] if index < len(values) else ""
            for index, key in enumerate(header)
        })

    required = {
        "COMPANY_INNER_CODE",
        "COMPANY_INNER_CODE_CN",
        "COMPANY_INNER_CODE_CNSHORT",
    }
    missing = sorted(required - set(header))
    if missing:
        raise ValueError(f"mapping workbook missing columns: {', '.join(missing)}")
    return rows


def match_company(
    query: str, path: Path | str = DEFAULT_MAPPING_PATH
) -> tuple[CompanyMatch | None, list[CompanyMatch]]:
    """Return the unique mapping match and any equal-best alternatives."""
    normalized_query = _normalize(query)
    matches: list[tuple[int, CompanyMatch]] = []
    for row in load_companies(path):
        code = str(row.get("COMPANY_INNER_CODE", "")).strip()
        name = str(row.get("COMPANY_INNER_CODE_CN", "")).strip()
        if not code or not name:
            continue
        for alias, source in (
            (_normalize(name), "COMPANY_INNER_CODE_CN"),
            (
                _normalize(str(row.get("COMPANY_INNER_CODE_CNSHORT", ""))),
                "COMPANY_INNER_CODE_CNSHORT",
            ),
        ):
            if len(alias) < 2 or alias not in normalized_query:
                continue
            match = CompanyMatch(
                code=code, name=name, keyword=alias, source=source)
            matches.append((len(alias), match))

    if not matches:
        return None, []
    best_length = max(item[0] for item in matches)
    unique_companies: dict[tuple[str, str], CompanyMatch] = {}
    for score, item in matches:
        if score != best_length:
            continue
        key = (item.code, item.name)
        current = unique_companies.get(key)
        if current is None or item.source == "COMPANY_INNER_CODE_CNSHORT":
            unique_companies[key] = item
    best = sorted(unique_companies.values(), key=lambda item: (item.name, item.code))
    return (best[0] if len(best) == 1 else None), ([] if len(best) == 1 else best)


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Map a company abbreviation in a query to its company code"
    )
    parser.add_argument(
        "query",
        nargs="?",
        help="natural-language query containing a company name; may be given with --query",
    )
    parser.add_argument(
        "--query", dest="query_alias",
        help="natural-language query containing a company name")
    parser.add_argument("--mapping", help="alternative mapping workbook path")
    parser.add_argument("--json", action="store_true", help="print JSON instead of text")
    args = parser.parse_args()
    if args.query and args.query_alias:
        parser.error("--query can only be provided once")
    args.query = args.query or args.query_alias
    if not args.query:
        parser.error("a query is required")
    return args


def main() -> None:
    args = _parse_args()
    match, candidates = match_company(args.query, args.mapping or DEFAULT_MAPPING_PATH)
    if args.json:
        print(json.dumps({
            "match": match.__dict__ if match else None,
            "candidates": [item.__dict__ for item in candidates],
        }, ensure_ascii=False))
        return
    if match:
        print(f"{match.code}\t{match.name}\t{match.keyword}\t{match.source}")
    elif candidates:
        for item in candidates:
            print(f"{item.code}\t{item.name}\t{item.keyword}\t{item.source}")


if __name__ == "__main__":
    main()
