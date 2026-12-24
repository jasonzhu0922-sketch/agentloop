import type { RuntimeEvent } from "./contracts.ts";
import type { FirstDecision, FirstMethodDraft } from "./first-decision.ts";
import { checkMethods, selectionSchema, type MethodSelection } from "../planning/method-selection.ts";
import type { WorkPolicy } from "./work-policy.ts";
import { AppError } from "../shared/errors.ts";
import { readPlanDiagnostics } from "../planning/plan-diagnostics.ts";

type Pending = Pick<FirstDecision, "requestId" | "methods" | "stoppedMethods">;
const schema = "agentloop.firstDecision/v2";

/** Native request telemetry retains identity, not response bodies. Save just
 * the unadmitted decision, excluding provider diagnostics and reasoning. */
export function openingCheckpoint(opening: FirstDecision | undefined, basis: string) {
  if (!opening?.requestId || !(opening.methods || opening.stoppedMethods || opening.candidate)) return undefined;
  return { schema, basis, requestId: opening.requestId, methods: opening.methods, stoppedMethods: opening.stoppedMethods,
    ...(opening.candidate ? { output: opening.candidate.content } : {}) };
}

export function resumeOpening(events: readonly RuntimeEvent[], basis: string, policy: WorkPolicy): FirstDecision | undefined {
  const last = events.findLast(event => event.type === "conversation.turn.resolved" || event.type === "plan.admitted");
  const saved = last?.type === "conversation.turn.resolved"
    ? last.data.privatePlanDraft as ReturnType<typeof openingCheckpoint> : undefined;
  if (!saved) return;
  if (saved.schema !== schema) throw new AppError("PLANNING_ERROR", "Uncommitted first decision protocol is retired", 409,
    { initialPlanningTechnicalFailure: true, reason: "retired_first_decision" });
  if (saved.basis !== basis || !events.some(event => event.type === "model.request.completed"
    && event.data.requestId === saved.requestId && event.data.purpose === "first_decision")) return;
  const base = { requestId: saved.requestId, resolutionInput: {} };
  if (policy.allowFirstAnswer && typeof saved.output === "string" && saved.output.trim())
    return { ...base, candidate: { content: saved.output, toolCalls: [], finishReason: "stop" } };
  if (!policy.allowFirstMethods) return;
  // Availability and explicit requirements are checked again by method selection.
  if (saved.stoppedMethods) return { ...base, stoppedMethods: saved.stoppedMethods };
  if (saved.methods) return { ...base, methods: selectionSchema.parse(saved.methods) };
}

export function resumeOpeningCorrection(events: readonly RuntimeEvent[], basis: string, catalog: MethodSelection):
  { requestId?: string; correction?: FirstMethodDraft; pending?: Pending; stopped?: "no_progress" | "correction_budget" } {
  const last = events.findLast(event => ["conversation.turn.resolved", "conversation.turn.resolution_rejected"].includes(event.type));
  if (last?.type !== "conversation.turn.resolution_rejected") return {};
  const saved = last.data.privatePlanDraft as { correction?: FirstMethodDraft; pending?: Pending } | undefined;
  if (saved?.correction && (!saved.correction.resolutionInput || typeof saved.correction.resolutionInput !== "object" || Array.isArray(saved.correction.resolutionInput)))
    throw new AppError("PLANNING_ERROR", "Uncommitted first decision correction protocol is retired", 409,
      { initialPlanningTechnicalFailure: true, reason: "retired_first_decision" });
  if (last.data.resolverBasis !== basis) return {};
  if (!saved?.correction) return { pending: saved?.pending };
  const draft = saved.correction;
  // Invalid IDs are intentionally absent from the sanitized candidate. Keep
  // their decision open even when the remaining IDs would validate alone.
  const issues = readPlanDiagnostics({ planDiagnostics: draft.diagnostics });
  if (!issues?.length || typeof last.data.requestId !== "string" || !Number.isSafeInteger(draft.revision)
    || issues.some(d => d.allowedPaths.some(path => path !== "skillIds" && path !== "capabilityIds"))) return {};
  const checked = checkMethods(draft.candidate, catalog);
  if (checked.diagnostics.some(d => !d.allowedPaths.length || d.allowedPaths.some(path =>
    !issues.some(previous => previous.allowedPaths.includes(path))))) return {};
  const stopped = last.data.reason;
  return { requestId: last.data.requestId, correction: { ...draft, diagnostics: issues },
    ...(stopped === "no_progress" || stopped === "correction_budget" ? { stopped } : {}) };
}
