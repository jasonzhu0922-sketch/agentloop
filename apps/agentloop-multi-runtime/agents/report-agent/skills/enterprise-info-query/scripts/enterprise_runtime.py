from __future__ import annotations

import os
from pathlib import Path

WRITE_ROOT_ENV_VARS = ("OUTPUT_DIR", "TEMP_DIR")
WRITE_ZONE_ENV_VARS = {"runtime_output": "OUTPUT_DIR", "sandbox_temp": "TEMP_DIR"}


def get_current_datetime() -> str:
    try:
        from connectors import call_connector

        current_datetime = call_connector(
            connector_id="time_service",
            operation="get_current_datetime",
            arguments={},
        )
        if isinstance(current_datetime, str) and current_datetime.strip():
            return current_datetime
    except Exception:
        pass
    return "运行时生成"


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def _env_roots(names: tuple[str, ...]) -> list[Path]:
    roots: list[Path] = []
    for name in names:
        value = os.environ.get(name)
        if value:
            roots.append(Path(value).expanduser().resolve())
    return roots


def resolve_output_path(path: str) -> Path:
    raw_parts = [part for part in Path(path).parts if part not in ("", ".")]
    if raw_parts and raw_parts[0] in WRITE_ZONE_ENV_VARS:
        env_name = WRITE_ZONE_ENV_VARS[raw_parts[0]]
        env_value = os.environ.get(env_name)
        if not env_value:
            raise RuntimeError(f"{env_name} is not set")
        root = Path(env_value).expanduser().resolve()
        candidate = (root / Path(*raw_parts[1:])).resolve()
        if not _is_within(candidate, root):
            raise RuntimeError(f"path is outside {env_name}: {candidate}")
        candidate.parent.mkdir(parents=True, exist_ok=True)
        return candidate

    roots = _env_roots(WRITE_ROOT_ENV_VARS)
    if not roots:
        raise RuntimeError("no explicit sandbox write root environment variable is set")

    candidate = Path(path).expanduser()
    if not candidate.is_absolute():
        candidate = roots[0] / candidate
    candidate = candidate.resolve()
    if not any(_is_within(candidate, root) for root in roots):
        allowed = ", ".join(str(root) for root in roots)
        raise RuntimeError(f"path is outside allowed sandbox roots: {candidate}; allowed: {allowed}")
    candidate.parent.mkdir(parents=True, exist_ok=True)
    return candidate
