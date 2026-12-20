import type { McpServerRegistration } from "./mcp-loader.ts";
import type { ToolCapability } from "../tools/tool-registry.ts";

/** One-time migration only. Runtime parsers reject the retired source-level
 * shape. Bindings must name exact operations and capabilities explicitly. */
export function migrateOperationCapabilities<T extends object>(server: T, bindings: readonly { readonly toolName: string; readonly capabilityIds: readonly string[] }[] | undefined): Omit<T, "capabilities"> & { readonly operationCapabilities?: McpServerRegistration["operationCapabilities"] } {
  const legacy = server as T & { capabilities: readonly ToolCapability[]; operationCapabilities?: McpServerRegistration["operationCapabilities"] };
  if (!Object.hasOwn(server, 'capabilities')) return server;
  if (legacy.operationCapabilities !== undefined || !Array.isArray(legacy.capabilities)) throw new Error('Ambiguous legacy operation capability migration');
  if (!Array.isArray(bindings)) throw new Error('Explicit operation bindings required for migration');
  const definitions = new Map(legacy.capabilities.map(capability => [capability.id, capability]));
  const used = new Set(), names = new Set();
  const operations = bindings.map(binding => {
    if (typeof binding.toolName !== 'string' || !binding.toolName.trim() || names.has(binding.toolName)
      || !Array.isArray(binding.capabilityIds) || binding.capabilityIds.length === 0) throw new Error('Invalid or duplicate explicit operation binding');
    names.add(binding.toolName);
    const capabilities = binding.capabilityIds.map(id => {
      const definition = definitions.get(id);
      if (!definition) throw new Error('Migration references an undeclared capability');
      used.add(id); return definition;
    });
    if (new Set(binding.capabilityIds).size !== binding.capabilityIds.length) throw new Error('Duplicate operation capability');
    return { toolName: binding.toolName, capabilities };
  });
  if ([...definitions.keys()].some(id => !used.has(id))) throw new Error('Migration would discard an unbound legacy capability');
  const { capabilities: _retired, ...current } = legacy;
  return { ...current, operationCapabilities: operations };
}

