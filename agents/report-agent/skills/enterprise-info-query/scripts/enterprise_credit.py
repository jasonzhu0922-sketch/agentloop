from __future__ import annotations

from functools import lru_cache
import json
import os
from pathlib import Path
from typing import Any, Callable

SCRIPT_DIR = Path(__file__).resolve().parent
SKILL_PACKAGE_DIR = Path(os.environ.get("SKILL_PACKAGE_DIR") or SCRIPT_DIR.parent).resolve()
CREDIT_RATING_ENUM_FILE = "credit_rating_enum_map.json"
CREDIT_SCORE_LEVEL_FILE = "credit_score_level_map.json"
CREDIT_RATING_ENUM_FIELDS = ("rating", "ratetype", "ratefwd", "itype")
NO_RESULT_MARKERS = ("查无结果", "无结果", "暂无数据", "未找到")

CREDIT_RATING_ENUM_PATH_CANDIDATES = (
    SCRIPT_DIR / CREDIT_RATING_ENUM_FILE,
    SKILL_PACKAGE_DIR / "scripts" / CREDIT_RATING_ENUM_FILE,
    SKILL_PACKAGE_DIR / "references" / CREDIT_RATING_ENUM_FILE,
)
CREDIT_SCORE_LEVEL_PATH_CANDIDATES = (
    SCRIPT_DIR / CREDIT_SCORE_LEVEL_FILE,
    SKILL_PACKAGE_DIR / "scripts" / CREDIT_SCORE_LEVEL_FILE,
    SKILL_PACKAGE_DIR / "references" / CREDIT_SCORE_LEVEL_FILE,
)


@lru_cache(maxsize=1)
def _credit_rating_enum_map() -> dict[str, dict[str, str]]:
    for path in CREDIT_RATING_ENUM_PATH_CANDIDATES:
        if path.exists() and path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            return {
                field: {str(code): str(label) for code, label in data.get(field, {}).items()}
                for field in CREDIT_RATING_ENUM_FIELDS
            }
    return {field: {} for field in CREDIT_RATING_ENUM_FIELDS}


@lru_cache(maxsize=1)
def _credit_score_level_map() -> dict[str, dict[str, str]]:
    for path in CREDIT_SCORE_LEVEL_PATH_CANDIDATES:
        if path.exists() and path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            return {
                str(level).strip().upper(): {str(key): str(value) for key, value in item.items()}
                for level, item in data.items()
                if isinstance(item, dict)
            }
    return {}


def _score_level_metadata(score_level: Any) -> dict[str, str]:
    level = str(score_level or "").strip().upper()
    return _credit_score_level_map().get(level, {}) if level else {}


def _add_credit_score_level_fields(value: Any) -> Any:
    if isinstance(value, list):
        return [_add_credit_score_level_fields(item) for item in value]
    if isinstance(value, dict):
        mapped = {key: _add_credit_score_level_fields(item) for key, item in value.items()}
        metadata = _score_level_metadata(mapped.get("score_level"))
        if metadata:
            mapped.setdefault("score_level_upper", metadata.get("score_upper"))
            mapped.setdefault("score_level_lower", metadata.get("score_lower"))
            mapped.setdefault("score_level_description", metadata.get("description"))
        return mapped
    return value


def _normalize_enum_code(value: Any) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value or "").strip()


def _credit_rating_enum_label(field: str, value: Any) -> Any:
    if value in (None, ""):
        return value
    mapping = _credit_rating_enum_map().get(field, {})
    code = _normalize_enum_code(value)
    return mapping.get(code) or mapping.get(code.zfill(3)) or value


def _map_credit_rating_enums(value: Any) -> Any:
    if isinstance(value, list):
        return [_map_credit_rating_enums(item) for item in value]
    if isinstance(value, dict):
        mapped = {key: _map_credit_rating_enums(item) for key, item in value.items()}
        for field in CREDIT_RATING_ENUM_FIELDS:
            if field in mapped:
                mapped[field] = _credit_rating_enum_label(field, mapped[field])
        return mapped
    return value


def query_credit(
    name: str,
    call_source: Callable[[str, dict[str, Any]], dict[str, Any]],
    unwrap_response: Callable[[Any], Any],
) -> dict[str, Any]:
    credit_errors: list[dict[str, Any]] = []

    def optional_call(operation: str) -> Any:
        try:
            return unwrap_response(call_source(operation, {"busiName": name, "offset": 0}))
        except Exception as exc:
            # A non-retryable upstream no-result is a report caveat. Transport,
            # authentication, protocol, and other failures remain hard errors.
            detail = exc.to_dict() if hasattr(exc, "to_dict") else {"message": str(exc)}
            message = " ".join(str(detail.get(key) or "") for key in ("message", "upstreamMessage"))
            if detail.get("category") != "upstream_execution" or not any(marker in message for marker in NO_RESULT_MARKERS):
                raise
            credit_errors.append({"operation": operation, **detail})
            return None

    credit_score_data = _add_credit_score_level_fields(optional_call("creditScore"))
    credit_rating_data = _map_credit_rating_enums(optional_call("entCreditRating"))
    caveats = [f"{item['operation']} 返回查无结果，报告中按未披露处理。" for item in credit_errors]
    return {
        "query_name": name,
        "source_operations": ["creditScore", "entCreditRating"],
        "credit_score": credit_score_data,
        "credit_rating": credit_rating_data,
        **({"credit_caveats": caveats, "credit_errors": credit_errors} if credit_errors else {}),
    }

