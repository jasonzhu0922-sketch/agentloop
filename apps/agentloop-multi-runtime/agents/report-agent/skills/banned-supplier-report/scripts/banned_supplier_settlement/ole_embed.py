"""把附件 DOCX 以 OLE Package 对象（图标）嵌入主 DOCX 的指定段落。

用途：替代外部文件超链接，使主 DOCX 自包含——双击图标即可打开嵌入的附件。

构造方式参考项目根 embed_docx.py（Ole10Native + ms-cfb 生成 OLE Package），
本模块在它基础上做了三点增强：
1. 支持一次嵌入多个对象（oleObject1.bin / oleObject2.bin，rId、ShapeID、ObjectID 各自唯一）；
2. 按段落文本定位插入位置，图标追加到该段落行尾（保留原文，不是替换）；
3. 通过 python-docx 的 OPC 模型写入 bin part / 关系 / 内容类型，
   避免对整个 document.xml 做 ElementTree 往返（那样会丢失 mc:Ignorable、
   xmlns:o/xmlns:v 等未实际使用的命名空间声明，可能导致 Word 报文件损坏）。
"""
from __future__ import annotations

import struct
import sys
import threading
import shutil
import tempfile

from scripts.reporting.sandbox_paths import runtime_work_path, skill_package_path
from importlib import invalidate_caches
from pathlib import Path
from types import SimpleNamespace
from typing import Callable

from docx import Document
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.opc.packuri import PackURI
from docx.opc.part import Part
from docx.oxml.ns import qn
from lxml import etree

NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_O = "urn:schemas-microsoft-com:office:office"
NS_V = "urn:schemas-microsoft-com:vml"

OLE_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.oleObject"
IMAGE_CONTENT_TYPE = "image/png"
DEFAULT_ICON_SIZE_PT = 36.0
_MS_CFB_LOCK = threading.Lock()
_MS_CFB_MODULE_ROOTS = ("ms_cfb", "ms_dtyp", "rbtree")

class OleGenerationError(RuntimeError):
    """OLE Compound File 生成失败；调用方可按交付降级处理。"""


def _png_size(data: bytes) -> tuple[int, int] | None:
    """解析 PNG IHDR 得到宽高（像素）；不是合法 PNG 返回 None。"""
    import struct
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        return None
    w, h = struct.unpack(">II", data[16:24])
    return (w, h) if w and h else None


def _fit_pt(w: int, h: int, max_pt: float = DEFAULT_ICON_SIZE_PT) -> tuple[float, float]:
    """按原图比例缩放，最长边不超过 max_pt；小图不放大（避免模糊）。"""
    scale = min(max_pt / w, max_pt / h, 1.0)
    return round(w * scale, 1), round(h * scale, 1)

# 让 lxml 序列化时使用 w:/r:/o:/v: 前缀（python-docx 模板已声明这些命名空间）。
etree.register_namespace("w", NS_W)
etree.register_namespace("r", NS_R)
etree.register_namespace("o", NS_O)
etree.register_namespace("v", NS_V)

# 中文 Windows 的 OLE Package 字符串使用本地 ANSI 代码页（GBK）；
# 依次尝试 cp936 -> cp1252 -> utf-8，保证中文标题能正确显示在图标下方。
_LABEL_CODECS = ("cp936", "cp1252", "utf-8")


# ============================================================
# Ole10Native
# ============================================================

def _cstring(value: str) -> bytes:
    for codec in _LABEL_CODECS:
        try:
            return value.encode(codec) + b"\x00"
        except (UnicodeEncodeError, LookupError):
            continue
    return value.encode("utf-8", errors="replace") + b"\x00"


def build_ole10native(data: bytes, filename: str, label: str | None = None) -> bytes:
    """构造 OLE Package 的 \\x01Ole10Native stream。"""
    if label is None:
        label = Path(filename).name
    filename = Path(filename).name

    label_b = _cstring(label)
    filename_b = _cstring(filename)
    command_b = _cstring(filename)

    body = (
        struct.pack("<H", 0x0002)
        + label_b
        + filename_b
        + struct.pack("<HH", 0, 3)
        + struct.pack("<I", len(command_b))
        + command_b
        + struct.pack("<I", len(data))
        + data
        + struct.pack("<H", 0)
    )
    return struct.pack("<I", len(body)) + body


def _import_main_create() -> Callable[..., None]:
    from ms_cfb.__main__ import main_create

    return main_create


def _forget_ms_cfb_modules() -> None:
    for name in list(sys.modules):
        if any(
            name == root or name.startswith(f"{root}.")
            for root in _MS_CFB_MODULE_ROOTS
        ):
            sys.modules.pop(name, None)


def _ms_cfb_source_dir() -> Path | None:
    """Skill 内置的 patched ms-cfb 源码根（含 ms_cfb / ms_dtyp / rbtree 包）。"""
    source_dir = skill_package_path("assets", "ms-cfb-src")
    if (source_dir / "ms_cfb" / "__main__.py").is_file():
        return source_dir
    return None


def _load_main_create() -> Callable[..., None]:
    """Load ms-cfb, preferring the Skill bundled patched source tree.

    加载顺序：内置 patched 源码（自包含 ms_cfb / ms_dtyp / rbtree）→
    managed runtime 中已安装的 ms-cfb。内置源码用 io.BytesIO 完成内部中转，
    不再依赖 CWD 相对路径临时文件，因此无需 chdir 变通，也不随包交付 wheel。
    """
    source_dir = _ms_cfb_source_dir()

    if source_dir is not None:
        _forget_ms_cfb_modules()
        invalidate_caches()
        sys.path.insert(0, str(source_dir))
        try:
            invalidate_caches()
            return _import_main_create()
        except ModuleNotFoundError as exc:
            if str(exc.name or "").split(".", 1)[0] not in _MS_CFB_MODULE_ROOTS:
                raise
            _forget_ms_cfb_modules()
        finally:
            sys.path.remove(str(source_dir))

    _forget_ms_cfb_modules()
    invalidate_caches()
    try:
        return _import_main_create()
    except ModuleNotFoundError as exc:
        missing_root = str(exc.name or "").split(".", 1)[0]
        if missing_root not in _MS_CFB_MODULE_ROOTS:
            raise
        raise RuntimeError(
            "内置 ms-cfb 源码与 managed runtime 均无法提供 ms-cfb"
            f"（缺失 {exc.name}）；请检查 assets/ms-cfb-src 是否完整，"
            "或由平台在 managed runtime 预装 ms-cfb"
        ) from exc


def create_ole_package(child_docx: str | Path, output_bin: str | Path,
                       label: str | None = None,
                       package_filename: str | None = None) -> None:
    """把 child_docx 封装成 word/embeddings/oleObjectN.bin 所需的 OLE Compound File。"""
    child_docx = Path(child_docx)
    output_bin = Path(output_bin).resolve()
    data = child_docx.read_bytes()
    ole_native = build_ole10native(
        data=data,
        filename=package_filename or child_docx.name,
        label=label or child_docx.name,
    )

    work_root = runtime_work_path()
    work_root.mkdir(parents=True, exist_ok=True)
    work_dir = Path(tempfile.mkdtemp(prefix="ole-", dir=work_root))
    with _MS_CFB_LOCK:
        try:
            native_file = work_dir / "\x01Ole10Native"
            native_file.write_bytes(ole_native)
            ole_marker = work_dir / "\x01Ole"
            ole_marker.write_bytes(bytes.fromhex("0100000200000000000000000000000000000000"))
            main_create = _load_main_create()
            main_create(SimpleNamespace(
                directory=str(work_dir),
                version=3,
                file=str(output_bin),
                extra=None,
            ))
        except Exception as exc:
            raise OleGenerationError(
                f"生成 OLE 附件失败（{type(exc).__name__}: {exc}）；"
                "Skill 内置 ms-cfb 源码与 managed runtime 均无法提供可用的 "
                "ms-cfb，请按 OLE 降级交付"
            ) from exc
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)


# ============================================================
# w:object XML
# ============================================================

def build_ole_object(relationship_id: str, shape_id: str, object_id: str,
                    image_rid: str | None = None,
                    width_pt: float = DEFAULT_ICON_SIZE_PT,
                    height_pt: float = DEFAULT_ICON_SIZE_PT) -> etree._Element:
    """构造 <w:object><v:shape><v:imagedata?/></v:shape><o:OLEObject/></w:object>。

    image_rid 提供时挂 v:imagedata（使用用户提供的 PNG 预览图）；
    否则由 Word 按 OLEObject 显示内置 Package 图标。
    """
    w_object = etree.Element(f"{{{NS_W}}}object", {
        f"{{{NS_W}}}dxaOrig": str(int(width_pt * 20)),
        f"{{{NS_W}}}dyaOrig": str(int(height_pt * 20)),
    })
    shape = etree.SubElement(w_object, f"{{{NS_V}}}shape", {
        "id": shape_id,
        "style": f"width:{width_pt}pt;height:{height_pt}pt;mso-wrap-style:square",
        "type": "#_x0000_t75",
    })
    if image_rid:
        etree.SubElement(shape, f"{{{NS_V}}}imagedata", {
            f"{{{NS_R}}}id": image_rid,
            f"{{{NS_O}}}title": "",
        })
    etree.SubElement(w_object, f"{{{NS_O}}}OLEObject", {
        "Type": "Embed",
        "ProgID": "Package",
        "ShapeID": shape_id,
        "DrawAspect": "Icon",
        "ObjectID": object_id,
        f"{{{NS_R}}}id": relationship_id,
    })
    return w_object


def append_ole_to_paragraph(paragraph, w_object: etree._Element) -> None:
    """在段落末尾追加 OLE 图标 run，保留原有文字（图标显示在文字右侧）。"""
    p = paragraph._p
    run = etree.SubElement(p, f"{{{NS_W}}}r")
    run.append(w_object)


# ============================================================
# 主入口
# ============================================================

def embed_docx_objects(main_docx: str | Path, output_docx: str | Path,
                       objects: list[dict], icon_png: str | Path | None = None) -> str:
    """把多个子 DOCX 作为 OLE Package 对象嵌入主 DOCX。

    objects: 每个元素为 dict：
        - docx:       要嵌入的子 DOCX 路径
        - target_text: 主文档中定位用的段落文本（该段落 run 会被替换为 OLE 图标）
        - label:       图标下方显示的文字（缺省用 filename）
        - filename:    OLE Package 打开时使用的文件名（缺省用子 DOCX 文件名）
    icon_png: 可选，作为 OLE 图标预览图嵌入（v:imagedata）；缺省/非法时
              回退到 Word 内置 Package 图标。

    返回 output_docx 路径。
    """
    main_docx = Path(main_docx)
    output_docx = Path(output_docx)
    if not main_docx.exists():
        raise FileNotFoundError(main_docx)
    if not objects:
        raise ValueError("objects 不能为空")

    doc = Document(main_docx)
    paragraphs = doc.paragraphs

    # 共享图标预览图（一个 PNG 给所有嵌入对象用）
    image_rid: str | None = None
    icon_w_pt = icon_h_pt = DEFAULT_ICON_SIZE_PT
    if icon_png:
        icon_png = Path(icon_png)
        if icon_png.exists():
            png_data = icon_png.read_bytes()
            size = _png_size(png_data)
            if size:
                img_part = Part(
                    PackURI("/word/media/ole_icon.png"),
                    IMAGE_CONTENT_TYPE,
                    png_data,
                    doc.part.package,
                )
                image_rid = doc.part.relate_to(img_part, RT.IMAGE)
                icon_w_pt, icon_h_pt = _fit_pt(*size)
                print(f"[ole_embed] 使用图标 {icon_png.name} "
                      f"{size[0]}x{size[1]}px -> {icon_w_pt}x{icon_h_pt}pt")
            else:
                print(f"[ole_embed] 图标不是有效 PNG，忽略并回退内置图标: {icon_png}")
        else:
            print(f"[ole_embed] 图标文件不存在，回退内置图标: {icon_png}")

    def find_targets(target_text: str):
        # 容错：模板里标题可能带前缀（如“附件：1.…”）或前后空格，用包含匹配。
        return [para for para in paragraphs
                if target_text in para.text.strip()]

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        for index, obj in enumerate(objects, start=1):
            child = Path(obj["docx"])
            if not child.exists():
                raise FileNotFoundError(child)
            target_text = str(obj["target_text"]).strip()
            # 图标 caption 默认用嵌入文件名；文字本身仍保留在段落里。
            package_filename = obj.get("filename") or child.name
            label = obj.get("label") or package_filename

            candidates = find_targets(target_text)
            if not candidates:
                available = [para.text.strip() for para in paragraphs if para.text.strip()]
                raise ValueError(
                    f"未找到目标段落 {target_text!r}；现有段落：{available}")

            # 1) 生成 OLE Package bin
            ole_bin = tmp / f"oleObject{index}.bin"
            create_ole_package(
                child, ole_bin, label=label, package_filename=package_filename)

            # 2) 写入 bin part 并建立 oleObject 关系
            part = Part(
                PackURI(f"/word/embeddings/oleObject{index}.bin"),
                OLE_CONTENT_TYPE,
                ole_bin.read_bytes(),
                doc.part.package,
            )
            rid = doc.part.relate_to(part, RT.OLE_OBJECT)

            # 3) 定位段落并替换为 OLE 图标
            shape_id = f"_x0000_i10{24 + index}"  # _x0000_i1025, _x0000_i1026, ...
            object_id = f"_12345678{9 + index - 1}"  # _123456789, _123456790, ...
            append_ole_to_paragraph(
                candidates[0], build_ole_object(
                    rid, shape_id, object_id,
                    image_rid=image_rid, width_pt=icon_w_pt, height_pt=icon_h_pt))
            print(f"[ole_embed] {target_text!r} <- {package_filename} (rId={rid})")

    output_docx.parent.mkdir(parents=True, exist_ok=True)
    doc.save(output_docx)
    return str(output_docx)


# ============================================================
# CLI
# ============================================================

if __name__ == "__main__":
    import argparse
    import sys

    ap = argparse.ArgumentParser(description="把子 DOCX 以 OLE Package 图标嵌入主 DOCX")
    ap.add_argument("--main", required=True, help="主 DOCX")
    ap.add_argument("--output", required=True, help="输出 DOCX")
    ap.add_argument("--embed", action="append", required=True,
                    metavar="CHILD|TARGET_TEXT|LABEL",
                    help="子 DOCX 路径 | 目标段落文本 | 图标文字（可重复）")
    ap.add_argument("--icon", default=None, help="可选：图标预览 PNG")
    args = ap.parse_args()

    objs = []
    for spec in args.embed:
        parts = spec.split("|")
        if len(parts) < 2:
            ap.error("--embed 格式：CHILD|TARGET_TEXT|LABEL")
        objs.append({
            "docx": parts[0],
            "target_text": parts[1],
            "label": parts[2] if len(parts) > 2 and parts[2] else None,
        })

    try:
        out = embed_docx_objects(args.main, args.output, objs, icon_png=args.icon)
        print(f"created: {out}")
    except Exception as exc:  # noqa: BLE001
        print(f"error: {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
