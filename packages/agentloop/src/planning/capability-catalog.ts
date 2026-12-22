import type { PlanningCapability, PlanningToolSummary, RuntimeStepExecutionBinding } from "./contracts.ts";
import type { ToolCapability } from "../tools/tool-registry.ts";

export const CAPABILITY_DEFINITIONS: readonly PlanningCapability[] = [
  {
    id: "uploaded_source_read",
    category: "information_retrieval",
    label: "Read uploaded source",
    produces: ["source_summary", "explicit_caveats"],
    sourceKinds: ["uploaded_source"],
    sideEffect: "none",
    risk: "low",
    constraints: ["requires uploaded source grant"],
  },
  {
    id: "uploaded_source_materialization",
    category: "source_materialization",
    label: "Materialize uploaded source original",
    description: "Copy authorized immutable uploaded-source bytes into the current Runtime workspace for file-level processing.",
    produces: ["source_summary"],
    sourceKinds: ["uploaded_source", "workspace_file"],
    sideEffect: "workspace_write",
    risk: "low",
    constraints: ["requires a ready uploaded source grant and Runtime workspace"],
  },
  {
    id: "uploaded_table_extraction",
    category: "structured_extraction",
    label: "Extract uploaded table",
    produces: ["source_summary", "schema_summary", "record_counts", "structured_extraction_artifact", "explicit_caveats"],
    sourceKinds: ["uploaded_source"],
    sideEffect: "workspace_write",
    risk: "low",
    constraints: ["requires at least one authorized tabular uploaded source"],
  },
  {
    id: "visible_directory_read",
    category: "information_retrieval",
    label: "Read visible directory",
    produces: ["source_summary", "explicit_caveats"],
    sourceKinds: ["visible_directory"],
    sideEffect: "workspace_read",
    risk: "low",
    constraints: ["requires visible directory grant"],
  },
  {
    id: "visible_table_extraction",
    category: "structured_extraction",
    label: "Extract visible table",
    produces: ["source_summary", "schema_summary", "record_counts", "structured_extraction_artifact", "explicit_caveats"],
    sourceKinds: ["visible_directory"],
    sideEffect: "workspace_read",
    risk: "low",
    constraints: ["requires a visible-directory table source selected by Runtime tools"],
  },
  {
    id: "web_research",
    category: "information_retrieval",
    label: "Research web sources",
    produces: ["source_summary", "source_urls", "explicit_caveats"],
    sourceKinds: ["web"],
    sideEffect: "external_read",
    risk: "medium",
  },
  {
    id: "workspace_file_read",
    category: "information_retrieval",
    label: "Read workspace files",
    produces: ["source_summary", "explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_read",
    risk: "low",
  },
  {
    id: "workspace_structured_artifact_read",
    category: "structured_data",
    label: "Read structured workspace artifact",
    // This capability can inspect an extraction that was already produced by
    // another operation.  It cannot itself attest that an extraction happened:
    // a generic JSON read is not a source-bound extraction receipt.
    produces: ["source_summary", "schema_summary", "record_counts", "table_coverage", "explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_read",
    risk: "low",
    constraints: ["requires a durable structured artifact produced by an earlier step"],
  },
  {
    id: "workspace_artifact_write",
    category: "artifact_production",
    label: "Write workspace artifact",
    produces: ["artifact_path", "artifact_non_empty"],
    sourceKinds: ["workspace_file", "generated_artifact"],
    sideEffect: "workspace_write",
    risk: "medium",
  },
  {
    id: "runtime_result_json_materialization",
    category: "structured_extraction",
    label: "Materialize Runtime Result as JSON",
    description: "Write an authorized JSON Runtime Result into a hash-bound, Runtime-owned workspace extraction artifact.",
    produces: ["structured_extraction_artifact", "artifact_path", "artifact_non_empty"],
    sourceKinds: ["runtime_result"],
    sideEffect: "workspace_write",
    risk: "low",
    constraints: ["requires an authorized JSON Runtime Result from the current Plan step"],
  },
  {
    id: "workspace_table_computation",
    category: "structured_data",
    label: "Compute over version-bound table records",
    produces: ["source_summary", "schema_summary", "record_counts", "table_coverage", "explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_write",
    risk: "low",
    constraints: ["requires a committed table input and explicit selection when ambiguous"],
  },
  {
    id: "workspace_command_computation",
    category: "structured_data",
    label: "Compute over hash-bound workspace inputs",
    description: "Run a generic workspace command that emits a standard computation artifact bound to immutable input references.",
    produces: ["explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_write",
    risk: "medium",
    constraints: ["requires computer_run_command and immutable workspace input references"],
  },
  {
    id: "skill_local_script_execution",
    category: "skill_execution",
    label: "Execute selected Skill local script",
    description: "Run a selected Skill's bounded local query or analysis script without asserting that it creates a user-visible workspace artifact.",
    produces: ["explicit_caveats"],
    sourceKinds: [],
    sideEffect: "none",
    risk: "medium",
    constraints: ["requires computer_run_command and a selected Skill declaring executionProfiles: local_script"],
  },
  {
    id: "external_api_call",
    category: "external_integration",
    label: "Call external API capability",
    produces: ["source_summary", "explicit_caveats"],
    sourceKinds: ["web"],
    sideEffect: "external_read",
    risk: "medium",
    constraints: ["requires an authorized external API Tool"],
  },
  {
    id: "artifact_acceptance",
    category: "artifact_verification",
    label: "Record current artifact evidence",
    produces: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "explicit_caveats"],
    sourceKinds: ["generated_artifact"],
    sideEffect: "workspace_read",
    risk: "low",
  },
  {
    id: "skill_instruction_load",
    category: "skill_application",
    label: "Load selected Skill instructions",
    produces: [],
    sourceKinds: [],
    sideEffect: "workspace_read",
    risk: "low",
    constraints: ["requires selected Skill binding"],
  },
  {
    id: "custom_tool_call",
    category: "external_integration",
    label: "Use authorized custom tool",
    produces: ["explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_write",
    risk: "medium",
    constraints: ["requires an authorized custom Tool outside the core catalog"],
  },
  {
    id: "conversation_delivery",
    category: "conversation_delivery",
    label: "Deliver conversation answer",
    // Conversation delivery becomes durable only when TerminalCommitter writes
    // the RunOutcome.  It does not manufacture an artifact-style receipt
    // before assessment, which would create a second completion authority.
    produces: ["explicit_caveats"],
    sourceKinds: ["conversation_workset"],
    sideEffect: "none",
    risk: "low",
  },
];
/** Base access belongs to a registered operation, never to its capability ID.
 * A provider sharing a capability does not inherit the built-in scope. */
export function isBaseOperation(tool: Pick<PlanningToolSummary, "scopeRole" | "source">): boolean {
  return tool.scopeRole === "base" && tool.source === undefined;
}

/** Scope within the grant. Without a Step this describes only ambient use.
 * A broad catalog or optional implementation cannot establish a dependency. */
export function baseOperationAvailable(
  tool: Pick<PlanningToolSummary, "name" | "scopeRole" | "source" | "effect" | "capabilities">,
  readOnly: boolean, binding?: RuntimeStepExecutionBinding,
): boolean {
  return isBaseOperation(tool) && (!readOnly || tool.effect === "read" ||
    !!binding?.resolvedToolNames.includes(tool.name) && !!tool.capabilities?.some(c =>
      c.id !== "authorized_tool_use" && binding.requiredCapabilities.includes(c.id)));
}

// Outside the base set, external operations still require a method decision.
const infrastructure = new Set(CAPABILITY_DEFINITIONS
  .filter(definition => definition.category !== "external_integration"
    && definition.sideEffect !== "external_read" && definition.sideEffect !== "external_write")
  .map(definition => definition.id));
export function isMethodCapability(id: string): boolean {
  return id !== "authorized_tool_use" && !infrastructure.has(id);
}

/** Derive declaration metadata from the one semantic catalog; registration
 * alone chooses the capability IDs implemented by each concrete operation. */
export function builtinToolCapabilities(...ids: readonly string[]): readonly ToolCapability[] {
  return ids.map(id => {
    const definition = CAPABILITY_DEFINITIONS.find(item => item.id === id);
    if (!definition || !definition.category) throw new TypeError("Unknown built-in capability: " + id);
    return { id: definition.id, category: definition.category, label: definition.label,
      description: definition.description, producesEvidenceKinds: definition.produces, sourceKinds: definition.sourceKinds };
  });
}
