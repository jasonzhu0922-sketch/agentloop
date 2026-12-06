// Reserved execution/provider framing is not a user deliverable. Keep the
// completion and public-event boundaries in agreement; raw events remain
// available to Runtime recovery and diagnostics.
const INTERNAL_SCHEMA = /"schema"\s*:\s*"agentloop\.(?:runtimeEvidenceRecord|serverEvidence|currentTurnState)\/v\d+"/i;

export function isInternalEvidenceMarkupCandidate(value: string): boolean {
  return /<\/?(?:runtime_evidence_record|current_turn_state|work_product_progress)\b/i.test(value)
    || INTERNAL_SCHEMA.test(value)
    || /\bSERVER-PROVIDED EVIDENCE\b/i.test(value)
    || /<\/?think\b[^>]*>/i.test(value)
    || /\btoolResultsOverride\b/i.test(value);
}

export const INTERNAL_OUTPUT_WITHHELD = "本次答复包含内部运行信息，已隐藏。";

/** Never turn a contaminated terminal answer into a seemingly valid excerpt. */
export function publicDeliveryText(value: string): string {
  return isInternalEvidenceMarkupCandidate(value) ? INTERNAL_OUTPUT_WITHHELD : value;
}

/** Cumulative stream projection; incomplete reserved markers wait for more text. */
export function publicAssistantContent(content: string): string {
  let result = content;
  const openings = ["<runtime_evidence_record", "<current_turn_state"];
  for (const open of openings) {
    const close = `</${open.slice(1)}>`;
    for (;;) {
      const start = result.toLowerCase().indexOf(open);
      if (start < 0) break;
      const end = result.toLowerCase().indexOf(close, start + open.length);
      result = result.slice(0, start) + (end < 0 ? "" : result.slice(end + close.length));
      if (end < 0) break;
    }
  }
  // Untagged Runtime JSON and provider framing are also inadmissible. Do not
  // publish their payload while waiting for the candidate repair turn.
  if (isInternalEvidenceMarkupCandidate(result)) return "";
  const controls = ["<|begin_of_sentence|>", "<｜begin▁of▁sentence｜>"];
  for (const control of controls) result = result.split(control).join("");
  for (const marker of [...openings, ...controls, "<work_product_progress", "<think", "</think", '"schema"']) {
    for (let length = Math.min(marker.length - 1, result.length); length > 0; length--) {
      if (result.slice(-length).toLowerCase() === marker.slice(0, length).toLowerCase()) {
        result = result.slice(0, -length);
        break;
      }
    }
  }
  // A schema key split over deltas may already be complete, with its value
  // still arriving. Withhold that suffix until it is known to be ordinary JSON.
  return result.replace(/"schema"\s*(?::\s*(?:"(?:agentloop\.)?[^"\n]*)?)?$/i, "");
}
