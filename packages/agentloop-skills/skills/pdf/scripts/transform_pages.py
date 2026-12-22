"""Version-pinned page-only PDF operations; authorization belongs to Runtime."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
import time


class TransformError(Exception):
    def __init__(self, code, message, **details):
        super().__init__(message)
        self.code, self.details = code, details


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise TransformError("invalid_arguments", message)


def arguments(argv):
    parser = Parser(description=__doc__)
    verbs = parser.add_subparsers(dest="operation", required=True, parser_class=Parser)
    split = verbs.add_parser("split", help="Balanced consecutive parts, extra pages first")
    split.add_argument("--input", required=True)
    split.add_argument("--sha256", required=True)
    split.add_argument("--outputs", nargs="+", required=True)
    merge = verbs.add_parser("merge", help="Concatenate in the given input order")
    merge.add_argument("--inputs", nargs="+", required=True)
    merge.add_argument("--sha256", nargs="+", required=True)
    merge.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    paths = [args.input] if args.operation == "split" else args.inputs
    hashes = [args.sha256] if args.operation == "split" else args.sha256
    outputs = args.outputs if args.operation == "split" else [args.output]
    if len(paths) != len(hashes) or any(not re.fullmatch(r"[0-9a-fA-F]{64}", h) for h in hashes):
        raise TransformError("invalid_arguments", "Supply one bound SHA-256 per input in the same order")
    if args.operation == "split" and len(outputs) < 2:
        raise TransformError("invalid_arguments", "A split requires at least two output paths")
    if args.operation == "merge" and len(paths) < 2:
        raise TransformError("invalid_arguments", "A merge requires at least two selected inputs")
    return args.operation, paths, [h.lower() for h in hashes], outputs


def digest(data):
    return hashlib.sha256(data).hexdigest()


def page_signature(page):
    """Compare page data without object numbers, text extraction or rendering.

    Back-pointers to page trees/pages are excluded; indirect resource objects
    and decoded streams remain part of the comparison, including image bytes.
    Cycle markers identify their ancestor position, never an indirect object ID.
    """
    from pypdf.generic import ArrayObject, DictionaryObject, IndirectObject, StreamObject

    def normalize(value, ancestors=()):
        if isinstance(value, IndirectObject):
            value = value.get_object()
        if isinstance(value, (DictionaryObject, ArrayObject)):
            identity = id(value)
            if identity in ancestors:
                return ["cycle", ancestors.index(identity)]
            ancestors = (*ancestors, identity)
        if isinstance(value, DictionaryObject):
            # Length and encoding are serialization details of decoded streams.
            omitted = {"/Length", "/Filter", "/DecodeParms"} if isinstance(value, StreamObject) else set()
            items = [[str(k), normalize(v, ancestors)] for k, v in sorted(value.items())
                     if k not in omitted and k not in {"/Parent", "/P", "/Pg"}]
            return ["stream", digest(value.get_data()), items] if isinstance(value, StreamObject) else ["dict", items]
        if isinstance(value, ArrayObject):
            return ["array", [normalize(v, ancestors) for v in value]]
        if isinstance(value, bytes):
            return ["bytes", value.hex()]
        # Stable PDF scalar serialization preserves names, strings and numeric types.
        stream = io.BytesIO()
        value.write_to_stream(stream)
        return ["scalar", stream.getvalue().decode("latin1")]

    # Accessors resolve inherited boxes/resources before comparing written pages.
    boxes = [list(map(float, getattr(page, key))) for key in
             ("mediabox", "cropbox", "bleedbox", "trimbox", "artbox")]
    contents = page.get_contents()
    data = {"boxes": boxes, "rotation": page.rotation,
            "contents": digest(contents.get_data() if contents is not None else b""),
            "resources": normalize(page.get("/Resources", DictionaryObject())),
            "annotations": normalize(page.get("/Annots", ArrayObject())),
            "userUnit": float(page.get("/UserUnit", 1))}
    return digest(json.dumps(data, sort_keys=True, separators=(",", ":")).encode())


def load_input(path, expected, PdfReader):
    try:
        data = Path(path).read_bytes()
    except FileNotFoundError:
        raise TransformError("input_missing", "Selected input is unavailable", path=path)
    if digest(data) != expected:
        raise TransformError("input_version_changed", "Selected input does not match its bound SHA-256", path=path)
    try:
        reader = PdfReader(io.BytesIO(data), strict=True)
        if reader.is_encrypted:
            raise TransformError("encrypted_input", "Use an authorized password workflow before page transformation", path=path)
        count = len(reader.pages)
        if not count:
            raise TransformError("invalid_pdf", "Selected PDF has no pages", path=path)
        signatures = [page_signature(page) for page in reader.pages]
    except TransformError:
        raise
    except Exception as error:
        raise TransformError("invalid_pdf", "Selected input could not be read as a PDF", path=path, errorType=type(error).__name__)
    return reader, signatures, {"path": path, "sha256": expected, "bytes": len(data), "pages": count}


def verify_output(data, expected, PdfReader):
    reader = PdfReader(io.BytesIO(data), strict=True)
    if len(reader.pages) != len(expected) or [page_signature(p) for p in reader.pages] != expected:
        raise TransformError("page_verification_failed", "Output page count, order or page data differs from the selected input pages")


def transform(operation, paths, hashes, outputs):
    try:
        import pypdf
        from pypdf import PdfReader, PdfWriter
    except ImportError as error:
        raise TransformError("dependency_missing", "The Runtime Python environment requires pypdf", dependency="pypdf", missingModule=error.name)

    sources = [Path(p).resolve() for p in paths]
    destinations = [Path(p).resolve() for p in outputs]
    if len(set(destinations)) != len(destinations) or any(p in sources for p in destinations):
        raise TransformError("invalid_arguments", "Outputs must be distinct from each other and from all inputs")
    # lexists also rejects dangling output symlinks. Exclusive create rechecks later.
    for path in outputs:
        if os.path.lexists(path):
            raise TransformError("output_exists", "Choose a new output path; existing files are not overwritten", path=path)

    loaded = [load_input(p, h, PdfReader) for p, h in zip(paths, hashes)]
    inputs = [item[2] for item in loaded]
    if operation == "split":
        reader, signatures, source = loaded[0]
        count, remainder = divmod(source["pages"], len(outputs))
        if count == 0:
            raise TransformError("invalid_arguments", "Cannot produce nonempty parts: more outputs than pages")
        groups, start = [], 0
        for index in range(len(outputs)):
            end = start + count + (index < remainder)
            groups.append(([(reader, start, end)], signatures[start:end],
                           [{"inputIndex": 0, "firstPage": start + 1, "lastPage": end}]))
            start = end
    else:
        groups = [([(r, 0, len(s)) for r, s, _ in loaded],
                   [sig for _, signatures, _ in loaded for sig in signatures],
                   [{"inputIndex": i, "firstPage": 1, "lastPage": item[2]["pages"]} for i, item in enumerate(loaded)])]

    pending = []
    for path, (selections, expected, ranges) in zip(outputs, groups):
        writer = PdfWriter()
        for reader, start, end in selections:
            for index in range(start, end):
                writer.add_page(reader.pages[index])
        buffer = io.BytesIO()
        writer.write(buffer)
        data = buffer.getvalue()
        verify_output(data, expected, PdfReader)
        pending.append((path, data, expected, ranges))

    # All inputs and all generated PDFs are validated before publishing any file.
    for path, expected in zip(paths, hashes):
        if digest(Path(path).read_bytes()) != expected:
            raise TransformError("input_version_changed", "Input changed during processing", path=path)
    created, receipts = [], []
    try:
        for path, data, expected, ranges in pending:
            destination = Path(path)
            destination.parent.mkdir(parents=True, exist_ok=True)
            with destination.open("xb") as output:
                created.append(destination)
                output.write(data)
            saved = destination.read_bytes()
            if saved != data:
                raise TransformError("output_version_changed", "Written bytes differ from the checked output", path=path)
            verify_output(saved, expected, PdfReader)
            receipts.append({"path": path, "bytes": len(saved), "sha256": digest(saved),
                             "pages": len(expected), "sourceRanges": ranges})
    except Exception:
        # Remove only files this invocation created, never an existing destination.
        for path in created:
            path.unlink(missing_ok=True)
        raise
    return {"schema": "agentloop.pdfPageTransform/v1", "status": "succeeded", "operation": operation,
            "pypdfVersion": pypdf.__version__, "inputs": inputs, "outputs": receipts,
            "checks": {"inputVersions": True, "pageCount": True, "pageOrder": True,
                       "pageStreamsResourcesGeometryAnnotations": True, "writtenFilesReopened": True}}


def main(argv=None):
    started = time.perf_counter()
    try:
        receipt = transform(*arguments(sys.argv[1:] if argv is None else argv))
    except Exception as error:
        code = error.code if isinstance(error, TransformError) else (
            "permission_denied" if isinstance(error, PermissionError) else
            "output_exists" if isinstance(error, FileExistsError) else "processing_failed")
        details = error.details if isinstance(error, TransformError) else {"errorType": type(error).__name__}
        print(json.dumps({"schema": "agentloop.pdfPageTransform/v1", "status": "failed",
                          "code": code, "message": str(error), **details,
                          "durationMs": round((time.perf_counter() - started) * 1000, 3)}), file=sys.stderr)
        return 1
    receipt["durationMs"] = round((time.perf_counter() - started) * 1000, 3)
    print(json.dumps(receipt))
    return 0


if __name__ == "__main__":
    sys.exit(main())
