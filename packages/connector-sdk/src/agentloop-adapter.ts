import { createHash } from "node:crypto";
import type {
  CanonicalConnectorEvidence,
  ConnectorCapabilityDefinition,
  ConnectorExecutionContext,
  ConnectorInstance,
  ConnectorOperation,
  ConnectorProjection,
} from "./types.ts";
import type {
  RuntimeTool,
  ToolCapability,
  ToolSourceDescriptor,
} from "@zhujun/agentloop";

export interface PlanningCapabilityProjection {
  readonly id: string;
  readonly category: string;
  readonly label: string;
  readonly description: string;
  readonly sourceIds: readonly string[];
  readonly produces: readonly string[];
  readonly sourceKinds: readonly string[];
  readonly sideEffect: "none" | "workspace_write" | "external_read" | "external_write";
  readonly risk: "low" | "medium" | "high";
}

export function connectorSourceDescriptor(
  instance: ConnectorInstance,
): ToolSourceDescriptor {
  const manifest = instance.definition.manifest;
  return {
    id: `connector.${manifest.key}.${instance.connection.id}`,
    displayName: manifest.displayName,
    transport: "connector",
    aliases: [...new Set([manifest.key, manifest.displayName, ...(manifest.aliases ?? []),
      instance.connection.id, instance.connection.displayName].filter((name): name is string =>
      typeof name === "string" && name.trim().length > 0).map((name) => name.trim()))],
  };
}

export function connectorPlanningCapabilities(
  instance: ConnectorInstance,
): readonly PlanningCapabilityProjection[] {
  const sourceId = `connector.${instance.definition.manifest.key}.${instance.connection.id}`;
  const selected = new Set(instance.operations.map(operation => operation.capabilityId));
  return instance.definition.capabilities.filter(capability => selected.has(capability.id)).map((capability) => ({
    id: capability.id,
    category: capability.category,
    label: capability.label,
    description: capability.description,
    sourceIds: [sourceId],
    produces: capability.producesEvidenceKinds ?? [],
    sourceKinds: capability.sourceKinds ?? [],
    sideEffect: capability.category === "write" ? "external_write" : "external_read",
    risk: capability.risk,
  }));
}

export function connectorOperationTools(
  instance: ConnectorInstance,
  context: ConnectorExecutionContext,
): readonly RuntimeTool[] {
  const source = connectorSourceDescriptor(instance);
  return instance.operations.map((operation) => ({
    name: operationToolName(instance, operation),
    capabilities: [operationCapability(instance, operation)],
    description: operationDescription(instance.definition.capabilities, operation),
    source,
    inputSchema: operation.inputSchema,
    effect: operation.mode,
    executionMode: operation.executionMode,
    replaySafe: operation.replaySafe,
    timeoutMs: operation.timeoutMs,
    parse(input: unknown): unknown {
      return input;
    },
    async execute(_toolContext, input: unknown): Promise<unknown> {
      const result = await instance.execute(operation.id, input, context);
      if (result.operationId !== operation.id) throw new Error("Connector returned a result for a different operation");
      const evidence = instance.mapEvidence(result, context);
      return {
        ...result,
        evidence,
        evidenceReceipt: connectorEvidenceReceipt(instance, operation, evidence),
      };
    },
  }));
}

function operationCapability(instance: ConnectorInstance, operation: ConnectorOperation): ToolCapability {
  const capability = instance.definition.capabilities.find(item => item.id === operation.capabilityId);
  if (!capability) throw new TypeError(`Connector operation ${operation.id} has no declared capability definition`);
  return { id: capability.id, category: capability.category, label: capability.label, description: capability.description,
    producesEvidenceKinds: capability.producesEvidenceKinds, sourceKinds: capability.sourceKinds };
}

/** Same neutral receipt boundary as MCP. Inventory alone is not proof: only
 * operation-bound, returned evidence may contribute declared semantic kinds. */
function connectorEvidenceReceipt(
  instance: ConnectorInstance,
  operation: ConnectorOperation,
  evidence: readonly CanonicalConnectorEvidence[],
) {
  const declared = new Set(instance.definition.capabilities
    .find((capability) => capability.id === operation.capabilityId)?.producesEvidenceKinds ?? []);
  for (const item of evidence) {
    if (item.schema !== "agentloop.connectorEvidence/v1"
      || item.connectorKey !== instance.definition.manifest.key
      || item.connectionId !== instance.connection.id || item.operationId !== operation.id) {
      throw new Error("Connector evidence does not match the executing connection and operation");
    }
  }
  const caveats = [...new Set(evidence.flatMap((item) => item.caveats))];
  const satisfied = [...new Set(evidence.flatMap((item) => item.facts.length === 0 ? [] : item.evidenceKinds))]
    .filter((kind) => declared.has(kind) && kind !== "explicit_caveats");
  return {
    schema: "agentloop.toolEvidenceReceipt/v1",
    sourceType: "connector",
    receiptId: createHash("sha256").update(JSON.stringify([
      instance.definition.manifest.key, instance.connection.id, operation.id, evidence,
    ])).digest("hex"),
    sourceRefs: evidence.flatMap((item) => item.sourceRefs),
    facts: evidence.flatMap((item) => item.facts),
    caveats,
    evidenceKinds: {
      satisfied,
      caveated: caveats.length > 0 && declared.has("explicit_caveats") ? ["explicit_caveats"] : [],
      failed: [],
    },
  };
}

function safeIdentifier(value: string): string {
  return value.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "connection";
}

function operationToolName(instance: ConnectorInstance, operation: ConnectorOperation): string {
  const key = instance.definition.manifest.key;
  // Provider function names have a 64-character limit. Full Connection IDs
  // belong in source metadata, not the wire identifier. Hash the complete tuple
  // so truncation/normalization cannot merge different connections or actions.
  const identity = JSON.stringify([key, instance.connection.id, operation.id]);
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 20);
  return `connector_${safeIdentifier(key).slice(0, 16)}_${safeIdentifier(operation.id).slice(0, 16)}_${digest}`;
}

function operationDescription(
  capabilities: readonly ConnectorCapabilityDefinition[],
  operation: ConnectorOperation,
): string {
  const capability = capabilities.find((item) => item.id === operation.capabilityId);
  const prefix = capability === undefined ? operation.id : capability.description;
  return `${prefix} (Connector operation: ${operation.id})`;
}
