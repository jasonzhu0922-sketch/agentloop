// A successful transport can still return provider framing as visible text.
// Inspect a normalized copy only. The adapter retains the original response.
export const PROVIDER_PROTOCOL_TEXT = "provider_protocol_text_in_content";
const SENTENCE_STARTS = ["<|begin_of_sentence|>", "<|begin▁of▁sentence|>"];
const MARKERS = [...SENTENCE_STARTS, "<ds_safety", "</ds_safety", "<|dsml|"];
const MAX_MARKER_LENGTH = Math.max(...MARKERS.map(marker => marker.length));

export function hasProviderProtocolText(content: string): boolean {
  const normalized = content.replaceAll("｜", "|").toLowerCase();
  return SENTENCE_STARTS.some(marker => normalized.includes(marker))
    || /\|dsml\|+\s*(?:calls|invoke|parameter)\b|<\/?ds_safety\b/u.test(normalized);
}

/** Keep a split marker out of cumulative snapshots without changing ordinary text. */
export function withoutPartialProviderMarker(content: string): string {
  const tail = content.slice(-MAX_MARKER_LENGTH);
  const start = tail.lastIndexOf("<");
  if (start < 0) return content;
  const suffix = tail.slice(start).replaceAll("｜", "|").toLowerCase();
  return MARKERS.some(marker => marker.startsWith(suffix)) ? content.slice(0, -suffix.length) : content;
}
