import { inspectToolOutput } from "./tool-output-protocol.ts";

export type ToolInvocationStatus = "completed" | "failed" | "rejected";
export type ToolOperationStatus = "succeeded" | "failed" | "unknown";

export interface ToolOperationOutcome {
  readonly status: ToolOperationStatus;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly reason?: "nonzero_exit_code" | "terminated_by_signal" | "missing_exit_status" | "timed_out" | "cancelled" | "mcp_tool_error" | "declared_tool_failure" | "invalid_tool_output";
}

/**
 * A Tool may return normally while the operation it invoked failed. Command
 * adapters expose that distinction as a top-level exitCode instead of
 * throwing, which preserves stdout/stderr and file-change diagnostics for the
 * next turn. This classifier keeps that neutral result shape authoritative at
 * Runtime boundaries.
 */
export function classifyToolOperationOutcome(value: unknown): ToolOperationOutcome {
  const record = operationRecord(value);
  // MCP transport completion and tool-operation success are independent.
  // Only the protocol-owned envelope establishes this flag; nested business
  // rows and arbitrary objects containing isError are not operation outcomes.
  if (record?.schema === "agentloop.mcpToolResult/v1" && record.isError === true) {
    return { status: "failed", reason: "mcp_tool_error" };
  }
  const declared = inspectToolOutput(record);
  const execution = classifyCommandOutcome(record);
  if (execution.status === "failed") return execution;
  // A malformed declaration is not proof that the operation failed or never
  // happened. Keep an independent executor outcome; otherwise remain unknown.
  if (declared.kind === "invalid") return record !== undefined && "exitCode" in record
    ? execution : { status: "unknown" };
  if (declared.kind === "valid" && declared.output.operation.status === "failed")
    return { ...execution, status: "failed", reason: "declared_tool_failure" };
  if (execution.status === "unknown") return execution;
  return { ...execution, status: declared.kind === "valid" ? declared.output.operation.status : execution.status };
}

function classifyCommandOutcome(record: Record<string, unknown> | undefined): ToolOperationOutcome {
  if (record === undefined || !("exitCode" in record)) return { status: "succeeded" };
  const exitCode = record.exitCode;
  const signal = typeof record.signal === "string" || record.signal === null
    ? record.signal
    : undefined;
  if (record.timedOut === true || record.cancelled === true) return {
    status: "failed",
    ...(typeof exitCode === "number" || exitCode === null ? { exitCode } : {}),
    ...(signal === undefined ? {} : { signal }),
    reason: record.timedOut === true ? "timed_out" : "cancelled",
  };
  if (exitCode === 0) {
    return {
      status: "succeeded",
      exitCode,
      ...(signal === undefined ? {} : { signal }),
    };
  }
  if (typeof exitCode === "number") {
    return {
      status: "failed",
      exitCode,
      ...(signal === undefined ? {} : { signal }),
      reason: "nonzero_exit_code",
    };
  }
  if (exitCode === null && typeof signal === "string" && signal.length > 0) {
    return { status: "failed", exitCode, signal, reason: "terminated_by_signal" };
  }
  return {
    status: "unknown",
    ...(exitCode === null ? { exitCode } : {}),
    ...(signal === undefined ? {} : { signal }),
    reason: "missing_exit_status",
  };
}

export function toolOperationFailureCode(value: unknown): string | undefined {
  return classifyToolOperationOutcome(value).status === "failed"
    ? "TOOL_OPERATION_FAILED"
    : undefined;
}

function operationRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
