import type { ConversationTurnResolution, ConversationWorkingSet, RequiredCapabilityReference } from "../planning/contracts.ts";
import { planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { canonicalArtifactFormatFamily } from "../shared/artifact-format.ts";
import type { ConversationTaskIntent } from "./task-intent.ts";
import { unresolvedFormatSlots } from "./conversation-task-intent.ts";

export const RESOLVER_METHODS_SCHEMA = {
  type: "array", maxItems: 32, default: [],
  description: "Default []: Planner chooses the means. Output formats belong only in deliverables, including formats matching catalog names. List a method only when the user requires that specific Skill, service or tool even when absent from the catalog.",
  items: {
    type: "object", additionalProperties: false, required: ["kind", "reference"],
    properties: {
      kind: { type: "string", enum: ["skill", "tool_source", "tool"],
        description: "Use the user's category regardless of the catalog. A named MCP server or service is tool_source, a specific operation is tool, and a Skill workflow is skill." },
      reference: { type: "string", minLength: 1, maxLength: 200,
        description: "Exact name from the user's instruction or a retained requirement of the selected prior goal." },
    },
  },
} as const;

export const METHOD_ROLE_CONFLICT = "METHOD_ROLE_CONFLICT";
const method = RESOLVER_METHODS_SCHEMA.items;
const instructionQuote = { type: "string", minLength: 1, maxLength: 500,
  description: "Exact user clause choosing this method by name, excluding the output specification." } as const;

/** A second decision is needed only when the same name was assigned both roles. */
export const METHOD_CONFIRMATION_SCHEMA = {
  ...method, required: [...method.required, "instructionQuote"],
  properties: { instructionQuote, ...method.properties },
} as const;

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

/** A quote belongs to the proposal only. Neither the catalog nor the generated
 * goal can establish user instructions. Keep original indices for repair. */
export function methodGroundingDiagnostics(
  entries: readonly RequiredCapabilityReference[],
  task: ConversationTaskIntent | undefined, userTexts: readonly string[], prior: readonly RequiredCapabilityReference[],
  confirmations: readonly Readonly<Record<string, unknown>>[] = [],
  proposal?: unknown,
  history?: ReturnType<typeof priorMethodAuthority>,
): PlanDiagnostic[] {
  const formats = deliveryFormats(task);
  const diagnostics: PlanDiagnostic[] = [];
  for (const [index, entry] of entries.entries()) {
    const { kind, reference } = entry;
    if (prior.some(item => item.kind === kind && item.reference === reference)) continue;
    const slots = unresolvedFormatSlots(proposal, reference);
    const disputed = history?.disputed.some(item => item.reference === reference);
    const evidence = disputed && history?.input ? [...userTexts, history.input] : userTexts;
    const overlap = disputed || slots.length > 0 || formats.has(canonicalArtifactFormatFamily(reference))
      || entries.some(other => other.reference === reference && other.kind !== kind);
    let expected: string | undefined;
    const named = evidence.some(text => text.includes(reference));
    if (!named) {
      expected = "requiredCapabilityReferences must be named in current user input, an accepted HIL answer, or the selected prior goal's already-grounded requirements. A catalog entry or an unrelated prior goal cannot establish a required method.";
    } else if (overlap) {
      const quote = confirmations.find(item => item.kind === kind && item.reference === reference)?.instructionQuote;
      if (typeof quote !== "string" || quote.length > instructionQuote.maxLength || !quote.includes(reference)
        || !/[\p{L}\p{N}]/u.test(quote.replaceAll(reference, "")) || !evidence.some(text => text.includes(quote))) {
        expected = "The name has competing roles. Remove any method the user did not independently require, retaining the deliverable. For each mandated method quote the exact instruction selecting it in instructionQuote.";
        // The shape validator already owns incomplete file entries.
        if (task) for (const slot of slots) {
          const issue = planDiagnosticAt(["taskIntent", "deliverables", slot], task.deliverables[slot],
            "Reconsider this file together with the method. Put an explicitly requested encoding in format. Preserve its purpose and quantity.");
          if (!diagnostics.some(d => d.pointer === issue.pointer)) diagnostics.push(issue);
        }
      }
    }
    if (expected) diagnostics.push({
      ...planDiagnosticAt(["requiredCapabilityReferences", index], entry, expected),
      ...(named && overlap ? { code: METHOD_ROLE_CONFLICT } : {}), removable: true,
    });
  }
  return diagnostics;
}
