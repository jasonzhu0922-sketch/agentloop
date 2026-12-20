import { baseOperationAvailable } from "../planning/capability-catalog.ts";
import type { PlanningCapability, PlanningToolSummary } from "../planning/contracts.ts";
import type { RuntimeCapabilitySnapshot } from "../runtime/capability-snapshot.ts";

/** Purpose-only discovery view of the registered operation. Parameters and
 * conditional requirements belong to its schema, never a parallel summary. */
export function toolPurpose(description: string): string {
  const paragraph = description.trim().split(/\n\s*\n/u)[0] ?? "";
  const sentence = paragraph.match(/^.*?[.!。](?:\s|$)/u)?.[0].trim() ?? paragraph;
  return sentence.length <= 240 ? sentence : sentence.slice(0, 239) + "…";
}

/** An operation may be usable without a Plan selection and still require
 * a concrete input or a direct invocation grant at execution time. */
export function baseOperationView(tools: readonly PlanningToolSummary[], readOnly: boolean) {
  return tools.filter(tool => baseOperationAvailable(tool, readOnly)).map(tool => ({
    purpose: toolPurpose(tool.description), effect: tool.effect,
    ...(tool.capabilities?.some(c => c.id === "skill_local_script_execution")
      ? { constraint: "Named-action-only Skill scopes can restrict direct commands." } : {}),
  }));
}

/** Plan and Recovery share a single capability list. Keep only operation
 * details that distinguish implementations or constrain the choice. */
export function planningCapabilityView(capabilities: readonly PlanningCapability[], tools: readonly PlanningToolSummary[], readOnly: boolean) {
  return capabilities.map(capability => {
    const implementations = tools.filter(tool => tool.capabilities?.some(item => item.id === capability.id));
    const base = implementations.filter(tool => baseOperationAvailable(tool, readOnly));
    const allBase = base.length > 0 && base.length === implementations.length;
    const operations = implementations.flatMap(tool => {
      const declaration = tool.capabilities!.find(item => item.id === capability.id)!;
      const purpose = declaration.description && declaration.description !== capability.description
        ? toolPurpose(declaration.description) : undefined;
      const source = tool.source?.id;
      const operation = tool.source?.toolName;
      const requiredInputs = base.includes(tool) ? undefined : tool.requiredInputs;
      const availableWithoutSelection = !allBase && base.includes(tool);
      if (!purpose && !source && !requiredInputs?.length && !availableWithoutSelection) return [];
      return [{ purpose, source, operation, requiredInputs,
        ...(availableWithoutSelection ? { availableWithoutSelection: true } : {}) }];
    });
    return { ...capability, ...(allBase ? { availableWithoutSelection: true } : {}),
      ...(operations.length ? { operations } : {}) };
  });
}

export function toolCatalogView(tool: PlanningToolSummary) {
  return { name: tool.name, description: toolPurpose(tool.description),
    ...(tool.requiredInputs?.length ? { requiredInputs: tool.requiredInputs } : {}),
    ...(tool.effect === undefined ? {} : { effect: tool.effect }),
    ...(tool.dangerous === undefined ? {} : { dangerous: tool.dangerous }),
    ...(tool.source === undefined ? {} : { source: tool.source }),
    ...(tool.capabilities === undefined ? {} : { capabilities: tool.capabilities.map(({ id, category, label }) => ({ id, category, ...(label === undefined ? {} : { label }) })) }),
  };
}

/** Resolver needs purpose and user-facing names. Runtime invocation aliases,
 * parameter prerequisites and capability IDs belong to method selection. */
export function resolverToolView(tool: PlanningToolSummary, userTexts: readonly string[]) {
  const { source, description, effect, dangerous } = toolCatalogView(tool);
  // An internal registration name is not a user-facing operation name.
  const name = source?.toolName ?? (userTexts.some(text => text.includes(tool.name)) ? tool.name : undefined);
  return { name, description, effect, dangerous, source };
}

/** Resolver already receives operation purposes from the authorized tools.
 * Inventories establish scope and host state only. The frozen document stays
 * available to answer inventory questions and for independent assessment. */
export function capabilityInventoryView(snapshot: RuntimeCapabilitySnapshot) {
  return { scope: snapshot.scope, capturedAt: snapshot.capturedAt,
    sources: snapshot.sources.map(({ label, transport, state, unavailableReason }) =>
      ({ label, transport, state, unavailableReason })),
  };
}
