"""Text input decoding helpers for Runtime-packaged resources."""
from __future__ import annotations

from pathlib import Path


TEXT_ENCODINGS = ("utf-8-sig", "gb18030")


def read_text_compat(path) -> str:
    """Read UTF-8 first, then fall back to GB18030 for legacy packaged text."""
    payload = Path(path).read_bytes()
    errors = []
    for encoding in TEXT_ENCODINGS:
        try:
            return payload.decode(encoding)
        except UnicodeDecodeError as exc:
            errors.append(f"{encoding}: byte {exc.start}: {exc.reason}")
    detail = "; ".join(errors)
    raise ValueError(f"文本编码无法识别: {path}（{detail}）")
