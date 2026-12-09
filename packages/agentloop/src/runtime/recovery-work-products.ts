import { randomUUID } from "node:crypto";
import { WorkProductContext } from "./work-product-context.ts";
import { ComputerExecutor } from "../computer/computer-executor.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { RecoveryEvent } from "./recovery-transcript.ts";
import { normalizeWorkProductObservations } from "./work-product-observations.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";

/** Select committed observations by admitted target or explicitly bound Result.
 * No prose declarations, candidate conclusions, or sibling-step state is inherited.
 */
export function selectRecoveryWorkProducts(input: {
  runId: string; workspaceId: string; events: readonly RecoveryEvent[];
  sourceStepIds: readonly string[]; targetIds: readonly string[]; selectedCallIds: ReadonlySet<string>;
  /** Exact responsibility/replacement lineage admitted by the Runtime. */
  intermediateStepIds?: readonly string[];
}): { events: RuntimeEvent[]; paths: string[]; toolCallIds: string[] } {
  let stepId: string | undefined;
  const sourceSteps = new Set(input.sourceStepIds), targets = new Set(input.targetIds);
  const candidates: Array<{ event: RecoveryEvent; stepId: string; paths: string[] }> = [];
  const relevantPaths = new Set<string>();
  const selected = new Set(input.selectedCallIds);
  const intermediateSteps = new Set(input.intermediateStepIds ?? []);
  for (const event of input.events) {
    if (event.type === "plan.step.started") stepId = String(event.data.stepId);
    if (!stepId || !sourceSteps.has(stepId)) continue;
    if (event.type === "recovery.work_product_observed") {
      candidates.push({ event, stepId, paths: [] }); continue;
    }
    if (event.type === "recovery.work_products_carried" && Array.isArray(event.data.events)) {
      if (event.data.workspaceId !== input.workspaceId) continue;
      // Already admitted carry records have the original producing scope attached.
      for (const carried of event.data.events as RuntimeEvent[]) {
        const origin = carried.data.workProductOrigin as { stepId: string; eventSeq: number } | undefined;
        if (origin) candidates.push({ event: { ...carried, seq: origin.eventSeq }, stepId: origin.stepId, paths: [] });
      }
      continue;
    }
    if (!["tool.completed", "tool.failed", "tool.rejected"].includes(event.type)) continue;
    candidates.push({ event, stepId, paths: [] });
  }
  for (const candidate of candidates) {
    const d = candidate.event.type === "recovery.work_product_observed"
      ? { ...candidate.event.data, toolName: "kernel_recovery_observe_file", result: JSON.stringify(candidate.event.data.observation) }
      : candidate.event.data;
    if (typeof d.toolCallId !== "string" || typeof d.toolName !== "string") continue;
    const root = parseJsonRecord(typeof d.result === "string" ? d.result : "");
    const normalized = normalizeWorkProductObservations({ runId: input.runId, workspaceId: input.workspaceId,
      seq: candidate.event.seq, evidence: { toolCallId: d.toolCallId, toolName: d.toolName,
        result: typeof d.result === "string" ? d.result : "", isError: !["tool.completed", "recovery.work_product_observed"].includes(candidate.event.type) } });
    candidate.paths = normalized.observations.map(item => item.path);
    const ownedIntermediate = intermediateSteps.has(candidate.stepId) && normalized.observations.some(item =>
      ["created", "modified", "deleted"].includes(item.kind) && item.basis !== "receipt");
    if (selected.has(d.toolCallId) || ownedIntermediate || normalized.observations.some(item => item.deliveryTargetId && targets.has(item.deliveryTargetId))) {
      selected.add(d.toolCallId);
      candidate.paths.forEach(path => relevantPaths.add(path));
      const receipt = root?.computationReceipt as { sourceRefs?: Array<{ path?: string }> } | undefined;
      for (const ref of receipt?.sourceRefs ?? []) if (ref.path) relevantPaths.add(ref.path);
    }
  }
  // Keep original durable order across repeated replacement chains. An older
  // carried receipt must not overwrite a later modification/deletion.
  const ordered = [...new Map(candidates.sort((a, b) => a.event.seq - b.event.seq)
    .map(candidate => [candidate.event.data.toolCallId, candidate])).values()];
  const events = ordered.filter(candidate => typeof candidate.event.data.toolCallId === "string"
    && (selected.has(candidate.event.data.toolCallId) || candidate.paths.some(path => relevantPaths.has(path))))
    .map(({ event, stepId }): RuntimeEvent => ({ type: event.type, data: { ...event.data,
      workProductOrigin: event.data.workProductOrigin ?? { stepId, eventSeq: event.seq, sequence: event.data.workProductSequence },
    } }));
  return { events, paths: [...relevantPaths], toolCallIds: events.map(event => String(event.data.toolCallId)) };
}

/** Re-observation never re-generates or accepts a file. Missing bytes invalidate old checks. */
export async function refreshRecoveryWorkProducts(input: {
  workspaceRoot: string; paths: readonly string[]; stepId: string;
}): Promise<RuntimeEvent[]> {
  const executor = new ComputerExecutor(input.workspaceRoot);
  const events: RuntimeEvent[] = [];
  for (const path of input.paths) {
    let observation: Record<string, unknown>;
    try { observation = { ...await executor.inspectFile(path), presence: "present" }; }
    catch (error) {
      if (!["ENOENT", "NOT_FOUND"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      observation = { path, presence: "deleted" };
    }
    events.push({ type: "recovery.work_product_observed", data: {
      stepId: input.stepId, toolCallId: `recovery-observe:${randomUUID()}`, observation,
    } });
  }
  return events;
}

export function recoveryWorkProductPaths(events: readonly RuntimeEvent[], runId: string, workspaceId: string): string[] {
  const context = new WorkProductContext(runId, { goalId: "recovery-path-projection", goal: "", workspaceId,
    storeSnapshot: async () => { throw new Error("Pure projection does not store snapshots"); } });
  for (const event of events) context.capture(event);
  return context.derive().observations.objects.map(object => object.path);
}
