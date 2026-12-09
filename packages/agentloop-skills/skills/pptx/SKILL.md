---
name: pptx
description: "Use this skill any time a .pptx or .potx file is involved in any way — as input, output, or both. This includes: creating slide decks, pitch decks, or presentations; reading, parsing, or extracting text from any .pptx or .potx file (even if the extracted content will be used elsewhere, like in an email or summary); editing, modifying, or updating existing presentations; combining or splitting slide files; working with templates (.potx), layouts, speaker notes, or comments. Trigger whenever the user mentions \"deck,\" \"slides,\" \"presentation,\" or references a .pptx or .potx filename, regardless of what they plan to do with the content afterward. If a .pptx or .potx file needs to be opened, created, or touched, use this skill."
license: Proprietary. LICENSE.txt has complete terms
---

# PPTX creation, editing, and analysis

A `.pptx` is a ZIP archive of XML files. Choose your approach by task:

| Task | Approach |
|---|---|
| **Create** a new deck | Prefer the package-owned `native-pptx build` executor with an `agentloop.pptxDeckSpec/v1` JSON spec; use raw `pptxgenjs` only for a native feature the adapter does not expose |
| **Edit** an existing deck, or build from a template | unzip → edit `ppt/slides/slideN.xml` → zip |
| **Read** content | Prefer the package-owned `native-pptx inspect` executor; `markitdown deck.pptx` remains an optional text-only fallback; visual grid: `python scripts/thumbnail.py deck.pptx` |

For new decks requiring multiple authoring calls, work in this order:

1. Read the supplied source and choose the story it supports. Write one small, representative slide part and an assembly manifest listing only that part.
2. Assemble → build → inspect that first slice **before drafting the remaining slides**. Preflight checks the environment; it does not exercise your spec, paths or layout. Keep the partial artifact as preparation.
3. Extend the proven parts and manifest in small complete batches. Reassemble meaningful batches, fixing the exact reported source/version before adding more unchecked content. Use a custom generator only for a demonstrated need the package workflow cannot meet, and prove its smallest slice first.
4. Build and inspect the complete deck, then perform artifact acceptance and rendered visual QA. Intermediate checks prove their own scope; a partial deck or valid ZIP is not the requested finished presentation.

## Scripts

Paths are relative to this skill's directory. Everything else is plain Python, `node`, or shell.

| Script | What it does |
|---|---|
| `scripts/pptx_runtime.cjs preflight/assemble/validate/build/inspect` | Versioned CommonJS adapter for the installed `pptxgenjs` public API. Assembles complete slide parts, builds editable PPTX files, and extracts ordered slide text/package facts |
| `scripts/thumbnail.py deck.pptx [prefix]` | Labeled grid of every slide, for picking template layouts. `.pptx` only. Pass `prefix` — it defaults to `thumbnails`, which overwrites the grids of any other deck done in the same directory |
| `scripts/apply_unified_theme.py inventory/apply` | One safe primitive for a colour/font-only theme transformation. It inventories actual colours/fonts and applies a supplied declarative mapping without regex-editing OOXML. |
| `scripts/add_slide.py unpacked/ slide2.xml [--after slideN.xml]` | Duplicate a slide (or a `slideLayoutN.xml`) with all the package bookkeeping. Also takes a `.pptx` directly with `-o out.pptx` |
| `scripts/clean.py unpacked/` | Delete slides, media, and rels no longer referenced. Run **after** `<p:sldIdLst>` is final |
| `scripts/office/validate.py deck.pptx [--original src.pptx]` | Schema, relationship, content-type, chart and slide checks; each failure names its fix. Pass `--original` for any template-derived deck — it baselines the schema checks against the template, so the template's own XSD errors don't read as yours |
| `scripts/office/soffice.py --headless --convert-to pdf deck.pptx` | LibreOffice wrapper — bare `soffice` hangs in this sandbox |

## Creating with pptxgenjs — gotchas

For a new deck, write an `agentloop.pptxDeckSpec/v1` JSON file in the task workspace and call the loaded Skill's `native-pptx build` action. The package adapter owns the module format, the installed `pptxgenjs` API shape, public shape/chart enumeration lookup, output writing, and the build receipt. Its neutral element types are `text`, `shape`, `image`, `table`, and `chart`; every element has an `options` object, shapes name a public uppercase `presentation.shapes` key, and charts name a public `presentation.ChartType` key. Run `native-pptx inspect` on the result, then the required artifact acceptance and visual QA.

### Structured authoring

For decks authored across multiple calls, write independent complete JSON slide parts and an ordered assembly manifest. Never append serialized slides or comma/bracket fragments to a deck JSON document: its root and slides array may already be closed. Do not repair JSON by deleting punctuation globally.

Keep the source-backed story and user scope. Page count and section headings are editorial choices, not reasons to invent market, competitor or other facts absent from the supplied material. Check concrete quantities, named entities, relationships, negations, comparative claims and quoted dialogue against the source. A label such as “inference” or “needs confirmation” does not justify inventing a precise duration, price or other number. Omit unsupported specifics; separate a qualitative editorial suggestion from established project facts.

Each part (for example `deck/parts/01.json`) is `{"schema":"agentloop.pptxSlidePart/v1","slides":[...]}` using the slide/element shape below. Keep each part small enough for one complete tool call. Give elements stable, deck-wide unique IDs. Paths inside the manifest resolve relative to the manifest's directory: `deck/assembly.json` must use `parts/01.json`, never `deck/parts/01.json`. The manifest is:

```json
{
  "schema": "agentloop.pptxAssembly/v1",
  "deck": { "schema": "agentloop.pptxDeckSpec/v1", "layout": "wide", "title": "Deck title" },
  "parts": ["parts/01.json", "parts/02.json"]
}
```

Call `native-pptx assemble <assembly-path> <spec-path> <report-path>` (or `node scripts/pptx_runtime.cjs assemble @workspace/deck/assembly.json @workspace/build/deck.json @workspace/build/assembly-report.json` with `cwd: "@skills/pptx"`). The adapter parses each complete part, preserves the explicit order, validates every element, and atomically writes the spec only on success. Its receipt binds input hashes, slide ranges, output hash, and all diagnostics. Fix the named part or its generator and reassemble; retain the previous receipt for comparison. An invalid assembly leaves the previous spec intact, so do not build that older spec as though the repair succeeded. After a successful assembly, build from the receipt's exact output path/hash, inspect the PPTX, then perform acceptance and visual QA.

If using a generator, compose JavaScript objects/arrays and serialize with `JSON.stringify`, rather than emitting JSON punctuation in chunks. Execute a small first part through assembly/build before expanding the deck. Helpers calculating text areas must reserve positive space for padding and headings; change the actual layout when content does not fit. Do not clamp invalid heights or discard content to obtain a passing report.

### Generation and repair receipts

Generating a spec or editing it in place is a file operation: use the command's exit status and Runtime `fileChanges`, and emit a generation/transformation receipt. Do not emit `agentloop.commandComputation/v1` with empty inputs, declare the generator itself as `computationInputs`, or declare an in-place output as an immutable computation input. When deriving facts from unchanged source data, use the separate immutable-input computation contract.

Run `native-pptx validate` on the complete spec before building. Pass workspace spec and report paths; omit the optional previous-report argument on the first pass. The action writes a source-hash-bound `agentloop.pptxSpecValidation/v1` report and returns **all** detectable spec/geometry errors in `diagnostics`, exiting nonzero for an invalid spec. `build` uses the same validation and returns the full diagnostic report on failure. Inspect exact reports through `read_result` or bounded reads of the report file; do not repeat a build just to obtain the next error.

For each repair, preserve the previous report, fix the generator, regenerate the spec, then call `validate <spec> <new-report> <previous-report>` before rebuilding. Give elements stable, deck-wide unique `id` values, especially repeated shapes/tables. Inspect `repairComparison.remaining`, `introduced`, and `unverifiable`: a successful patch or changed hash does not prove that the reported object was fixed. Anonymous identical objects, removed objects, or edits that lose object identity are unverifiable; array positions alone cannot establish a repair across reordered pages. Resolve or explicitly inspect those cases. Do not clamp all shapes, discard elements, or rewrite whole scripts merely to clear validation. Use `native-pptx inspect` to extract the built deck's slide text; do not write an ad hoc ZIP parser when the package action already provides it. Geometry validation does not replace rendered visual QA.

### Canvas contract (required)

`layout` is mandatory in every deck spec. Never rely on a library default: `pptxgenjs` defaults to `16:9` at **10 × 5.625 inches**, while a wide deck is **13.333 × 7.5 inches** (the usual 13.3″ × 7.5″ design canvas). Use `layout: "wide"` for coordinates designed on that canvas; use `layout: "16:9"` or `layout: "4:3"` only when the coordinates were designed for those dimensions.

All elements must declare finite `x`, `y`, `w`, and `h` values. Content boxes require positive `w` and `h`. A `shape: "LINE"` may have `h: 0` for a horizontal line or `w: 0` for a vertical line; its extents must be non-negative and cannot both be zero. The complete rectangle or line segment must stay within the selected canvas: `0 ≤ x`, `0 ≤ y`, `x + w ≤ canvas width`, and `y + h ≤ canvas height`. The adapter rejects a missing layout, negative coordinates, degenerate geometry, and out-of-bounds geometry before writing the file. Do not use clipped decorative circles or cards as a substitute for choosing the correct layout. The build receipt reports the resolved canvas; treat any geometry diagnostic as a failed build that must be fixed in the spec. Assembly diagnostics include the exact source part path, SHA-256 and local JSON pointer; use those identities rather than guessing a merged-deck line number. Repair the source generator or one complete small part, then reassemble; a successful write alone does not prove a repair.

Minimal spec shape:

```json
{
  "schema": "agentloop.pptxDeckSpec/v1",
  "layout": "wide",
  "title": "Deck title",
  "slides": [
    {
      "background": "FFFFFF",
      "notes": "Speaker note",
      "elements": [
        {
          "type": "text",
          "text": "Slide title",
          "options": { "x": 0.6, "y": 0.4, "w": 8.8, "h": 0.6, "fontSize": 32, "color": "222222", "margin": 0 }
        },
        {
          "type": "shape",
          "shape": "ROUNDED_RECTANGLE",
          "options": { "x": 0.6, "y": 1.4, "w": 4.2, "h": 2.4, "fill": { "color": "E8EEF7" } }
        },
        {
          "type": "image",
          "options": { "path": "/absolute/workspace/image.png", "x": 5.2, "y": 1.4, "w": 4.0, "h": 2.4 }
        }
      ]
    }
  ]
}
```

For a table element use `{"type":"table","rows":[["A","B"],["1","2"]],"options":{...}}`. For a chart element use `{"type":"chart","chart":"bar","data":[{"name":"Series","labels":["A","B"],"values":[1,2]}],"options":{...}}`. Image `options.path` must be an absolute workspace path; an image data URI may be supplied as `options.data`. All colors are six uppercase hexadecimal digits without `#`. The adapter rejects underscore-prefixed/private fields, unknown shape/chart keys, unsupported layouts, relative image paths, missing or non-positive geometry, and out-of-bounds rectangles before writing the deck.

Do not start by writing `node -e` probes, listing package internals, testing `_shapeType`/`_chartType`, or guessing whether methods live on the presentation or slide. `native-pptx preflight` is the single supported API readiness check. If the adapter lacks a required native feature, raw `pptxgenjs` is allowed as a bounded fallback, but it must follow this exact public contract:

```js
// Use .cjs in this ESM Host so require() is unambiguous.
const PptxGenJS = require("pptxgenjs");
const pptx = new PptxGenJS();
pptx.layout = "LAYOUT_WIDE"; // Match a 13.333" x 7.5" spec; choose 16x9/4x3 only when designed for them.
const slide = pptx.addSlide();
slide.addShape(pptx.shapes.OVAL, { x: 1, y: 1, w: 2, h: 2 });
slide.addText("Title", { x: 1, y: 0.4, w: 8, h: 0.5 });
await pptx.writeFile({ fileName: "output.pptx" });
```

`pptxgenjs` is preinstalled; never run `npm install` during a task. Use only public `pptx.shapes.*`, `pptx.ChartType.*`, presentation methods such as `addSlide`/`writeFile`, and slide methods such as `addShape`/`addText`/`addImage`/`addTable`/`addChart`. Never use `_shapeType`, `_chartType`, `_shapes`, or other underscore-prefixed internals. The remaining footguns are:

- **Set `pres.layout` before adding slides and make it match the spec canvas.** The default canvas is `LAYOUT_16x9` = **10" × 5.625"**, not 13.3" wide. Coordinates past the edge are written, not clamped — the shape just isn't on the slide. (`LAYOUT_WIDE` is 13.333" × 7.5".) Run the same non-negative, in-bounds geometry check used by the native adapter before writing a raw fallback deck.
- **Hex colors: never `#`, never 8 digits.** `color: "FF0000"`. Both `"#FF0000"` and alpha baked into the hex (`"00000020"`) **corrupt the file**. For translucency: `transparency: 0-100` on fills and images, `opacity: 0.0-1.0` on shadows — each is silently ignored on the other.
- **pptxgenjs mutates option objects in place** (converts values to EMU on first use). Never share one `shadow`/options object across two `add*` calls — build a fresh object each time.
- **Shadow `offset` must be ≥ 0** — a negative offset corrupts the file. To cast a shadow upward, use `angle: 270` with a positive offset.
- **`letterSpacing` is silently ignored** — the real option is `charSpacing`.
- **Lists:** `bullet: true` on each item, never a literal `•` (renders double bullets). Set `breakLine: true` on every array item except the last. Space bulleted paragraphs with `paraSpaceAfter`, not `lineSpacing` (huge gaps).
- **One `new pptxgen()` per output file** — never reuse an instance.
- **`rectRadius` only works on `ROUNDED_RECTANGLE`**, not `RECTANGLE`.
- **Gradient fills aren't supported** — use a gradient image as the background instead.
- **Text boxes have built-in internal padding** — set `margin: 0` whenever text must align with a shape, line, or icon at the same x.
- **Speaker notes go in `slide.addNotes("...")`** (plain text, once per slide), never in a text box on the slide.
- **Keep charts native.** Use `addChart()` for everything PowerPoint can chart (pass an array of `{type, data, options}` for combos). For PowerPoint-native features the library doesn't expose (trendlines, error bars), compute the extra series yourself or post-process the generated OOXML — do not fall back to a rendered image. Only chart types PowerPoint has no native form for (Sankey, network, chord) go in as images.
- **Default charts render bare** — no title, no data labels, dated palette. Set `showTitle` + `title`, `showValue: true` + `dataLabelPosition`, `chartColors: [...]` from your palette, and quiet the frame (`catAxisLabelColor`/`valAxisLabelColor`, `valGridLine: { color, size }`, `catGridLine: { style: "none" }`, `showLegend: false` for a single series).
- **On a stacked bar or column chart, `dataLabelPosition` must be `ctr`, `inEnd`, or `inBase`.** `outEnd` **corrupts the file**.
- **A combo series using `secondaryValAxis`/`secondaryCatAxis` needs both `valAxes` and `catAxes` on the chart options, two entries each.** Without them pptxgenjs writes axis *ids* it never declares, and PowerPoint **discards that chart** and reports the file as corrupt. Supplying only `valAxes` is not enough.
- **After `writeFile()`, run `python scripts/office/validate.py deck.pptx`.** It reports the two chart faults above and the slide-XML defects PowerPoint refuses, and names the fix for each. Fix them in your generator, not by hand-editing the packed XML.
- **Never reorder the children of `<p:presentation>`.** pptxgenjs writes `<p:notesMasterIdLst>` right after `<p:sldIdLst>` and points both masters at one theme part. PowerPoint reads that happily — move the element and the same deck becomes unopenable.
- **Icons:** render `react-icons` to SVG (`ReactDOMServer.renderToStaticMarkup`), rasterize with `sharp` at ≥256px, and insert via `addImage({ data: "image/png;base64," + buf.toString("base64") })` — the `image/png;base64,` prefix is required (`react-icons`, `react`, `react-dom`, and `sharp` are preinstalled — `npm install react-icons react react-dom sharp` only if a require fails).

## Editing existing decks and templates

### Methodology: generate a new PPTX under one unified visual theme

When the user asks to preserve teaching/business content but deliver a newly themed deck, treat it as a design-and-preservation problem, not a fixed “replace colours” procedure. First establish what must remain invariant (facts, language, slide order, editable diagrams, source artwork) and what may change (palette, typography, master/layout, image treatment, hierarchy). Render and inspect the entire source deck, including masters and repeated elements, before choosing a design.

Form a short design direction for this particular deck: audience and use setting, a dominant/supporting/accent palette, type pairing that works for the deck’s languages, contrast rules, and a small set of slide families. Map each source slide to a family such as cover, section break, explanation, comparison, exercise, data, or conclusion. A unified theme means those families share visual rules while retaining enough variation for their different purposes; it does not mean applying one fixed palette or one layout to every deck.

Choose the least invasive technique that can realize that direction:

- **Colour/font-only restyle:** retain the layouts and artwork; use `scripts/apply_unified_theme.py` with a deck-specific `theme.json`. Inventory explicit colours first, map every visible source colour deliberately, write a new output file, and pass `--require-complete-color-map`. This helper is safe for OOXML colour/font nodes only. Do not write ad-hoc regex transforms for `<a:rPr>`, `<a:srgbClr>`, or theme XML.
- **Hierarchy or layout refresh:** keep the content and useful source objects, but make focused DOM-safe edits to the relevant slide families. Work from a copy, preserve semantic text runs and relationships, and use existing masters/layouts where they fit.
- **Full visual redesign or a new template:** build a new editable PPTX, transferring verified source content, data, and required artwork into the new design. Do not pretend that a theme-map script can perform this level of redesign.

For the colour/font-only branch, the safe helper has this contract:

```bash
python scripts/apply_unified_theme.py inventory /absolute/source.pptx --report /absolute/theme-inventory.json
python scripts/apply_unified_theme.py apply /absolute/source.pptx /absolute/themed.pptx \
  --theme /absolute/theme.json --report /absolute/theme-receipt.json \
  --require-complete-color-map
```

The supplied `theme.json` contains this deck’s name, all 12 theme colour roles, a source-colour to target-colour map, and Latin/EA fonts. The helper changes declared theme colour/font schemes and explicit mapped `a:srgbClr` values. It preserves slide text, slide count, all meaningful package parts, and non-XML parts; it removes only known unreferenced `[trash]/` staging parts, records that removal in the receipt, and rejects malformed XML.

Whichever branch is chosen, acceptance is evidence-based rather than a frozen checklist: validate the new PPTX against the original when it derives from one, then render and inspect every slide for readability, contrast, overflow, overlap, and unwanted changes to source artwork. A transform receipt proves only its own preservation contract, never that the visual design is suitable for delivery.

Pick layouts first: `python scripts/thumbnail.py template.pptx template-thumbs` writes a labeled grid of every slide and prints the file(s) it created — `template-thumbs.jpg`, split into `template-thumbs-N.jpg` past 12 slides. **Always pass that second argument, named after the deck.** It defaults to `thumbnails`, so two decks thumbnailed in one directory silently overwrite each other's grids — the first deck's are simply gone (template analysis only — visual QA needs the full-resolution renders from [Converting to Images](#converting-to-images); it only accepts `.pptx`, so copy a `.potx` to a `.pptx` name first). Use it with `markitdown` to map each content section onto a template slide, and vary the layouts — don't put every section on the same title-and-bullets slide.

```bash
python3 -c "import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall('unpacked')" deck.pptx
python scripts/add_slide.py unpacked/ slide2.xml --after slide2.xml   # duplicate a slide (or slideLayoutN.xml); prints the new slide's path
# reorder / delete slides = edit <p:sldIdLst> in ppt/presentation.xml
python scripts/clean.py unpacked/                                     # after deletions: removes orphaned slides, media, rels
# edit slide content in ppt/slides/slideN.xml
(cd unpacked && rm -f ../out.pptx && zip -Xr ../out.pptx .)           # zip from INSIDE the dir; rm first or deleted parts survive
python scripts/office/validate.py out.pptx --original deck.pptx
```

- **Do all structural work — add, delete, reorder — before editing any slide's content.** `add_slide.py` copies a slide file verbatim, so duplicating after you edit clones the edited content; and `clean.py` deletes any slide missing from `<p:sldIdLst>`, including one you just wrote.
- **Never copy a slide file by hand** — `add_slide.py` does every registration a new slide needs and reports what it made (`Created ppt/slides/slide17.xml from slide2.xml`). It also works directly on a file: `add_slide.py deck.pptx slide2.xml -o out.pptx` — **pass `-o`, or it rewrites the input deck in place.** A duplicated slide still *references* its source's chart/SmartArt/embedded-object parts rather than cloning them, so editing one slide's chart changes the other's.
- **If you use `python-pptx`**, three things it won't do: duplicate a slide (its only entry point is `add_slide(layout)`), preserve formatting through `text_frame.text = "..."` (that collapses the paragraph to a single unstyled run — assign `run.text` instead), or read the SVG/EMF most template art uses (`add_picture` raises `UnidentifiedImageError`).
- Legacy `.ppt` must be converted first: `python scripts/office/soffice.py --headless --convert-to pptx file.ppt`. `.potx` templates unpack and pack identically — keep the `.potx` extension on the output.
- To reuse a template icon or image, duplicate a slide or layout that already contains it.

When filling in a template:

- If you script an XML transform, parse with `defusedxml.minidom` — round-tripping OOXML through `xml.etree.ElementTree` rewrites namespace prefixes and corrupts the deck.
- **Template slots ≠ source items.** If the template shows 4 team members and you have 3, delete the 4th member's entire group (image + text boxes), not just its text — then check for orphaned visuals in QA.
- One `<a:p>` per list item — never concatenate items into a single paragraph. Copy the sibling `<a:pPr>` to preserve spacing, and put `b="1"` on the `<a:rPr>` of titles, section headers, and inline labels (`Status:`, `Owner:`).
- Let bullets inherit from the layout; only add `<a:buChar>`, `<a:buAutoNum>` (numbered), or `<a:buNone>` to override — never a literal `•` in the text.
- Text with leading or trailing spaces needs `xml:space="preserve"` on its `<a:t>`.

## Design Ideas

**Don't create boring slides.** Plain bullets on a white background won't impress anyone. Consider ideas from this list for each slide.

### Before Starting

- **Pick a bold, content-informed color palette**: The palette should feel designed for THIS topic. If swapping your colors into a completely different presentation would still "work," you haven't made specific enough choices.
- **Dominance over equality**: One color should dominate (60-70% visual weight), with 1-2 supporting tones and one sharp accent. Never give all colors equal weight.
- **Dark/light contrast**: Dark backgrounds for title + conclusion slides, light for content ("sandwich" structure). Or commit to dark throughout for a premium feel.
- **Commit to a visual motif**: Pick ONE distinctive element and repeat it — rounded image frames, icons in colored circles. Carry it across every slide. **Do not use a color bar or accent stripe as your motif** (see Avoid list).

### Color Palettes

Choose colors that match your topic — don't default to generic blue. Use these palettes as inspiration:

| Theme | Primary | Secondary | Accent |
|-------|---------|-----------|--------|
| **Midnight Executive** | `1E2761` (navy) | `CADCFC` (ice blue) | `FFFFFF` (white) |
| **Forest & Moss** | `2C5F2D` (forest) | `97BC62` (moss) | `F5F5F5` (cream) |
| **Coral Energy** | `F96167` (coral) | `F9E795` (gold) | `2F3C7E` (navy) |
| **Warm Terracotta** | `B85042` (terracotta) | `E7E8D1` (sand) | `A7BEAE` (sage) |
| **Ocean Gradient** | `065A82` (deep blue) | `1C7293` (teal) | `21295C` (midnight) |
| **Charcoal Minimal** | `36454F` (charcoal) | `F2F2F2` (off-white) | `212121` (black) |
| **Teal Trust** | `028090` (teal) | `00A896` (seafoam) | `02C39A` (mint) |
| **Berry & Cream** | `6D2E46` (berry) | `A26769` (dusty rose) | `ECE2D0` (cream) |
| **Sage Calm** | `84B59F` (sage) | `69A297` (eucalyptus) | `50808E` (slate) |
| **Cherry Bold** | `990011` (cherry) | `FCF6F5` (off-white) | `2F3C7E` (navy) |

### For Each Slide

**Every slide needs a visual element** — image, chart, icon, or shape. Text-only slides are forgettable.

**Layout options:**
- Two-column (text left, illustration on right)
- Icon + text rows (icon in colored circle, bold header, description below)
- 2x2 or 2x3 grid (image on one side, grid of content blocks on other)
- Half-bleed image (full left or right side) with content overlay

**Data display:**
- Large stat callouts (big numbers 60-72pt with small labels below)
- Comparison columns (before/after, pros/cons, side-by-side options)
- Timeline or process flow (numbered steps, arrows)

**Visual polish:**
- Icons in small colored circles next to section headers
- Italic accent text for key stats or taglines

### Typography

Font names in the spec do not install or embed fonts. PowerPoint and LibreOffice may substitute different fonts with different glyphs and widths. There is no universally safe font list or zero-risk title font.

- Check the actual rendering environment and the language coverage before expanding the first sample. Arial, Calibri, Bookman Old Style and similar Latin families do not establish Chinese glyph coverage. A missing Microsoft YaHei can produce missing text or squares even though the PPTX contains the correct text.
- Use an available font that covers the slide's characters; for example, use Noto Sans SC for Chinese only when its font file is actually available to the renderer. Set the intended family on text/runs and the theme where applicable; do not rely on a missing-font fallback.
- The Office wrapper accepts repeatable `--font-dir /absolute/authorized/font-directory`. It creates a temporary Fontconfig catalog and cache for that process, retaining the configured host catalog; it does not install fonts globally or change the PPTX. Only use font directories already supplied or authorized by the Host. No font directory is bundled with this Skill.
- Render the representative sample and inspect both glyph coverage and text fit. `pdffonts output.pdf` can identify fonts used by the PDF, and extracted PDF text can reveal omissions, but neither proves visual quality. Leave layout slack for client substitution and state any font dependency; selecting an installed rendering font does not embed it for the recipient.

| Element | Size |
|---------|------|
| Slide title | 36-44pt bold |
| Section header | 20-24pt bold |
| Body text | 14-16pt |
| Captions | 10-12pt muted |

### Spacing

- 0.5" minimum margins
- 0.3-0.5" between content blocks
- Leave breathing room—don't fill every inch

### Avoid (Common Mistakes)

- **Don't repeat the same layout** — vary columns, cards, and callouts across slides
- **Don't center body text** — left-align paragraphs and lists; center only titles
- **Don't skimp on size contrast** — titles need 36pt+ to stand out from 14-16pt body
- **Don't default to blue** — pick colors that reflect the specific topic
- **Don't mix spacing randomly** — choose 0.3" or 0.5" gaps and use consistently
- **Don't style one slide and leave the rest plain** — commit fully or keep it simple throughout
- **Don't create text-only slides** — add images, icons, charts, or visual elements; avoid plain title + bullets
- **Don't forget text box padding** — when aligning lines or shapes with text edges, set `margin: 0` on the text box or offset the shape to account for padding
- **Don't use low-contrast elements** — icons AND text need strong contrast against the background; avoid light text on light backgrounds or dark text on dark backgrounds
- **NEVER use accent lines under titles** — these are a hallmark of AI-generated slides; use whitespace or background color instead
- **NEVER add decorative color bars or accent stripes** — this includes: header/footer bars spanning the slide width, vertical sidebar stripes down one edge of the slide, thin accent stripes along one edge of a card or content block, and "single-side borders" on rectangles. These read as AI-generated filler. If you want to set a card apart, use a subtle background tint, a drop shadow, or an icon — not an edge stripe.
- **Don't default to cream/beige backgrounds** — when no background is specified, use white (`FFFFFF`) or the user's brand palette; avoid warm-neutral defaults like `F5F5DC`, `FAF0E6`, `FAEBD7`, `FFF8E1`
- **Don't ship text that overflows its shape** — if text doesn't fit, reduce font size, split across slides, or enlarge the container; never leave content cut off or spilling past bounds

## QA (Required)

Your first render usually has a few real issues — overlaps, overflow, misalignment. Find and fix those, re-render only the slides you changed, and stop.

### Content QA

```bash
markitdown output.pptx
```

With `computer_run_command`, that fallback is `command: "markitdown", args: ["/absolute/workspace/output.pptx"]`. The executable name is not repeated in `args`, and `python3 -c "markitdown ..."` is Python source, not a shell command. Prefer `native-pptx inspect` so filenames, including non-ASCII names, are passed through one stable package interface.

Compare the final extracted slide text with the source, including quantities, names, relationships, negation scope, quotations and claims of superiority. Check missing content, typos and order. Do not equate successful text extraction with correct content or visible text.

**When using templates, check for leftover placeholder text:**

```bash
markitdown output.pptx | grep -iE "\bx{3,}\b|lorem|ipsum|\bTODO|\[insert|this.*(page|slide).*layout"
```

If grep returns results, fix them before declaring success.

### File QA (required)

```bash
python scripts/office/validate.py output.pptx                      # built from scratch
python scripts/office/validate.py output.pptx --original src.pptx  # built from a template
```

**If the deck came from a template, always pass `--original`.** A template may itself
contain parts the XSD rejects, so a bare run can report failures you never caused — and
a genuine regression can hide among them. `--original` baselines
the schema and slide checks against the template, suppressing errors it already had.
The structural checks — relationships, content types, charts — ignore `--original` and
report template-inherited problems either way, so read those on their own merits.

pptxgenjs emits chart XML PowerPoint refuses to open, and every other tool
accepts: python-pptx opens those decks, LibreOffice renders them, the XSD
passes them. Every failure names its fix. Fix it in the generator and rebuild.

### Visual QA

Convert the slides to images (see [Converting to Images](#converting-to-images)) and inspect every one through an actually available image observation tool. Conversion, listing filenames, reading image bytes/metadata and text extraction are not image observation. If this Host/model only accepts text and offers no image observation, report rendered visual QA as unperformed and provide the render paths for review. Never claim images were viewed, a client opened the file, or a check passed without the corresponding observation. Identify what each check actually proves and its artifact version.

After staring at the generating code you tend to see what you expect rather than what rendered, so look at the images fresh. User-visible defects to look for:

- **Missing glyphs, squares, invisible text, overflow or text cut off at a box or slide boundary — check these first.** A font substitution makes the preview approximate; layout slack alone cannot establish that it passed.
- **Canvas mismatch or clipped geometry.** Confirm the build receipt's resolved `canvas` matches the design spec (`wide` = 13.333 × 7.5 inches when applicable), and confirm every visible element stays inside that rectangle. A deck that opens but loses elements past the edge has failed visual QA.
- Overlapping elements (text through shapes, lines through words, stacked elements)
- Source citations or footers colliding with content above
- Elements too close (< 0.3" gaps) or cards/sections nearly touching
- Uneven gaps (large empty area in one place, cramped in another)
- Insufficient margin from slide edges (< 0.5")
- Columns or similar elements not aligned consistently
- Low-contrast text (e.g., light gray text on cream-colored background)
- Template decoration mispositioned after text replacement — e.g., a title underline positioned for one line, but the replaced title wrapped to two
- Low-contrast icons (e.g., dark icons on dark backgrounds without a contrasting circle)
- Text boxes too narrow causing excessive wrapping
- Leftover placeholder content

## Converting to Images

Convert presentations to individual slide images for visual inspection:

```bash
python scripts/office/soffice.py --headless --convert-to pdf output.pptx
rm -f slide-*.jpg
pdftoppm -jpeg -r 150 output.pdf slide
ls -1 "$PWD"/slide-*.jpg
```

When the Host provides a required font directory, add `--font-dir /absolute/authorized/font-directory` to the wrapper command. **Pass the absolute image paths printed above to an available image observation tool.** If none exists, record that limitation. The `rm` clears stale images from prior runs. `pdftoppm` zero-pads based on page count: `slide-1.jpg` for decks under 10 pages, `slide-01.jpg` for 10-99, `slide-001.jpg` for 100+.

**After fixes, rerun all four commands above** — the PDF must be regenerated from the edited `.pptx` before `pdftoppm` can reflect your changes.

## Dependencies

`pptxgenjs` (npm, preinstalled — install only if `require('pptxgenjs')` fails) · `markitdown[pptx]`, `Pillow`, `defusedxml`, `lxml` (pip — text dump, thumbnail, clean, validate) · `pdftoppm` (Poppler). LibreOffice (`soffice`) is optional and required only for Office-capable Hosts that perform legacy `.ppt` conversion or visual PDF rendering.
