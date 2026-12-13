import type { RuntimeStepEvidenceState } from "./tool-progress-policy.ts";
import { projectResultValue } from "./result-value-projection.ts";

/** Shared by canonical and legacy prompt frames. Authentication failures remain
 * failures; arbitrary producer content must not become fixed prompt authority. */
export function projectEvidenceDecisionForPrompt(decision: NonNullable<RuntimeStepEvidenceState["evidenceDecision"]>) {
  return { ...decision, diagnostics: decision.diagnostics.map(diagnostic => ({ ...diagnostic,
    ...(diagnostic.observation === undefined ? {} : {
      observation: projectResultValue(diagnostic.observation, {
        pointer: "/computationObservation", resultRef: diagnostic.resultRef,
      }) as Readonly<Record<string, unknown>>,
    }),
  })) };
}
