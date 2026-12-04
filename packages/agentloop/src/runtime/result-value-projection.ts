import { createHash } from "node:crypto";
import { CONTENT_REFERENCE_WINDOW_CHARACTERS, contentStructure } from "./content-reference.ts";
import type { RuntimeResultRef } from "./runtime-result.ts";

/** Transport only: accepts arbitrary producer values, including absent/unknown
 * schemas. The committed Result is authoritative and is never modified. */
export function projectResultValue(value: unknown, source: {
  readonly pointer: string;
  readonly resultRef?: RuntimeResultRef;
}, maxCharacters = CONTENT_REFERENCE_WINDOW_CHARACTERS): unknown {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || serialized.length <= maxCharacters) return value;
  const structure = contentStructure(serialized);
  return {
    schema: "agentloop.resultValueProjection/v1",
    ...(value !== null && typeof value === "object" && !Array.isArray(value)
      && typeof (value as Record<string, unknown>).schema === "string"
      ? { sourceSchema: String((value as Record<string, unknown>).schema).slice(0, 200) } : {}),
    complete: false,
    originalCharacters: serialized.length,
    originalSha256: createHash("sha256").update(serialized).digest("hex"),
    structure: JSON.stringify(structure).length <= 2000 ? structure : {
      type: Array.isArray(value) ? "array" : typeof value,
      ...(value !== null && typeof value === "object" ? { entryCount: Object.keys(value).length } : {}),
    },
    contentReference: { schema: "agentloop.resultValueReference/v1", ...source,
      valueType: value === null ? "null" : Array.isArray(value) ? "array" : typeof value },
    instruction: "This is navigation, not source content or verification. Read the exact value from the committed Result at contentReference.pointer. Use child JSON Pointers or string windows for large values; do not rerun the producer to recover content.",
  };
}
