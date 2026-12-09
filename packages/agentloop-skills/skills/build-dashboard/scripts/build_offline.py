#!/usr/bin/env python3
"""Assemble a dashboard from local, pinned assets without network access."""
import argparse
import hashlib
import re
from html.parser import HTMLParser
from pathlib import Path


MARKER = '<script data-inline-library="chart.js"></script>'
LIBRARY_SHA256 = "48444a82d4edcb5bec0f1965faacdde18d9c17db3063d042abada2f705c9f54a"


class DependencyCheck(HTMLParser):
    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        resource_fields = {"script": ("src",), "img": ("src", "srcset"),
                           "source": ("src", "srcset"), "video": ("src", "poster"),
                           "audio": ("src",), "iframe": ("src",), "object": ("data",),
                           "embed": ("src",), "input": ("src",), "image": ("href", "xlink:href"),
                           "use": ("href", "xlink:href")}
        fields = resource_fields.get(tag, ())
        if tag == "link":
            fields = ("href",)
        for field in fields:
            value = attrs.get(field)
            if value and not value.startswith(("data:", "#")):
                raise ValueError(f"Unembedded dependency: {tag}.{field}={value}")
        if attrs.get("data-inline-library"):
            raise ValueError("Unresolved inline library marker")


def assemble(source: str) -> str:
    if source.count(MARKER) > 1:
        raise ValueError("Chart.js must be embedded once")
    if MARKER in source:
        library_path = Path(__file__).resolve().parent.parent / "assets/chart-4.5.1.umd.min.js"
        library_bytes = library_path.read_bytes()
        if hashlib.sha256(library_bytes).hexdigest() != LIBRARY_SHA256:
            raise ValueError("Bundled Chart.js integrity mismatch")
        library = library_bytes.decode("utf-8")
        library = re.sub(r"(?m)^//# sourceMappingURL=.*$", "", library)
        library = re.sub(r"</script", r"<\/script", library, flags=re.IGNORECASE)
        license_text = library_path.with_name("Chart.js-LICENSE.md").read_text(encoding="utf-8")
        source = source.replace(MARKER, f"<script>\n/*\n{license_text}\n*/\n{library}\n</script>")
    DependencyCheck().feed(source)
    # CSS resources remain dependencies even when the stylesheet is inline.
    css = "\n".join(re.findall(r"<style\b[^>]*>(.*?)</style>", source, re.I | re.S))
    css += "\n" + "\n".join(re.findall(r"\bstyle=[\"'](.*?)[\"']", source, re.I | re.S))
    if re.search(r"@import\b", css, re.I):
        raise ValueError("CSS imports must be embedded")
    for match in re.finditer(r"url\(\s*['\"]?([^)'\"]+)", css, re.I):
        if not match[1].strip().startswith(("data:", "#")):
            raise ValueError(f"Unembedded CSS dependency: {match[1]}")
    return source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    result = assemble(args.input.read_text(encoding="utf-8"))
    args.output.write_text(result, encoding="utf-8")
    print(f"Assembled {args.output.name}: {len(result.encode('utf-8'))} bytes; verify behavior offline in a browser.")


if __name__ == "__main__":
    main()
