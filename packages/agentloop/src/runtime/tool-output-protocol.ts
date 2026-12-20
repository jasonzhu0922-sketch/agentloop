import type { RuntimeResultRef } from "./runtime-result.ts";
import type { ToolInvocationStatus, ToolOperationOutcome } from "./tool-operation-outcome.ts";
import { boundedResultReadDiagnostic, type ResultReadDiagnostic } from "../tools/result-read-diagnostic.ts";

/** Producer declarations describe this operation/content, never task acceptance.
 * Add to an existing payload as `toolOutput`; existing payload paths stay valid. */
export interface ToolOutput {
  readonly schema: "agentloop.toolOutput/v1";
  readonly operation: { readonly status: "succeeded" | "failed" | "unknown" };
  readonly content?: {
    readonly completeness: "complete" | "partial" | "unknown";
    /** Exact selection described by completeness; never the whole business goal.
     * Omitted scope means only this returned payload, not an entire source.
     * Opaque scopes are not comparable across tools unless their owner proves it. */
    readonly scope?: Readonly<Record<string, unknown>>;
  };
  readonly continuation?: {
    /** Advisory next-operation availability, not Run lifecycle or completion.
     * pending does not itself install polling, callbacks or a durable wait. */
    readonly state: "ready" | "pending" | "blocked";
    readonly actions: readonly ToolContinuationAction[];
  };
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly retry: "never" | "after_correction" | "same_request" | "unknown";
  };
  /** Namespaced domain data; opaque to the kernel, never grants authority. */
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface ToolContinuationAction {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** Runtime view of the existing Action/Result, not a new stored resource/id. */
export interface ToolReceipt {
  readonly schema: "agentloop.toolReceipt/v1";
  readonly invocation: { readonly toolCallId: string; readonly toolName: string; readonly status: ToolInvocationStatus };
  readonly operation: ToolOperationOutcome;
  readonly protocolStatus?: 'legacy' | 'valid' | 'invalid';
  readonly statusConflicts?: readonly string[];
  /** Runtime-owned existing Action facts; absent for untracked callers. */
  readonly execution?: {
    readonly actionId: string;
    readonly attempt: number;
    readonly fence: number;

  };
  readonly result?: { readonly ref: RuntimeResultRef; readonly sha256: string; readonly characters: number };
  readonly output?: ToolOutput;
  /** Existing safe read diagnostic, transported intact rather than reinterpreted. */
  readonly resultReadDiagnostic?: ResultReadDiagnostic;
  readonly protocolError?: string;
}

export type ToolOutputInspection =
  | { readonly kind: "legacy" }
  | { readonly kind: "valid"; readonly output: ToolOutput }
  | { readonly kind: "invalid"; readonly message: string };

const object = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const short = (v: unknown, n: number) => typeof v === "string" && v.length > 0 && v.length <= n;
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
function jsonValue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(item => jsonValue(item, depth + 1));
  return object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Object.values(value).every(item => jsonValue(item, depth + 1));
}

/** One typed declaration source. Never scan arbitrary rows, text or stdout. */
export function inspectToolOutput(value: unknown): ToolOutputInspection {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return { kind: "legacy" }; }
  }
  if (!object(value) || !Object.hasOwn(value, "toolOutput")) return { kind: "legacy" };
  const out = value.toolOutput;
  const invalid = (path: string): ToolOutputInspection => ({ kind: "invalid", message: `Invalid toolOutput at ${path}` });
  if (!jsonValue(out)) return invalid("JSON value");
  if (!object(out) || out.schema !== "agentloop.toolOutput/v1") return invalid("schema (expected agentloop.toolOutput/v1)");
  if (!keys(out, ["schema", "operation", "content", "continuation", "error", "extensions"])) return invalid("fields");
  if (!object(out.operation) || !keys(out.operation, ["status"]) || !["succeeded", "failed", "unknown"].includes(out.operation.status)) return invalid("operation.status");
  if (out.content !== undefined && (!object(out.content) || !keys(out.content, ["completeness", "scope"])
    || !["complete", "partial", "unknown"].includes(out.content.completeness)
    || out.content.scope !== undefined && !object(out.content.scope))) return invalid("content");
  if (out.continuation !== undefined) {
    const c = out.continuation;
    if (!object(c) || !keys(c, ["state", "actions"]) || !["ready", "pending", "blocked"].includes(c.state)
      || !Array.isArray(c.actions) || c.actions.length > 16) return invalid("continuation");
    for (const action of c.actions) if (!object(action) || !keys(action, ["name", "arguments"])
      || !short(action.name, 200) || !object(action.arguments)) return invalid("continuation.actions");
  }
  if (out.error !== undefined && (!object(out.error) || !keys(out.error, ["code", "message", "retry"])
    || !short(out.error.code, 200) || !short(out.error.message, 2000)
    || !["never", "after_correction", "same_request", "unknown"].includes(out.error.retry)
    || out.operation.status === "succeeded")) return invalid("error");
  if (out.extensions !== undefined && (!object(out.extensions)
    || !Object.keys(out.extensions).every(k => /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/v[1-9][0-9]*$/u.test(k)))) return invalid("extensions namespace");
  try {
    const serialized = JSON.stringify(out);
    // Executable arguments/identities must never be truncated to fit a receipt.
    if (serialized.length > 16000) return invalid("size (maximum 16000 characters)");
    return { kind: "valid", output: JSON.parse(serialized) as ToolOutput };
  } catch { return invalid("JSON serialization"); }
}

/** Public producer helper. Validates instead of silently repairing declarations. */
export function defineToolOutput(output: Omit<ToolOutput, "schema">): ToolOutput {
  const inspected = inspectToolOutput({ toolOutput: { schema: "agentloop.toolOutput/v1", ...output } });
  if (inspected.kind !== "valid") throw new TypeError(inspected.kind === "invalid" ? inspected.message : "Missing toolOutput");
  return inspected.output;
}

export function createToolReceipt(input: {
  toolCallId: string; toolName: string; invocationStatus: ToolInvocationStatus;
  operation: ToolOperationOutcome; value?: unknown;
  /** Set only from a committed Runtime Action; producer fields are ignored. */
  result?: ToolReceipt["result"];
  resultReadDiagnostic?: unknown;
  execution?: ToolReceipt['execution'];
  statusConflicts?: readonly string[];
}): ToolReceipt {
  const inspected = inspectToolOutput(input.value);
  const diagnostic = boundedResultReadDiagnostic(input.resultReadDiagnostic);
  const conflicts = [...(input.statusConflicts ?? [])];
  if (inspected.kind === 'valid' && inspected.output.operation.status === 'succeeded' && input.operation.status !== 'succeeded')
    conflicts.push('producer_success_conflicts_with_runtime_outcome');
  return { schema: "agentloop.toolReceipt/v1",
    invocation: { toolCallId: input.toolCallId, toolName: input.toolName, status: input.invocationStatus },
    operation: input.operation,
    protocolStatus: inspected.kind,
    ...(input.execution ? { execution: { actionId: input.execution.actionId, attempt: input.execution.attempt, fence: input.execution.fence } } : {}),
    ...(conflicts.length ? { statusConflicts: [...new Set(conflicts)] } : {}),
    ...(input.result ? { result: input.result } : {}),
    ...(diagnostic ? { resultReadDiagnostic: diagnostic } : {}),
    ...(inspected.kind === "valid" ? { output: inspected.output } : {}),
    ...(inspected.kind === "invalid" ? { protocolError: inspected.message } : {}) };
}

/** Model-only view; authoritative content remains in the existing Result Store.
 * Receipt metadata is reattached after pruning and never participates in facts. */
export function projectMcpTransportAliases(content: string): string {
  const split = content.indexOf("\n\n");
  const end = split < 0 ? content.length : split;
  try {
    const value = JSON.parse(content.slice(0, end));
    if (!object(value) || value.schema !== "agentloop.mcpToolResult/v1" || typeof value.text !== "string" || !value.text)
      return content;
    const { content: _content, raw: _raw, ...modelValue } = value;
    if (object(value.toolOutput)) {
      try {
        const payload = JSON.parse(modelValue.text);
        if (object(payload) && Object.hasOwn(payload, "toolOutput")) {
          const { toolOutput: _toolOutput, ...domainPayload } = payload;
          modelValue.text = JSON.stringify(domainPayload);
        }
      } catch { /* Opaque MCP text remains exact. */ }
    }
    return JSON.stringify(modelValue) + (split < 0 ? "" : content.slice(split));
  } catch { return content; }
}

export function projectToolReceipt(content: string, receipt: ToolReceipt | undefined): string {
  // Legacy tools already expose the minimal operation outcome through native
  // messages/events. Keep their existing model-facing payload byte-compatible.
  if (!receipt) return content;
  const explicit = receipt.output || receipt.protocolError || receipt.resultReadDiagnostic || receipt.statusConflicts;
  if (!explicit && !content.includes('"toolReceipt"')) return content;
  for (const split of [-1, content.indexOf("\n\n")]) {
    if (split === 0) continue;
    try {
      const value = JSON.parse(split < 0 ? content : content.slice(0, split));
      if (!explicit && (!object(value) || !Object.hasOwn(value, "toolReceipt"))) return content;
      if (object(value)) {
        // Only a named action with byte-identical producer output can share
        // this encoding. Preserve the original Result and all stdout bytes.
        if (object(value.skillAction) && value.skillAction.schema === "agentloop.skillActionInvocation/v1"
          && value.skillAction.tool === receipt.invocation.toolName && receipt.output
          && JSON.stringify(value.toolOutput) === JSON.stringify(receipt.output)) delete value.toolOutput;
        return JSON.stringify({ ...value, toolReceipt: receipt }) + (split < 0 ? "" : content.slice(split));
      }
    } catch { /* A pruned marker can follow the structured projection. */ }
  }
  return explicit ? `${content}\n\n${JSON.stringify({ toolReceipt: receipt })}` : content;
}

// Both Runtime preparation paths consume a successful, committed Action/Result pair.
export function successfulToolCommit(receipt: ToolReceipt | undefined, id: string, name: string, resultId: string): boolean {
  return !!receipt && receipt.invocation.toolCallId === id && receipt.invocation.toolName === name
    && receipt.invocation.status === "completed" && receipt.operation.status === "succeeded"
    && receipt.result?.ref.resultId === resultId
    && !receipt.protocolError && !receipt.statusConflicts?.length;
}
