"""Resolve company abbreviations in natural-language prepay queries."""

from __future__ import annotations

import argparse
import json
import re
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable
from xml.etree import ElementTree


SKILL_DIR = Path(__file__).resolve().parent.parent
DEFAULT_MAPPING_PATH = SKILL_DIR / "assets" / "name_abbr.xlsx"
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

    required = {"NAME", "NAME_SHORT", "CODE"}
    missing = sorted(required - set(header))
    if missing:
        raise ValueError(f"mapping workbook missing columns: {', '.join(missing)}")
    return rows


def _aliases(row: dict[str, str]) -> Iterable[tuple[str, str]]:
    yield _normalize(row.get("NAME", "")), "NAME"
    yield _normalize(row.get("NAME_SHORT", "")), "NAME_SHORT"
    for alias in re.split(r"[，,;；、\s]+", row.get("OTHER_ABBR", "")):
        yield _normalize(alias), "OTHER_ABBR"


def match_company(
    query: str, path: Path | str = DEFAULT_MAPPING_PATH
) -> tuple[CompanyMatch | None, list[CompanyMatch]]:
    """Return the unique mapping match and any equal-best alternatives."""
    normalized_query = _normalize(query)
    matches: list[tuple[int, CompanyMatch]] = []
    for row in load_companies(path):
        code = str(row.get("CODE", "")).strip()
        name = row.get("NAME", "").strip()
        if not code or not name:
            continue
        for alias, source in _aliases(row):
            if len(alias) < 2 or alias not in normalized_query:
                continue
            match = CompanyMatch(code=code, name=name, keyword=alias, source=source)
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
        if current is None or item.source == "OTHER_ABBR":
            unique_companies[key] = item
    best = sorted(
        unique_companies.values(),
        key=lambda item: (item.name, item.code),
    )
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
        "--query",
        dest="query_option",
        help="natural-language query containing a company name",
    )
    parser.add_argument("--mapping", default=str(DEFAULT_MAPPING_PATH))
    parser.add_argument("--json", action="store_true", help="output JSON")
    return parser.parse_args()


def main() -> int:
    args = _parse_args()
    if bool(args.query) == bool(args.query_option):
        raise SystemExit("provide exactly one query using POSITIONAL or --query")
    match, candidates = match_company(args.query or args.query_option, args.mapping)
    if match is not None:
        result = {
            "status": "matched",
            "company_code": match.code,
            "company_name": match.name,
            "keyword": match.keyword,
            "source": match.source,
        }
    else:
        result = {
            "status": "ambiguous" if candidates else "not_found",
            "company_code": "",
            "company_name": "",
            "keyword": "",
            "source": "",
            "candidates": [
                {
                    "company_code": item.code,
                    "company_name": item.name,
                    "keyword": item.keyword,
                    "source": item.source,
                }
                for item in candidates
            ],
        }
    print(json.dumps(result, ensure_ascii=False, indent=2) if args.json else json.dumps(result, ensure_ascii=False))
    return 0 if match is not None else 2


if __name__ == "__main__":
    raise SystemExit(main())
