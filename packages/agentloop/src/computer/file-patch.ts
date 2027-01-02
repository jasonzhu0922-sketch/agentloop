import { badRequest, conflict } from "../shared/errors.ts";
import { requireRecord } from "../shared/validation.ts";
import { objectJsonSchema as object } from "../shared/json-schema.ts";

const MAX_HUNKS = 64, MAX_LINES = 2000, MAX_CHARS = 50_000;

type LineEdit = {
  readonly startLine?: number;
  readonly match?: "unique";
  readonly expectedLines: readonly string[];
  readonly replacementLines: readonly string[];
};
export type PatchFileHunkInput = LineEdit | { readonly oldText: string; readonly newText: string };

const text = { type: "string", maxLength: MAX_CHARS };
const lines = { type: "array", maxItems: MAX_LINES, items: text };
export const textEditFields = {
  oldText: { ...text, minLength: 1, description: "Unique literal fragment. Preserve whitespace; LF follows a uniform file's line endings. Add context to disambiguate." },
  newText: { ...text, description: "Literal replacement, including any retained context. Empty deletes the fragment." },
};
export const patchHunksSchema = {
  type: "array", minItems: 1, maxItems: MAX_HUNKS,
  description: "Batch non-overlapping edits against one revision in any order. Prefer oldText/newText. For whole lines copy exact lines without line endings. Up to 50000 characters per side.",
  items: { oneOf: [
    object(["oldText", "newText"], textEditFields),
    object(["expectedLines", "replacementLines"], {
      expectedLines: { ...lines, minItems: 1 }, replacementLines: lines,
      match: { type: "string", enum: ["unique"], description: "Unique whole block (default)." },
    }),
    object(["startLine", "expectedLines", "replacementLines"], {
      startLine: { type: "integer", minimum: 1, description: "1-based for repeated lines or insertion (empty expectedLines)." },
      expectedLines: lines, replacementLines: lines,
    }),
  ] },
};

function exactLines(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_LINES) throw badRequest(label + " must be an array of at most 2000 strings");
  for (const line of value) {
    if (typeof line !== "string" || /[\r\n]/u.test(line)) throw badRequest(label + " requires strings without line terminators");
  }
  return value;
}

function sameLines(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

/** Validate the entire submitted batch before dropping identity edits. Keep the
 * original indices for diagnostics, including when an earlier edit is inert. */
export function parsePatchHunks(value: unknown): PatchFileHunkInput[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_HUNKS) throw badRequest("hunks must contain 1 to 64 edits");
  let before = 0, after = 0;
  const hunks = value.map((item, i): PatchFileHunkInput => {
    const label = "hunks[" + i + "]";
    const record = requireRecord(item, label);
    const { oldText, newText, startLine, match } = record;
    if ("oldText" in record || "newText" in record) {
      if (Object.keys(record).some(key => key !== "oldText" && key !== "newText")
        || typeof oldText !== "string" || !oldText.length || typeof newText !== "string")
        throw badRequest(label + " needs only non-empty oldText and a newText string");
      before += oldText.length;
      after += newText.length;
      return { oldText, newText };
    }
    if (Object.keys(record).some(key => !["expectedLines", "replacementLines", "startLine", "match"].includes(key)))
      throw badRequest(label + " has an unknown line edit field");
    if (match !== undefined && (match !== "unique" || startLine !== undefined)) throw badRequest(label + " use match=unique or startLine, not both");
    if (startLine !== undefined && (typeof startLine !== "number" || !Number.isSafeInteger(startLine) || startLine < 1))
      throw badRequest(label + ".startLine must be a positive integer");
    const expectedLines = exactLines(record.expectedLines, label + ".expectedLines");
    const replacementLines = exactLines(record.replacementLines, label + ".replacementLines");
    if (!expectedLines.length && startLine === undefined) throw badRequest(label + " needs startLine for insertion without expectedLines");
    for (const line of expectedLines) before += line.length;
    for (const line of replacementLines) after += line.length;
    return { ...(startLine === undefined ? { match: "unique" as const } : { startLine }), expectedLines, replacementLines };
  });
  if (before > MAX_CHARS || after > MAX_CHARS) throw badRequest("Patch exceeds 50000 characters per side");
  return hunks;
}

// Only used to select diagnostic windows after an exact miss. Rank lines by
// shared adjacent character pairs, keeping actual source text and line numbers.
function nearbyLines(lines: readonly string[], query: string): number[] {
  const anchor = query.split(/\r?\n/).find(line => line.trim())?.trim();
  if (!anchor) return [];
  const pairs = new Set<string>();
  for (let i = 1; i < anchor.length; i++) pairs.add(anchor.slice(i - 1, i + 1));
  const best: { line: number; score: number }[] = [];
  for (const [index, line] of lines.entries()) {
    let score = 1;
    if (!line.includes(anchor)) {
      if (!pairs.size) continue;
      const hits = new Set<string>();
      for (let i = 1; i < line.length && hits.size < pairs.size; i++) {
        const pair = line.slice(i - 1, i + 1);
        if (pairs.has(pair)) hits.add(pair);
      }
      score = hits.size / pairs.size;
      if (score < 0.5) continue;
    }
    if (best.length === 3 && score <= best[2]!.score) continue;
    best.push({ line: index + 1, score });
    best.sort((a, b) => b.score - a.score);
    if (best.length > 3) best.pop();
  }
  return best.map(item => item.line);
}

export function preparePatch(content: string, lines: readonly string[], hunks: readonly PatchFileHunkInput[]) {
  // Line windows are read with LF separators. Map them to the physical file
  // convention only where unambiguous. Mixed line endings stay byte-exact.
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const mixed = eol === "\r\n" && /(?<!\r)\n/.test(content);
  const literal = (s: string) => mixed ? s : s.replace(/\r?\n/g, eol);
  const edits = hunks.map((h, index) => ({ index, hunk: "oldText" in h
    ? { oldText: literal(h.oldText), newText: literal(h.newText) } : h })).filter(({ hunk }) =>
    "oldText" in hunk ? hunk.oldText !== hunk.newText : !sameLines(hunk.expectedLines, hunk.replacementLines));
  const starts = [0];
  for (let i = content.indexOf("\n"); i >= 0; i = content.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineAt = (offset: number) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid]! <= offset) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  const matches = (h: PatchFileHunkInput) => {
    const offsets: number[] = [];
    if ("oldText" in h) {
      // Advance by one so overlapping occurrences also count as ambiguous.
      for (let at = content.indexOf(h.oldText); at >= 0 && offsets.length < 21; at = content.indexOf(h.oldText, at + 1)) offsets.push(at);
    } else if (h.expectedLines.length) {
      for (let i = 0; i <= lines.length - h.expectedLines.length && offsets.length < 21; i++)
        if (h.expectedLines.every((s, j) => s === lines[i + j])) offsets.push(starts[i]!);
    }
    return offsets;
  };
  const recovery = (failed: unknown) => {
    let budget = 12_000;
    const selected = [...edits].sort((a, b) => Number(b.index === failed) - Number(a.index === failed)).slice(0, 4);
    const windows = selected.map(({ hunk: h, index: hunkIndex }) => {
      const offsets = matches(h);
      const candidateStartLines = offsets.map(lineAt);
      const locations = new Set<number>();
      if (!("oldText" in h) && h.startLine !== undefined) locations.add(h.startLine);
      for (const line of candidateStartLines.slice(0, 3)) locations.add(line);
      if (!offsets.length && hunkIndex === failed && budget) {
        const query = "oldText" in h ? h.oldText : h.expectedLines.join("\n");
        for (const line of nearbyLines(lines, query)) locations.add(line);
      }
      if (!locations.size && content.length <= 2000 && lines.length) locations.add(1);
      const ranges = [...locations].map(line => {
        const startLine = Math.max(1, Math.min(line - 2, lines.length));
        const count = "oldText" in h ? h.oldText.split("\n").length : h.expectedLines.length;
        const endLine = Math.min(lines.length, startLine + Math.min(count + 4, 20) - 1);
        const start = starts[startLine - 1] ?? 0;
        const end = (starts[endLine - 1] ?? 0) + (lines[endLine - 1]?.length ?? 0);
        const anchor = offsets.find(offset => lineAt(offset) === line) ?? start;
        const from = Math.max(start, anchor - Math.floor(budget / 2));
        const text = content.slice(from, Math.min(from + budget, end));
        budget -= text.length;
        return { startLine, endLine, content: text, truncated: from > start || from + text.length < end };
      });
      return { hunkIndex, candidateStartLines, matchCount: offsets.length, matchesTruncated: offsets.length === 21, ranges };
    });
    return { hunks: windows, hunksTruncated: edits.length > windows.length };
  };

  const apply = () => {
    // Appending after a replaced last line makes it an interior line, even
    // when the replacement is a single blank line with no visible characters.
    const appending = edits.some(({ hunk }) => "startLine" in hunk && hunk.startLine === lines.length + 1);
    let writtenBytes = 0;
    const changes = edits.map(({ hunk: h, index }) => {
      let offset: number;
      if ("oldText" in h || h.startLine === undefined) {
        const found = matches(h);
        if (found.length !== 1) {
          const count = found.length === 21 ? ">20" : String(found.length);
          const fragment = "oldText" in h;
          throw conflict("Patch precondition failed: unique " + (fragment ? "oldText" : "expectedLines") +
            " match " + count + " locations at hunks[" + index + "]; " +
            (found.length ? "include distinguishing context" : "copy the exact current text"), {
            failureKind: "patch_anchor_not_unique", hunkIndex: index, matchCount: found.length, candidateStartLines: found.map(lineAt),
          });
        }
        offset = found[0]!;
      } else {
        const first = h.startLine - 1;
        if (first + h.expectedLines.length > lines.length) throw badRequest("hunks[" + index + "] is outside the " + lines.length + "-line file");
        if (!h.expectedLines.every((s, j) => s === lines[first + j]))
          throw conflict("Patch precondition failed: expectedLines do not match the current file at hunks[" + index + "]", {
            failureKind: "patch_expected_lines_mismatch", hunkIndex: index, startLine: h.startLine, expectedLineCount: h.expectedLines.length,
          });
        offset = starts[first] ?? content.length;
      }
      if ("oldText" in h) {
        writtenBytes += Buffer.byteLength(h.newText);
        return { offset, end: offset + h.oldText.length, text: h.newText, index,
          receipt: { startLine: lineAt(offset), deletedLineCount: h.oldText.split("\n").length,
            insertedLineCount: h.newText ? h.newText.split("\n").length : 0 } };
      }
      const startLine = h.startLine ?? lineAt(offset);
      const next = startLine - 1 + h.expectedLines.length;
      const end = starts[next] ?? content.length;
      const replacement = h.replacementLines.join("\n");
      writtenBytes += Buffer.byteLength(replacement);
      let text = h.replacementLines.join(eol);
      if (h.replacementLines.length && (next < lines.length || content.endsWith("\n")
        || (appending && startLine <= lines.length))) text += eol;
      return { offset, end, text, index, append: startLine > lines.length, deletion: !h.replacementLines.length,
        receipt: { startLine, deletedLineCount: h.expectedLines.length, insertedLineCount: h.replacementLines.length } };
    });
    // Both kinds of edit use offsets in the same immutable string. Never search
    // the output of an earlier edit or publish a partially validated batch.
    const ordered = [...changes].sort((a, b) => a.offset - b.offset);
    let cursor = 0, lastStart = -1, result = "";
    for (const change of ordered) {
      if (change.offset < cursor || change.offset === lastStart)
        throw badRequest("hunks[" + change.index + "] overlaps another edit; combine them into one replacement", { hunkIndex: change.index });
      result += content.slice(cursor, change.offset);
      if (change.append && result && !result.endsWith("\n")) result += eol;
      result += change.text;
      cursor = change.end;
      lastStart = change.offset;
    }
    result += content.slice(cursor);
    if (cursor === content.length && ordered.at(-1)?.deletion && !content.endsWith("\n")) result = result.replace(/\r?\n$/, "");
    if (result === content) throw badRequest("Patch would not change the file");
    return { content: result, hunks: changes.map(change => change.receipt), writtenBytes };
  };
  return { apply, recovery };
}
