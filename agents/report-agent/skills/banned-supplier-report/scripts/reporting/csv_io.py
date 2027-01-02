"""CSV input decoding helpers for platform and historical files."""
from __future__ import annotations

from contextlib import contextmanager
import io
from pathlib import Path
from typing import Iterator


CSV_ENCODINGS = ("utf-8-sig", "gb18030")


@contextmanager
def open_csv_text(path) -> Iterator[io.StringIO]:
    """Open UTF-8 input first, then fall back to GB18030 for legacy CSV."""
    payload = Path(path).read_bytes()
    text = None
    for encoding in CSV_ENCODINGS:
        try:
            text = payload.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        raise ValueError(f"CSV 编码无法识别: {path}；已尝试 UTF-8 和 GB18030")
    yield io.StringIO(text, newline="")


def read_csv_compat(path, **kwargs):
    """Read a pandas CSV using UTF-8/GB18030-compatible decoding."""
    import pandas as pd

    with open_csv_text(path) as handle:
        return pd.read_csv(handle, **kwargs)
