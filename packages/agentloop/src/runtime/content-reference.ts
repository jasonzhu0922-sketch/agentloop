/** A bounded working window is retained for one model turn, then summarized. */
export const CONTENT_REFERENCE_WINDOW_CHARACTERS = 12_000;

export interface ContentReference {
  readonly kind: "content_addressed";
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly characters: number;
  readonly format: "json" | "text";
}

export const CONTENT_REFERENCE_READ_INSTRUCTION =
  "Full content remains at contentLocation.path. Use computer_read_file with select.kind=characters (max 12000) or json. Copy nextRead for continuation; avoid overlapping acquired ranges. read_result reads the committed envelope. A preview is not full source coverage; reuse stored content rather than fetching again.";

/** Shape and counts are navigation metadata, never domain interpretation. */
export function contentStructure(content: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(content);
    const describe = (item: unknown): Record<string, unknown> => {
      if (Array.isArray(item)) return { type: "array", count: item.length };
      if (item !== null && typeof item === "object") {
        const keys = Object.keys(item);
        return { type: "object", keys: keys.slice(0, 40), omittedKeys: Math.max(0, keys.length - 40) };
      }
      return { type: item === null ? "null" : typeof item };
    };
    return {
      ...describe(value),
      ...(value !== null && typeof value === "object" && !Array.isArray(value) ? {
        properties: Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, describe(item)])),
      } : {}),
    };
  } catch {
    return { type: "text", characters: content.length };
  }
}
