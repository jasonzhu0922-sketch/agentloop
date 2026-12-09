import { AppError } from "../shared/errors.ts";

/** Safe, bounded diagnostics, independent of domain policy or command text. */
export interface ToolInvocationDiagnostic {
  readonly code: string;
  readonly phase: "prepare" | "policy" | "preflight" | "launch";
  readonly toolName?: string;
  readonly operationToolName?: string;
  readonly field?: string;
  readonly binding?: {
    readonly state: "active" | "inactive" | "unbound" | "changed";
    readonly skillId?: string;
    readonly packageHash?: string;
    readonly executorId?: string;
    readonly actionId?: string;
    readonly activationId?: string;
    readonly contentHash?: string;
  };
  readonly candidates?: readonly {
    readonly toolName: string;
    readonly skillId?: string;
    readonly executorId?: string;
    readonly actionId?: string;
  }[];
}

// Plugins opt into this vocabulary, rather than passing arbitrary private details.
// Validate at runtime as a plugin may be JavaScript or return malformed data.
export function boundedInvocationDiagnostic(value: ToolInvocationDiagnostic): ToolInvocationDiagnostic {
  const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const id = (value: unknown): string | undefined => typeof value === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/u.test(value) ? value : undefined;
  const root = record(value);
  const identity = (value: Record<string, unknown>) => Object.fromEntries(["skillId", "executorId", "actionId"].flatMap(key => {
    const item = id(value[key]); return item === undefined ? [] : [[key, item]];
  }));
  const binding = record(root.binding);
  return {
    code: id(root.code) ?? "tool_policy_denied",
    phase: root.phase === "prepare" || root.phase === "preflight" || root.phase === "launch" ? root.phase : "policy",
    ...(id(root.toolName) === undefined ? {} : { toolName: id(root.toolName) }),
    ...(id(root.operationToolName) === undefined ? {} : { operationToolName: id(root.operationToolName) }),
    ...(typeof root.field === "string" && /^\/(?:[A-Za-z0-9_~.-]+\/?)*$/u.test(root.field) && root.field.length <= 160 ? { field: root.field } : {}),
    ...(root.binding === undefined ? {} : { binding: {
      state: binding.state === "active" || binding.state === "inactive" || binding.state === "changed" ? binding.state : "unbound",
      ...identity(binding),
      ...(id(binding.activationId) === undefined ? {} : { activationId: id(binding.activationId) }),
      ...(id(binding.contentHash) === undefined ? {} : { contentHash: id(binding.contentHash) }),
      ...(typeof binding.packageHash === "string" && /^[a-f0-9]{64}$/u.test(binding.packageHash) ? { packageHash: binding.packageHash } : {}),
    } }),
    ...(Array.isArray(root.candidates) ? { candidates: root.candidates.slice(0, 8).flatMap(candidate => {
      const item = record(candidate), toolName = id(item.toolName);
      return toolName === undefined ? [] : [{ toolName, ...identity(item) }];
    }) } : {}),
  };
}

export const notStartedReceipt = Object.freeze({ schema: "agentloop.commandExecutionReceipt/v1",
  startState: "not_started", completionState: "not_started", effectScope: "none" });

export function preEffectReceipt(operationToolName?: string): typeof notStartedReceipt | {
  readonly schema: "agentloop.toolExecutionReceipt/v1"; readonly startState: "not_started"; readonly completionState: "not_started"; readonly effectScope: "none";
} {
  return operationToolName === "computer_run_command" ? notStartedReceipt : { ...notStartedReceipt, schema: "agentloop.toolExecutionReceipt/v1" };
}

export function invocationDenied(message: string, diagnostic: ToolInvocationDiagnostic, errorCode: "FORBIDDEN" | "TOOL_POLICY_DENIED" = "TOOL_POLICY_DENIED"): AppError {
  return new AppError(errorCode, message, 403, {
    policyCode: diagnostic.code, invocationDiagnostic: boundedInvocationDiagnostic(diagnostic), executionReceipt: preEffectReceipt(diagnostic.operationToolName ?? diagnostic.toolName),
  });
}
