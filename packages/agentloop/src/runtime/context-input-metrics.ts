import { createHash } from "node:crypto";
import type { ContextProjectionNeed } from "./context-projection.ts";

/** Transient measurements of the phase owner's selected inputs. These are
 * neither a second context store nor a proof of wire provision. */
const measurements = new WeakMap<readonly ContextProjectionNeed[], ReturnType<typeof measureStageInputs>>();
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const LIMIT = 64;

export function measureContextValue(value: unknown) {
  const text = JSON.stringify(value);
  let ascii = 0, nonAscii = 0;
  for (const character of text ?? "") character.codePointAt(0)! <= 0x7f ? ascii++ : nonAscii++;
  return text === undefined ? undefined : { characters: text.length, bytes: Buffer.byteLength(text),
    estimatedTokens: Math.ceil(ascii / 4 + nonAscii), valueSha256: sha(text) };
}

function measureStageInputs(input: {
  readonly scope: unknown;
  readonly required: readonly { readonly key: string; readonly sourceId: string; readonly role: string;
    readonly value: unknown; readonly optional?: boolean; readonly carrier?: "native";
    readonly provided?: { readonly value: unknown } }[];
  readonly supporting?: Readonly<Record<string, unknown>>;
}, needs: readonly ContextProjectionNeed[]) {
  const started = performance.now();
  let needIndex = 0;
  const fields = input.required.slice(0, LIMIT).map(item => {
    const value = item.provided ? item.provided.value : item.value;
    // Requirement declarations preserve input order, skipping only absent
    // optional values. A source may appear with multiple selected versions.
    const need = item.value !== undefined || !item.optional ? needs[needIndex++] : undefined;
    return { fieldKey: sha(item.key), role: item.role, requirement: item.optional ? "optional" : "required",
      carrier: item.carrier ?? "inline",
      ...(need ? { sourceKey: sha(JSON.stringify([need.sourceId, need.version, need.scope, need.selection])),
        sourceIdentityKey: sha(need.sourceId), versionKey: sha(need.version), scopeKey: sha(need.scope),
        selectionKey: sha(JSON.stringify(need.selection) ?? "unspecified"), precision: need.precision } : {}),
      provision: value === undefined ? item.optional && item.value === undefined ? "inapplicable" : "missing"
        : item.value === undefined ? "unmatched" : JSON.stringify(value) === JSON.stringify(item.value) ? "matching" : "unmatched",
      selectedValue: measureContextValue(value) };
  });
  const supportingEntries = Object.entries(input.supporting ?? {}).filter(([, value]) => value !== undefined);
  const supporting = supportingEntries.slice(0, Math.max(0, LIMIT - fields.length)).map(([key, value]) => ({
    fieldKey: sha(key), role: "supporting", requirement: "undeclared", carrier: "inline",
    provision: "unknown", selectedValue: measureContextValue(value),
  }));
  const all = [...fields, ...supporting];
  const fieldCount = input.required.length + supportingEntries.length;
  return { scopeKey: sha(JSON.stringify(input.scope)), fieldCount, fields: all,
    omittedFields: Math.max(0, fieldCount - LIMIT), limit: LIMIT, measurementDurationMs: performance.now() - started,
    accounting: "selected_structured_values_before_shared_encoding;non_additive;not_provider_tokens_or_wire_ranges",
    sourceCoverage: "phase_declared_inputs_only;supporting_ownership_unknown" };
}

export function bindStageInputMeasurements(needs: readonly ContextProjectionNeed[], input: Parameters<typeof measureStageInputs>[0]) {
  measurements.set(needs, measureStageInputs(input, needs));
}

export function stageInputMeasurements(needs: readonly ContextProjectionNeed[]) {
  return measurements.get(needs);
}
