import type { PlanStep } from "../planning/contracts.ts";
import { baseOperationAvailable, isBaseOperation, isMethodCapability } from "../planning/capability-catalog.ts";
import type { RuntimeTool } from "../tools/tool-registry.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";

/** A fresh projection of current formal work and already-authorized operations.
 * It is not a grant, catalog owner, preference filter or replay decision.
 * Undeclared operations are omitted and reported through unknownOperations. */
export function executionToolScope(input: {
  readonly state: CanonicalRunState;
  readonly step: Pick<PlanStep, "executionBinding">;
  readonly tools: readonly Pick<RuntimeTool, "name" | "effect" | "capabilities" | "source" | "scopeRole" | "executionDelegate" | "skillActionIdentity">[];
  readonly hasSupplementalUploads?: boolean;
}) {
  const { state, step, tools } = input;
  const binding = step.executionBinding;
  const required = new Set(binding.requiredCapabilities);
  const fullCatalogExplicit = required.has("authorized_tool_use") && ![...required].some(isMethodCapability);
  const admitted = new Set(binding.resolvedToolNames);
  const fixed = binding.schema === "agentloop.stepExecutionBinding/v1";
  const targets = binding.targetIds.flatMap(id => state.targets[id] ? [state.targets[id]!] : []);
  const ownsFiles = targets.some(target => target.surface === "workspace_artifact");
  const readOnly = state.intent.turnResolution?.mode === "reply";
  const uploads = input.hasSupplementalUploads || !!binding.requiredUploadedSourceIds?.length
    || !fixed && state.intent.understanding.evidence.uploadedInput;
  const directories = !!binding.requiredVisibleDirectoryIds?.length;
  const excluded: { name: string; reason: string }[] = [];
  let unknownOperations = 0;
  const names = tools.filter(tool => {
    // ToolRegistry has already checked grant, activation, direct invocation and
    // exact input availability. Nothing here infers progress from a receipt.
    if (isBaseOperation(tool)) {
      if (baseOperationAvailable(tool, readOnly, binding)) return true;
      excluded.push({ name: tool.name, reason: "read_only_reply" });
      return false;
    }
    if (fullCatalogExplicit || admitted.has(tool.name)
      || tool.executionDelegate && admitted.has(tool.executionDelegate.name)) return true;
    if (tool.scopeRole === "delivery") {
      if (ownsFiles) return true;
      excluded.push({ name: tool.name, reason: "current_work_has_no_file_delivery" });
      return false;
    }
    if (tool.scopeRole && !tool.source && !tool.capabilities?.some(c => isMethodCapability(c.id))) return true;
    if (!fixed && tool.skillActionIdentity) return true;
    if (!tool.capabilities?.length) {
      unknownOperations++;
      excluded.push({ name: tool.name, reason: "operation_capabilities_undeclared" });
      return false;
    }
    // Only registered local input readers can follow an existing source
    // binding. An external provider must always be selected independently.
    if (!tool.source && tool.capabilities.some(c => !isMethodCapability(c.id)
      && (uploads && c.sourceKinds?.includes("uploaded_source")
        && (!fixed || input.hasSupplementalUploads)
        && (c.category !== "source_materialization" || !readOnly)
        || !fixed && directories && c.sourceKinds?.includes("visible_directory")))) return true;
    excluded.push({ name: tool.name, reason: "outside_admitted_method" });
    return false;
  }).map(tool => tool.name);
  return { names, excluded, unknownOperations, fullCatalogExplicit,
    basis: fixed ? "admitted_method_and_stage_controls" : "canonical_current_work_and_operation_declarations" };
}
