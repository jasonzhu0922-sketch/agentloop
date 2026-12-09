"""运行输出与输入路径解析。"""
from __future__ import annotations

import os
from pathlib import Path
import tempfile


_DEFAULT_PRODUCTS_DIR = Path(tempfile.gettempdir()) / "report-products"
_DEFAULT_UPLOAD_DIR = Path(tempfile.gettempdir()) / "report-upload-input"


def _runtime_output_value() -> str:
    """兼容 Runtime 注入的 RUNTIME_OUTPUT_PATH 与 OUTPUT_DIR。"""
    for value in (
        os.getenv("RUNTIME_OUTPUT_PATH"),
        os.getenv("OUTPUT_DIR"),
    ):
        if value and value.strip():
            return value.strip()
    return ""


def _root(environment_name: str, fallback: Path) -> Path:
    """读取 Runtime 注入路径，本地未注入时使用默认根。"""
    if environment_name == "RUNTIME_OUTPUT_PATH":
        value = _runtime_output_value()
    elif environment_name == "UPLOAD_INPUT_PATH":
        value = os.getenv(environment_name)
    else:
        value = os.getenv(environment_name)
    if not value:
        return fallback.resolve()
    root = Path(value).expanduser()
    if not root.is_absolute():
        raise RuntimeError(f"{environment_name} 必须是绝对路径")
    return root.resolve()


def _relative(value) -> Path:
    path = Path(str(value)).expanduser()
    if path.is_absolute():
        raise ValueError("参数必须是相对短名，不能传入绝对路径")
    if ".." in path.parts:
        raise ValueError("路径不能包含 ..")
    return path


def runtime_output_path(*parts, path=None) -> Path:
    """返回运行输出路径；本地未注入 Runtime 根时回退 products。"""
    root = _root("RUNTIME_OUTPUT_PATH", _DEFAULT_PRODUCTS_DIR)
    if path is not None:
        explicit = Path(str(path)).expanduser()
        if explicit.is_absolute():
            return explicit.resolve()
        if ".." in explicit.parts:
            raise ValueError("输出路径不能包含 ..")
        return (root / explicit).resolve()
    return root.joinpath(*(str(part) for part in parts)).resolve()


def runtime_work_path() -> Path:
    """返回脚本内部中转目录；Runtime 优先使用 TEMP_DIR。"""
    if os.getenv("TEMP_DIR"):
        return _root("TEMP_DIR", _DEFAULT_PRODUCTS_DIR)
    return runtime_output_path()


def skill_package_path(*parts) -> Path:
    """按 Runtime 契约解析 Skill 内置资源；本地回退到当前 Skill 包。"""
    value = os.getenv("SKILL_PACKAGE_DIR")
    if value:
        root = Path(value).expanduser()
        if not root.is_absolute():
            raise RuntimeError("SKILL_PACKAGE_DIR 必须是绝对路径")
        root = root.resolve()
    else:
        root = Path(__file__).resolve().parents[2]
    return root.joinpath(*(str(part) for part in parts)).resolve()


def upload_input_path(path) -> Path:
    """解析输入路径；相对短名优先上传根，再查输出根。"""
    supplied = Path(str(path)).expanduser()
    if supplied.is_absolute():
        return supplied.resolve()
    supplied = _relative(supplied)
    upload_root = _root("UPLOAD_INPUT_PATH", _DEFAULT_UPLOAD_DIR)
    runtime_root = _root("RUNTIME_OUTPUT_PATH", _DEFAULT_PRODUCTS_DIR)
    for candidate_root in (upload_root, runtime_root):
        candidate = candidate_root / supplied
        if candidate.exists():
            return candidate.resolve()
    raise FileNotFoundError(f"找不到上传输入文件：{supplied}")
