import type { ConversationTurnResolution, ConversationWorkingSet, RequiredCapabilityReference } from "../planning/contracts.ts";
import { planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { canonicalArtifactFormatFamily } from "../shared/artifact-format.ts";
import type { ConversationTaskIntent } from "./task-intent.ts";
import { mentionsDeliveryEncoding, unresolvedFormatSlots } from "./conversation-task-intent.ts";

import { METHOD_ROLE_CONFLICT, UNGROUNDED_METHOD, instructionQuote } from "./method-references.ts";
export { METHOD_ROLE_CONFLICT, RESOLVER_METHODS_SCHEMA, METHOD_CONFIRMATION_SCHEMA } from "./method-references.ts";

function deliveryFormats(task?: ConversationTaskIntent) {
  return new Set(task?.deliverables.flatMap(output => output.surface === "workspace_artifact"
    ? [output.format, output.recommendedFormat].flatMap(value => value ? [canonicalArtifactFormatFamily(value)] : [])
    : []));
}

/** An availability failure is not proof of an incorrect requirement.
 * Only ambiguous roles with inspectable original user evidence need a
 * new decision. All other established requirements remain authoritative. */
export function priorMethodAuthority(workset: ConversationWorkingSet | undefined, runId: string | undefined,
  target: ConversationTurnResolution | undefined) {
  const prior = target?.requiredCapabilityReferences ?? [];
  const input = workset?.priorRuns?.find(item => item.runId === runId)?.input;
  const formats = deliveryFormats(target?.taskIntent);
  const unavailable = workset?.failedBoundaries?.some(item => item.runId === runId
    && (item.code === "CAPABILITY_UNAVAILABLE" || item.reasonCode === "CAPABILITY_UNAVAILABLE"));
  const disputed = prior.filter(item => unavailable && input?.includes(item.reference)
    && formats.has(canonicalArtifactFormatFamily(item.reference)));
  return { retained: prior.filter(item => !disputed.includes(item)), disputed, input };
}

/** Resolver decides whether a quote mandates a method. The delivery owner
 * checks whether the same hard format still has evidence outside that quote.
 * A suggested encoding consumes no user instruction. */
function overlappingFormats(task: ConversationTaskIntent, texts: readonly string[], quote: string, reference: string, proposal?: unknown) {
  const source = texts.findIndex(text => text.includes(quote));
  const remaining = texts.map((text, i) => i === source ? text.replace(quote, " ") : text);
  const family = canonicalArtifactFormatFamily(reference);
  return task.deliverables.flatMap((item, index) => item.format && canonicalArtifactFormatFamily(item.format) === family
    && !remaining.some(text => mentionsDeliveryEncoding(text, family)) ? [index] : []);
}

/** A quote belongs to the proposal only. Neither the catalog nor the generated
 * goal can establish user instructions. Keep original indices for repair. */
export function methodGroundingDiagnostics(
  entries: readonly RequiredCapabilityReference[],
  task: ConversationTaskIntent | undefined, userTexts: readonly string[], prior: readonly RequiredCapabilityReference[],
  claims: readonly Readonly<Record<string, unknown>>[] = [],
  proposal?: unknown,
  history?: ReturnType<typeof priorMethodAuthority>,
  purpose: "first_decision" | "conversation" = "conversation",
): PlanDiagnostic[] {
  const confirmations = claims.filter(item => typeof item?.instructionQuote === "string");
  const formats = deliveryFormats(task);
  const diagnostics: PlanDiagnostic[] = [];
  for (const [index, entry] of entries.entries()) {
    const { kind, reference } = entry;
    if (prior.some(item => item.kind === kind && item.reference === reference)) continue;
    const slots = unresolvedFormatSlots(proposal, reference);
    const disputed = history?.disputed.some(item => item.reference === reference);
    const evidence = disputed && history?.input ? [...userTexts, history.input] : userTexts;
    const formatConflict = disputed || slots.length > 0 || formats.has(canonicalArtifactFormatFamily(reference));
    const overlap = formatConflict || entries.some(other => other.reference === reference && other.kind !== kind);
    // An opening combines user mandates and autonomous selections. Only the
    // former need independent user evidence, regardless of catalog membership.
    const needsQuote = overlap || purpose === "first_decision";
    let expected: string | undefined;
    const named = evidence.some(text => text.includes(reference));
    if (!named) {
      diagnostics.push({
        ...planDiagnosticAt(["requiredCapabilityReferences", index], entry,
          "requiredCapabilityReferences must be user-named. Remove this whole entry: its name has no user or inherited basis. Planner can still choose an authorized method."),
        code: UNGROUNDED_METHOD, removable: true,
      });
      continue;
    }
    if (!needsQuote && confirmations.some(item => item.kind === kind && item.reference === reference
        && !evidence.some(text => typeof item.instructionQuote === "string" && item.instructionQuote.includes(reference) && text.includes(item.instructionQuote)))) {
      expected = "Quote the exact user instruction that names this method.";
    } else if (needsQuote) {
      const quote = purpose === "first_decision" ? claims[index]?.instructionQuote
        : confirmations.find(item => item.kind === kind && item.reference === reference)?.instructionQuote;
      const quoted = typeof quote === "string" && quote.length <= instructionQuote.maxLength && quote.includes(reference)
        && /[\p{L}\p{N}]/u.test(quote.replaceAll(reference, "")) && evidence.some(text => text.includes(quote));
      const shared = formatConflict && task && quoted ? overlappingFormats(task, evidence, quote, reference, proposal) : [];
      if (!quoted || shared.length) {
        expected = !overlap
          ? "Remove this entry for a capability or category. Keep a specifically required identity with the exact instructionQuote, even if unavailable. Other decisions remain binding."
          : "The name has competing roles. Remove any method the user did not independently require, retaining the deliverable. For each mandated method quote the exact instruction selecting it in instructionQuote.";
        // Only reopen an already specified format when its sole evidence was claimed by the method.
        if (task) for (const slot of [...slots, ...shared]) {
          const issue = planDiagnosticAt(["taskIntent", "fileRequests", slot], task.deliverables[slot],
            "Keep the file, purpose and quantity. An explicit encoding needs user evidence outside the method quote. Use format=null when the encoding is open.");
          if (!diagnostics.some(d => d.pointer === issue.pointer)) diagnostics.push(issue);
        }
      }
    }
    if (expected) diagnostics.push({
      ...planDiagnosticAt(["requiredCapabilityReferences", index], entry, expected),
      ...(needsQuote ? { code: METHOD_ROLE_CONFLICT } : {}), removable: true,
    });
  }
  return diagnostics;
}
