import type { ContextProjectionNeed } from "./context-projection.ts";
import type { CurrentDecisionViewProjection } from "./current-decision-view.ts";
import type { AgentLoopToolEvidence } from "./contracts.ts";

export type DomainContextMode = "off" | "focused";
export type DomainContextPhase = "planning" | "execution" | "assessment" | "recovery";

export interface DomainContextScope {
  readonly runId: string;
  readonly intentId?: string;
  readonly planId?: string;
  readonly planVersion?: number;
  readonly stepId?: string;
  readonly canonicalRevision?: number;
}

/**
 * A host-owned, phase-specific projection. It is model context, never canonical
 * state, authorization, or completion evidence. Source/need bindings remain
 * transient metadata paired with this exact content.
 */
export interface DomainContextProjection {
  readonly schema: "agentloop.domainContextProjection/v1";
  readonly extensionId: string;
  readonly scope: DomainContextScope;
  readonly revision: string;
  readonly content: string;
  readonly sources: readonly ContextProjectionNeed[];
  readonly needs: readonly ContextProjectionNeed[];
  /** Exact source selections that cover the current decision's use of a Result.
   * Runtime independently verifies readback and native exchange eligibility. */
  readonly coveredResultSourceIds?: readonly string[];
  /** JSON Pointers in content keyed by covered source id. Default: the source
   * selection itself. Explicit locations are required for scoped partial pages. */
  readonly coveredResultPointers?: Readonly<Record<string, string>>;
  /** Optional logical JSON roots eligible for same-block exact sharing.
   * Omitted roots remain direct. This is neither coverage nor a read grant. */
  readonly shareableValuePointers?: readonly string[];
  /** Current provenance source IDs whose entire producer-declared purpose is
   * served by directly bound, exactly presented later Results. No publication authority. */
  readonly replacedContextSourceIds?: readonly string[];
}

/** Input supplied to the host projector at a current Runtime decision boundary. */
export interface DomainContextProjectionInput {
  readonly phase: DomainContextPhase;
  /** Pure preflight before host-side capacity selection. Never changes content. */
  readonly measureProjection?: (projection: DomainContextProjection) => { contentCharacters: number; serializedCharacters: number };
  readonly scope: DomainContextScope;
  readonly currentDecisionView?: CurrentDecisionViewProjection;
  /** Runtime committed receipts only; model prose is not included. */
  readonly committedToolEvidence: readonly AgentLoopToolEvidence[];
  readonly updates: readonly DomainContextUpdate[];
  readonly updateStatus: "current" | "stale";
}

/** Bounded Run event metadata for a durable host-owned domain record. */
export interface DomainContextUpdate {
  readonly schema: "agentloop.domainContextUpdate/v1";
  readonly extensionId: string;
  readonly runId: string;
  readonly updateId: string;
  readonly revision: string;
  readonly scope: DomainContextScope;
  readonly sourceIds: readonly string[];
  readonly recordRef: string;
  readonly recordDigest: string;
}

export interface DomainContextWriteResult {
  readonly accepted: boolean;
  readonly reason?: "disabled" | "scope_rejected" | "update_rejected" | "persistence_failed";
}

/**
 * Registered by a trusted Runtime host. It is invoked only for Runs pinned to
 * focused-v1, before each execution model request.
 */
export interface DomainContextProvider {
  readonly extensionId: string;
  project(input: DomainContextProjectionInput, captureToolFacts?: (facts: import("./model-tool-filter.ts").ModelToolFacts) => void): Promise<DomainContextProjection | undefined>;
  /** Host writes its durable state after the Runtime receipt has committed. */
  updateAfterToolCommit?(input: {
    readonly scope: DomainContextScope;
    readonly evidence: AgentLoopToolEvidence;
  }): Promise<DomainContextUpdate | undefined>;
}

const MAX_DOMAIN_CONTEXT_CHARS = 256_000;
const MAX_DOMAIN_CONTEXT_ITEMS = 512;
const MAX_DOMAIN_CONTEXT_UPDATE_CHARS = 8_000;
const SAFE_ID = /^[a-zA-Z0-9_.:@/-]{1,200}$/u;
const scopeKeys = ["runId", "intentId", "planId", "planVersion", "stepId", "canonicalRevision"] as const;

function sameScope(actual: DomainContextScope | undefined, expected: DomainContextScope): boolean {
  if (!actual || Object.keys(actual).some(key => !scopeKeys.includes(key as typeof scopeKeys[number]))) return false;
  return scopeKeys.every(key => actual[key] === expected[key]);
}

export function sameDomainContextUpdate(left: DomainContextUpdate, right: DomainContextUpdate): boolean {
  return left.schema === right.schema && left.extensionId === right.extensionId && left.runId === right.runId
    && left.updateId === right.updateId && left.revision === right.revision && sameScope(left.scope, right.scope)
    && left.recordRef === right.recordRef && left.recordDigest === right.recordDigest
    && JSON.stringify(left.sourceIds) === JSON.stringify(right.sourceIds);
}

function assertProjectionNeed(value: unknown, label: string): asserts value is ContextProjectionNeed {
  if (!value || typeof value !== "object") throw new TypeError(`Invalid domain context ${label}`);
  const item = value as Partial<ContextProjectionNeed>;
  if (typeof item.id !== "string" || !SAFE_ID.test(item.id)
    || typeof item.sourceId !== "string" || !SAFE_ID.test(item.sourceId)
    || typeof item.version !== "string" || item.version.length > 512
    || typeof item.scope !== "string" || item.scope.length > 2048
    || !["exact", "provenance", "summary"].includes(item.precision as string)
    || !["result_body", "producer_exchange", "exact_arguments", "recovery_payload", "selected_context", "skill_body", "tool_schema"].includes(item.kind as string)
    || (item.selection !== undefined && (typeof item.selection !== "string" || item.selection.length > 2048))
    || (item.unresolved !== undefined && item.unresolved !== "required_input_unavailable")) {
    throw new TypeError(`Invalid domain context ${label}`);
  }
}

export function validateDomainContextProjection(value: DomainContextProjection, input: {
  readonly extensionId: string;
  readonly scope: DomainContextScope;
}): DomainContextProjection {
  if (!value || value.schema !== "agentloop.domainContextProjection/v1" || value.extensionId !== input.extensionId
    || !sameScope(value.scope, input.scope)
    || typeof value.revision !== "string" || value.revision.length === 0 || value.revision.length > 512
    || typeof value.content !== "string" || value.content.trim().length === 0 || value.content.length > MAX_DOMAIN_CONTEXT_CHARS
    || !Array.isArray(value.sources) || value.sources.length > MAX_DOMAIN_CONTEXT_ITEMS
    || !Array.isArray(value.needs) || value.needs.length > MAX_DOMAIN_CONTEXT_ITEMS) {
    throw new TypeError("Invalid domain context projection");
  }
  value.sources.forEach((item, index) => assertProjectionNeed(item, `source at ${index}`));
  value.needs.forEach((item, index) => assertProjectionNeed(item, `need at ${index}`));
  if (new Set(value.sources.map(item => item.id)).size !== value.sources.length
    || new Set(value.needs.map(item => item.id)).size !== value.needs.length) {
    throw new TypeError("Domain context projection contains duplicate source or need IDs");
  }
  const covered = value.coveredResultSourceIds;
  if (covered !== undefined && (!Array.isArray(covered) || covered.length > MAX_DOMAIN_CONTEXT_ITEMS
    || new Set(covered).size !== covered.length || covered.some(id => !value.sources.some(source =>
      source.id === id && source.kind === "result_body" && source.precision === "exact" && source.selection?.startsWith("/")
      && source.unresolved === undefined)))) {
    throw new TypeError("Invalid domain context Result coverage");
  }
  const replaced = value.replacedContextSourceIds;
  if (replaced !== undefined && (!Array.isArray(replaced) || replaced.length > MAX_DOMAIN_CONTEXT_ITEMS
    || new Set(replaced).size !== replaced.length || replaced.some(id => !value.sources.some(source =>
      source.id === id && source.kind === "result_body" && source.precision === "provenance"
      && source.selection?.startsWith("/") && !source.unresolved)))) {
    throw new TypeError("Invalid replaced context source");
  }
  const paths = value.shareableValuePointers;
  if (paths !== undefined && (!Array.isArray(paths) || paths.length > MAX_DOMAIN_CONTEXT_ITEMS
    || new Set(paths).size !== paths.length || paths.some(path => typeof path !== "string" || !path.startsWith("/")
      || path.length > 2048 || /~(?:[^01]|$)/u.test(path)))) throw new TypeError("Invalid domain sharing paths");
  const pointers = value.coveredResultPointers;
  if (pointers !== undefined && (!pointers || typeof pointers !== "object" || Array.isArray(pointers)
    || Object.entries(pointers).some(([id, pointer]) => !covered?.includes(id)
      || typeof pointer !== "string" || !pointer.startsWith("/") || pointer.length > 2048 || /~(?:[^01]|$)/u.test(pointer)))) {
    throw new TypeError("Invalid domain context Result pointer");
  }
  return structuredClone(value);
}

export function validateDomainContextUpdate(value: DomainContextUpdate, input: {
  readonly extensionId: string;
  readonly runId: string;
  readonly scope: DomainContextScope;
  readonly allowHistoricalScope?: boolean;
}): DomainContextUpdate {
  if (!value || value.schema !== "agentloop.domainContextUpdate/v1" || value.extensionId !== input.extensionId
    || value.runId !== input.runId || typeof value.updateId !== "string" || !SAFE_ID.test(value.updateId)
    || typeof value.revision !== "string" || value.revision.length === 0 || value.revision.length > 512
    || !value.scope || value.scope.runId !== input.runId
    || (!input.allowHistoricalScope && !sameScope(value.scope, input.scope))
    || !Array.isArray(value.sourceIds) || value.sourceIds.length > MAX_DOMAIN_CONTEXT_ITEMS
    || value.sourceIds.some(id => typeof id !== "string" || !SAFE_ID.test(id))
    || new Set(value.sourceIds).size !== value.sourceIds.length
    || typeof value.recordRef !== "string" || !SAFE_ID.test(value.recordRef)
    || typeof value.recordDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.recordDigest)
    || Buffer.byteLength(JSON.stringify(value)) > MAX_DOMAIN_CONTEXT_UPDATE_CHARS) {
    throw new TypeError("Invalid or out-of-scope domain context update");
  }
  return structuredClone(value);
}

