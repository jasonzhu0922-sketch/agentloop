---
name: pdf
description: Create and transform PDFs, extract PDF tables and images, or use OCR for scanned pages. Plain extracted text can be read directly without this workflow.
license: Proprietary. LICENSE.txt has complete terms
---

# PDF Processing Guide

## Overview

This guide covers essential PDF processing operations using Python libraries and command-line tools. For advanced features, JavaScript libraries, and detailed examples, see REFERENCE.md. If you need to fill out a PDF form, read FORMS.md and follow its instructions.

## Page-only split and merge

For an average split by page count or a merge in a known order, use the bundled
`scripts/transform_pages.py` through the current Runtime command executor.
This path copies pages; it does not need the document's extracted prose.

- Use the exact selected workspace paths and SHA-256 values already supplied in
  `priorArtifactInputs` or the source materialization receipt's
  `evidenceReceipt.sourceRefs`. A binary preview
  with no text is sufficient to identify a file, but is not a substitute for
  reading its bytes. If an uploaded PDF has no local path yet, call
  `materialize_source_file` once. Do not add `read_source`, OCR, text extraction,
  or directory enumeration merely to perform page arithmetic. Discover or ask
  only for missing inputs or an unresolved merge order; do not guess files.
- The script imports pypdf, reads and checks all pinned inputs, processes pages,
  and reopens the outputs for page count/order/geometry checks in one command.
  Do not precede it with a separate pypdf version probe or write a task-specific
  script for these supported operations. Use the Runtime-bound `python3`.
- Invoke with `cwd: "@skills/pdf"`; pass each workspace path as a whole
  `@workspace/<relative-path>` argument. Runtime resolves these aliases; they
  are not OS paths. Pass output paths through the existing command
  `outputBindings` for the current admitted targets. The examples below show
  argument arrays, not shell commands; replace hashes with supplied values.

Average split into two files (earlier parts receive any extra page; no empty parts):

```json
["scripts/transform_pages.py", "split", "--input", "@workspace/input.pdf",
 "--sha256", "<bound-input-sha256>",
 "--outputs", "@workspace/part1.pdf", "@workspace/part2.pdf"]
```

Merge in the explicitly selected order (never sort by filename):

```json
["scripts/transform_pages.py", "merge",
 "--inputs", "@workspace/part1.pdf", "@workspace/part2.pdf",
 "--sha256", "<bound-part1-sha256>", "<bound-part2-sha256>",
 "--output", "@workspace/merged.pdf"]
```

The script returns a JSON processing receipt with input versions, pypdf version,
output versions and page ranges. Its checks compare decoded page streams,
resources (including images), page boxes, rotation and annotations in sequence;
they do not extract or print the prose. This is page-level verification, not
proof of document-level bookmarks, signatures, accessibility or interactive form
behavior. If the request depends on those features, use the appropriate library
workflow and additional checks rather than treating this path as sufficient.
Content-based splitting still needs the relevant content; layout changes still
need rendered inspection.

Missing files/dependencies, changed versions, invalid/encrypted PDFs and failed
checks exit nonzero with a JSON diagnostic. Resolve the indicated gap within
current authorization; never substitute another file, install dependencies
without authorization, retry unchanged inputs, or claim outputs were delivered.
Existing outputs are not overwritten. After success, keep the existing
`register_artifacts` and candidate/final-delivery path. Reuse a successful
Runtime registration receipt rather than registering again; the processing
receipt itself grants no permission and is not a registration or publication.

## Report Generation Workflow

When the user asks to generate a polished PDF report from an existing Markdown,
HTML, text, or DOCX source, treat the final report file as the primary
deliverable. Do not spend the run on open-ended renderer exploration.

Preferred workflow:
- Read the source document once and identify the output path before writing code.
- When the request transforms an existing artifact or prepared content into a
  PDF, inspect the currently available tools for a conversion capability that
  supports the source format and PDF target. Prefer that matching conversion
  path. If the content exists only in a prior/model response, first materialize
  it as an appropriate reusable source artifact before looking for a converter.
- Use a direct local generator only when no matching conversion capability is
  available, the conversion attempt fails, or the user needs custom layout the
  available conversion path cannot provide. For direct PDF authoring, prefer a
  deterministic ReportLab/Platypus generator, especially for Chinese/CJK
  reports. Use the bundled `assets/fonts/NotoSansSC.ttf`, never `fc-list`,
  `fc-match`, a system-font path, or a downloaded font. The Runtime exposes the
  read-only package root as `AGENTLOOP_SKILL_ROOT_PDF`; resolve the asset from
  that environment variable and embed it with ReportLab `TTFont` before
  creating any visible text styles.
- Use WeasyPrint only if `weasyprint --version` succeeds. If it fails because
  libraries such as Pango/Cairo are missing, immediately fall back to ReportLab
  or PyMuPDF. Do not run package-manager installation commands such as
  `brew install` inside the task unless the user explicitly asked to modify the
  machine environment.
- Use PyMuPDF Story only when its API has already been verified in the current
  environment, or after one small smoke test. Do not spend more than one failed
  smoke test on API exploration before switching to ReportLab.
- Keep smoke-test files separate from the final deliverable. A test PDF does not
  satisfy the task unless it is the requested report content and output path.
- After writing the final `.pdf`, check page count and extractable text with
  `pypdf`, `pdfplumber`, or `pdftotext`. Inspect the rendered pages when layout
  quality is part of the task.

For "beautiful", "polished", or "professional" PDF reports, create visible
structure in the final file: cover page, concise summary, section headings,
tables styled with consistent colors, headers/footers or page numbers, and
readable margins. Keep content and rendering checks grounded in the final PDF.

## Bundled Font Contract

`assets/fonts/NotoSansSC.ttf` is an OFL-licensed, redistributable CJK font
shipped in this Skill package. It is the default for every generated PDF that
can contain Chinese, including its Latin text, numbers, headers, footers,
tables, and page numbers. It is deliberately package-owned: never spend a run
discovering host fonts or use a host-specific fallback. If the asset cannot be
resolved or registered, report that package/runtime failure rather than
substituting another font.

Use this registration once, before constructing any `Canvas`, `Paragraph`, or
`ParagraphStyle`:

```python
import os
from pathlib import Path
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

font_path = Path(os.environ["AGENTLOOP_SKILL_ROOT_PDF"]) / "assets" / "fonts" / "NotoSansSC.ttf"
if not font_path.is_file():
    raise FileNotFoundError(f"Bundled PDF font is unavailable: {font_path}")

PDF_FONT = "AgentLoopNotoSansSC"
pdfmetrics.registerFont(TTFont(PDF_FONT, str(font_path)))
```

Set `fontName=PDF_FONT` for all Platypus styles and use
`canvas.setFont(PDF_FONT, size)` for canvas text. Do not use
`UnicodeCIDFont("STSong-Light")`: it relies on a viewer font instead of
embedding the font program. When `pdffonts` is available, require the final
PDF to list the bundled font with `emb=yes`; still render pages to inspect
wrapping and clipping.

## Quick Start

```python
from pypdf import PdfReader, PdfWriter

# Read a PDF
reader = PdfReader("document.pdf")
print(f"Pages: {len(reader.pages)}")

# Extract text
text = ""
for page in reader.pages:
    text += page.extract_text()
```

## Python Libraries

### pypdf - Basic Operations

#### Merge and split PDFs

Use the bundled page-only workflow above for ordered merges and average splits.
For other page selections, use `PdfReader`/`PdfWriter` with explicit ranges and
retain the same input version, page coverage/order and final-file checks.

#### Extract Metadata
```python
reader = PdfReader("document.pdf")
meta = reader.metadata
print(f"Title: {meta.title}")
print(f"Author: {meta.author}")
print(f"Subject: {meta.subject}")
print(f"Creator: {meta.creator}")
```

#### Rotate Pages
```python
reader = PdfReader("input.pdf")
writer = PdfWriter()

page = reader.pages[0]
page.rotate(90)  # Rotate 90 degrees clockwise
writer.add_page(page)

with open("rotated.pdf", "wb") as output:
    writer.write(output)
```

### pdfplumber - Text and Table Extraction

#### Extract Text with Layout
```python
import pdfplumber

with pdfplumber.open("document.pdf") as pdf:
    for page in pdf.pages:
        text = page.extract_text()
        print(text)
```

#### Extract Tables
```python
with pdfplumber.open("document.pdf") as pdf:
    for i, page in enumerate(pdf.pages):
        tables = page.extract_tables()
        for j, table in enumerate(tables):
            print(f"Table {j+1} on page {i+1}:")
            for row in table:
                print(row)
```

#### Advanced Table Extraction
```python
import pandas as pd

with pdfplumber.open("document.pdf") as pdf:
    all_tables = []
    for page in pdf.pages:
        tables = page.extract_tables()
        for table in tables:
            if table:  # Check if table is not empty
                df = pd.DataFrame(table[1:], columns=table[0])
                all_tables.append(df)

# Combine all tables
if all_tables:
    combined_df = pd.concat(all_tables, ignore_index=True)
    combined_df.to_excel("extracted_tables.xlsx", index=False)
```

### reportlab - Create PDFs

#### Basic PDF Creation
```python
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

c = canvas.Canvas("hello.pdf", pagesize=letter)
width, height = letter

# Add text
c.drawString(100, height - 100, "Hello World!")
c.drawString(100, height - 120, "This is a PDF created with reportlab")

# Add a line
c.line(100, height - 140, 400, height - 140)

# Save
c.save()
```

#### Create PDF with Multiple Pages
```python
from reportlab.lib.pagesizes import letter
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, PageBreak
from reportlab.lib.styles import getSampleStyleSheet

doc = SimpleDocTemplate("report.pdf", pagesize=letter)
styles = getSampleStyleSheet()
story = []

# Add content
title = Paragraph("Report Title", styles['Title'])
story.append(title)
story.append(Spacer(1, 12))

body = Paragraph("This is the body of the report. " * 20, styles['Normal'])
story.append(body)
story.append(PageBreak())

# Page 2
story.append(Paragraph("Page 2", styles['Heading1']))
story.append(Paragraph("Content for page 2", styles['Normal']))

# Build PDF
doc.build(story)
```

#### Table of Contents

For short PDFs, prefer a static manually written table of contents. If using
ReportLab `TableOfContents`, do not append it alone and expect it to populate
itself: the document must register heading flowables and use a multi-pass build.

Required pattern:
- subclass `SimpleDocTemplate` or `BaseDocTemplate`
- in `afterFlowable()`, detect heading `Paragraph` styles such as `H1` / `H2`
- call `self.notify("TOCEntry", (level, flowable.getPlainText(), self.page))`
- call `doc.multiBuild(story, ...)`
- verify extracted PDF text does not contain `Placeholder for table of contents`

#### Subscripts and Superscripts

**IMPORTANT**: Never use Unicode subscript/superscript characters (₀₁₂₃₄₅₆₇₈₉, ⁰¹²³⁴⁵⁶⁷⁸⁹) in ReportLab PDFs. The built-in fonts do not include these glyphs, causing them to render as solid black boxes.

Instead, use ReportLab's XML markup tags in Paragraph objects:
```python
from reportlab.platypus import Paragraph
from reportlab.lib.styles import getSampleStyleSheet

styles = getSampleStyleSheet()

# Subscripts: use <sub> tag
chemical = Paragraph("H<sub>2</sub>O", styles['Normal'])

# Superscripts: use <super> tag
squared = Paragraph("x<super>2</super> + y<super>2</super>", styles['Normal'])
```

If markup appears inside a ReportLab `Table`, wrap each marked-up cell in a `Paragraph`. Raw table strings are not parsed as paragraph markup and will leak literal tags such as `<super>` into the PDF text layer:

```python
from reportlab.platypus import Paragraph, Table

rows = [
    [
        Paragraph("Speed", styles["Normal"]),
        Paragraph("v = s / t", styles["Normal"]),
    ],
    [
        Paragraph("Density", styles["Normal"]),
        Paragraph("rho = m / V", styles["Normal"]),
    ],
]
table = Table(rows)
```

For canvas-drawn text (not Paragraph objects), manually adjust font the size and position rather than using Unicode subscripts/superscripts.

## Command-Line Tools

### pdftotext (poppler-utils)
```bash
# Extract text
pdftotext input.pdf output.txt

# Extract text preserving layout
pdftotext -layout input.pdf output.txt

# Extract specific pages
pdftotext -f 1 -l 5 input.pdf output.txt  # Pages 1-5
```

### qpdf
```bash
# Merge PDFs
qpdf --empty --pages file1.pdf file2.pdf -- merged.pdf

# Split pages
qpdf input.pdf --pages . 1-5 -- pages1-5.pdf
qpdf input.pdf --pages . 6-10 -- pages6-10.pdf

# Rotate pages
qpdf input.pdf output.pdf --rotate=+90:1  # Rotate page 1 by 90 degrees

# Remove password
qpdf --password=mypassword --decrypt encrypted.pdf decrypted.pdf
```

### pdftk (if available)
```bash
# Merge
pdftk file1.pdf file2.pdf cat output merged.pdf

# Split
pdftk input.pdf burst

# Rotate
pdftk input.pdf rotate 1east output rotated.pdf
```

## Common Tasks

### Extract Text from Scanned PDFs
```python
# Requires: pip install pytesseract pdf2image
import pytesseract
from pdf2image import convert_from_path

# Convert PDF to images
images = convert_from_path('scanned.pdf')

# OCR each page
text = ""
for i, image in enumerate(images):
    text += f"Page {i+1}:\n"
    text += pytesseract.image_to_string(image)
    text += "\n\n"

print(text)
```

### Add Watermark
```python
from pypdf import PdfReader, PdfWriter

# Create watermark (or load existing)
watermark = PdfReader("watermark.pdf").pages[0]

# Apply to all pages
reader = PdfReader("document.pdf")
writer = PdfWriter()

for page in reader.pages:
    page.merge_page(watermark)
    writer.add_page(page)

with open("watermarked.pdf", "wb") as output:
    writer.write(output)
```

### Extract Images
```bash
# Using pdfimages (poppler-utils)
pdfimages -j input.pdf output_prefix

# This extracts all images as output_prefix-000.jpg, output_prefix-001.jpg, etc.
```

### Password Protection
```python
from pypdf import PdfReader, PdfWriter

reader = PdfReader("input.pdf")
writer = PdfWriter()

for page in reader.pages:
    writer.add_page(page)

# Add password
writer.encrypt("userpassword", "ownerpassword")

with open("encrypted.pdf", "wb") as output:
    writer.write(output)
```

## Quick Reference

| Task | Best Tool | Command/Code |
|------|-----------|--------------|
| Merge PDFs | Bundled page transformer | `transform_pages.py merge` |
| Average split | Bundled page transformer | `transform_pages.py split` |
| Extract text | pdfplumber | `page.extract_text()` |
| Extract tables | pdfplumber | `page.extract_tables()` |
| Create PDFs | reportlab | Canvas or Platypus |
| Command line merge | qpdf | `qpdf --empty --pages ...` |
| OCR scanned PDFs | pytesseract | Convert to image first |
| Fill PDF forms | pdf-lib or pypdf (see FORMS.md) | See FORMS.md |

## Next Steps

- For advanced pypdfium2 usage, see REFERENCE.md
- For JavaScript libraries (pdf-lib), see REFERENCE.md
- If you need to fill out a PDF form, follow the instructions in FORMS.md
- For troubleshooting guides, see REFERENCE.md
