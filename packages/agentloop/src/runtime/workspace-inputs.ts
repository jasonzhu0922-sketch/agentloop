import { createHash } from "node:crypto";
import type { BoundResultPreparation } from "./bound-result-preparation.ts";
import type { AgentLoopToolEvidence, CapabilityGrant } from "./contracts.ts";
import type { RuntimeTool } from "../tools/tool-registry.ts";
import type { TableSelection } from "../tools/table-tools.ts";
import { uploadedSourceObservation } from "./source-evidence.ts";

export type WorkspaceOutput = "uploaded_table" | "visible_table" | "table_inspection" | "uploaded_file" | "result_file" | "workspace_write";
export interface WorkspaceInput {
  readonly producer: string;
  readonly workspaceScope?: Pick<CapabilityGrant, "actorUserId" | "runId" | "stepId" | "planId" | "conversationId" | "workspaceRoot">;
  readonly revisionId?: string;
  readonly boundScope?: BoundResultPreparation["scope"];
  readonly origin: WorkspaceOutput | "workspace_read";
  readonly source: { path: string; sha256: string };
  readonly uploaded?: { id: string; sha256: string };
  readonly rootId?: string;
  readonly resultId?: string;
  readonly tables: readonly { id: string; name: string; selection: TableSelection }[];
  readonly catalogComplete: boolean;
}

export function inputStillGranted(input: WorkspaceInput, grant: CapabilityGrant): boolean {
  if (input.origin === "workspace_write" || input.origin === "workspace_read") {
    const written = input.workspaceScope;
    return !!written && written.actorUserId === grant.actorUserId && written.runId === grant.runId
      && written.planId === grant.planId && written.stepId === grant.stepId && written.conversationId === grant.conversationId
      && written.workspaceRoot === grant.workspaceRoot && grant.allowedToolNames.has(input.producer)
      && grant.directToolNames?.has(input.producer) !== false;
  }
  const scope = input.boundScope;
  const permitted = scope ? grant.allowedToolNames.has("read_result")
    && grant.runId === scope.runId && grant.stepId === scope.stepId && grant.planId === scope.planId
    && grant.actorUserId === scope.actorUserId && grant.conversationId === scope.conversationId
    : grant.allowedToolNames.has(input.producer);
  return permitted
    && (!input.uploaded || grant.uploadedSources.some(s => s.id === input.uploaded!.id
      && s.sha256 === input.uploaded!.sha256 && s.status === "ready"))
    && (!input.rootId || grant.visibleDirectories.some(d => d.id === input.rootId));
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Only current successful producer receipts are inputs. No lookup by filename,
 * MIME guesses, history navigation, or interpretation of arbitrary MCP output. */
export function workspaceInputs(evidence: readonly AgentLoopToolEvidence[], grant: CapabilityGrant,
  lookup: (name: string) => RuntimeTool | undefined, prepared?: BoundResultPreparation): WorkspaceInput[] {
  const inputs: WorkspaceInput[] = [];
  for (const item of evidence) {
    if (item.isError || item.invocationStatus !== "completed" || item.operationStatus !== "succeeded") continue;
    const origin = lookup(item.toolName)?.workspaceOutput;
    if (!origin) continue;
    // A selected Result is consumed under the reader grant, never by
    // reinstating its producer. Verify the entire receipt, not a prompt window.
    const entry = item.resultRef && prepared?.entries.find(e => e.result.resultId === item.resultRef!.resultId);
    if (entry && (prepared?.origin !== "runtime_input" || entry.integrity !== "verified"
      || entry.producer?.toolName !== item.toolName || entry.producer.toolCallId !== item.toolCallId
      || entry.version !== createHash("sha256").update(item.result).digest("hex"))) continue;
    let result: unknown;
    try { result = JSON.parse(item.result); } catch { continue; }
    if (!object(result)) continue;
    const inspection = origin === "table_inspection";
    const extraction = origin === "uploaded_table" || origin === "visible_table";
    const receipt = result.artifactReceipt;
    const revisionId = typeof result.revisionId === "string" && /^rev_[a-f0-9]{32}$/.test(result.revisionId) ? result.revisionId : undefined;
    const read = inspection && item.toolName === "computer_read_file" && revisionId && result.contentEncoding !== "binary";
    if (origin === "workspace_write" || read) {
      // A historical Result never restores an editable revision. Reading a file
      // must not mark it as an authored script for command execution.
      if (entry) continue;
      const artifact = read ? result : object(receipt) && receipt.schema === "agentloop.artifactReceipt/v1"
        && receipt.sourceTool === item.toolName && object(receipt.artifact) ? receipt.artifact : undefined;
      if (!artifact) continue;
      const { path, sha256 } = artifact;
      if (typeof path === "string" && typeof sha256 === "string" && /^[a-f0-9]{64}$/u.test(sha256)) {
        const { actorUserId, runId, stepId, planId, conversationId, workspaceRoot } = grant;
        const input: WorkspaceInput = { origin: read ? "workspace_read" : origin, producer: item.toolName, revisionId,
          source: { path, sha256 }, tables: [], catalogComplete: false,
          workspaceScope: { actorUserId, runId, stepId, planId, conversationId, workspaceRoot } };
        if (inputStillGranted(input, grant)) inputs.push(input);
      }
      continue;
    }
    const file = inspection ? result.source : origin === "uploaded_file" ? result : result.artifact;
    if (!object(file) || typeof file.path !== "string" || !file.path || typeof file.sha256 !== "string"
      || !/^[0-9a-f]{64}$/u.test(file.sha256)) continue;
    let uploaded: WorkspaceInput["uploaded"], rootId: string | undefined;
    if (origin === "uploaded_table" || origin === "uploaded_file") {
      const observed = uploadedSourceObservation(item.toolName, item.result);
      if (!observed) continue;
      uploaded = { id: observed.sourceId, sha256: observed.sourceSha256 };
    }
    if (origin === "visible_table") {
      if (typeof result.rootId !== "string" || !result.rootId) continue;
      rootId = result.rootId;
    }
    const tables: WorkspaceInput["tables"][number][] = [];
    const catalog = inspection ? result : file.manifest;
    if (extraction && result.schema !== "agentloop.visibleTableExtraction/v1"
      || inspection && result.schema !== "agentloop.tableInspection/v1") continue;
    if ((inspection || extraction) && object(catalog) && Array.isArray(catalog.tables)) {
      for (const t of catalog.tables) {
        if (!object(t)) continue;
        const selection = inspection ? t.selection : { pointer: t.recordsPointer };
        if (!object(selection) || typeof selection.pointer !== "string") continue;
        tables.push({ id: String(t.tableId ?? tables.length), name: String(t.sheetName ?? t.name ?? selection.pointer),
          selection: { ...selection, pointer: selection.pointer } });
      }
    }
    const input = { producer: item.toolName, boundScope: entry ? prepared?.scope : undefined, origin, source: { path: file.path, sha256: file.sha256 }, uploaded, rootId,
      resultId: item.resultRef?.resultId, tables, catalogComplete: object(catalog)
        && tables.length === (inspection ? catalog.tableCount : catalog.totalTables) };
    if (inputStillGranted(input, grant)) inputs.push(input);
  }
  return inputs;
}
