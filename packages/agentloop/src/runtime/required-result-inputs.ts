import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CapabilityGrant, ModelToolCall } from "./contracts.ts";
import { successfulToolCommit, type ToolReceipt } from "./tool-output-protocol.ts";
import type { RuntimeTool } from "../tools/tool-registry.ts";
import { RESULT_JSON_MATERIALIZER_NAME } from "../tools/result-materializer.ts";

type InputCall = Pick<ModelToolCall, "name" | "arguments">;
interface Commit {
  readonly call: ModelToolCall;
  readonly resultRef?: { readonly resultId: string };
  readonly toolReceipt?: ToolReceipt;
  readonly isError: boolean;
  readonly committedValue?: unknown;
}

function committed(item: Commit | undefined): item is Commit & { resultRef: { resultId: string } } {
  return !!item && !item.isError && !!item.resultRef && successfulToolCommit(item.toolReceipt, item.call.id, item.call.name, item.resultRef.resultId);
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Resolve one selected method's mandatory inputs. No queue is persisted or
 * resumed. Every transition consumes a fresh commit; an interruption returns
 * control to the ordinary decision/recovery path with all prior Results. */
export async function fulfillRequiredResultInputs(input: {
  seed: Commit;
  priorEvidence?: readonly import("./contracts.ts").AgentLoopToolEvidence[];
  grant: CapabilityGrant;
  lookup(name: string): RuntimeTool | undefined;
  available(name: string): boolean;
  alreadyAttempted(call: InputCall): boolean;
  remaining(name: string): number;
  budget: number;
  dispatch(call: ModelToolCall, basisResultId: string): Promise<Commit | undefined>;
  stopped(reason: string): Promise<void>;
}): Promise<void> {
  const { seed, grant, lookup, available, stopped } = input;
  const producer = lookup(seed.call.name);
  if (!producer?.requiredResultInputs || !committed(seed) || !object(seed.call.arguments)) return;
  // Named Skill actions lower to a command. Only an explicitly read-only
  // method on the bound package may re-enter that executor.
  if (producer.effect !== "read" && !producer.skillActionIdentity) return;
  const prepare = producer.requiredResultInputs;
  const materialize = RESULT_JSON_MATERIALIZER_NAME;
  let current: Commit = seed;
  let previous: string | undefined;
  let parameter: string | undefined;
  let remaining = input.budget;
  const attempted: InputCall[] = [];
  const same = (a: InputCall, b: InputCall) => a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments);
  while (committed(current) && object(current.call.arguments)) {
    if (!available(producer.name) || lookup(producer.name) !== producer) return stopped("method_unavailable");
    let required: Awaited<ReturnType<typeof prepare>>;
    try {
      required = await prepare({ grant, parameters: current.call.arguments, result: current.committedValue });
    } catch {
      return stopped("method_contract_unavailable");
    }
    if (!required) return;
    if (!required.parameter || (parameter && parameter !== required.parameter)) return stopped("input_selection_required");
    if (!previous && Object.hasOwn(seed.call.arguments, required.parameter)) {
      // Extend only the exact bundle already consumed by this authorized
      // method. A file path or a model-provided identifier is insufficient.
      const selected = seed.call.arguments[required.parameter];
      if (typeof selected !== "string" || !required.inputSha256 || !/^[a-f0-9]{64}$/.test(required.inputSha256))
        return stopped("input_selection_required");
      const matches = new Set<string>();
      for (const item of input.priorEvidence ?? []) {
        if (item.toolName !== materialize || !item.resultRef || item.isError
            || !successfulToolCommit(item.toolReceipt, item.toolCallId, materialize, item.resultRef.resultId)) continue;
        let value;
        try { value = JSON.parse(item.result); } catch { continue; }
        if (value?.schema === "agentloop.runtimeResultMaterialization/v2"
            && value.artifact?.path === selected.replace(/^@workspace\//u, "")
            && value.artifact.sha256 === required.inputSha256) matches.add(item.resultRef.resultId);
      }
      if (matches.size !== 1) return stopped("input_selection_required");
      previous = [...matches][0];
    }
    parameter = required.parameter;
    const reads = required.reads;
    if (!reads.length || reads.length > 16 || reads.length + 2 > remaining) return stopped("input_budget");
    const writer = lookup(materialize);
    if (writer?.workspaceOutput !== "result_file" || writer.effect !== "write" || !available(materialize))
      return stopped("materializer_unavailable");
    const counts = new Map<string, number>();
    for (const call of reads) {
      const tool = lookup(call.name);
      if (!tool || tool.effect !== "read" || tool.publishesRuntimeResult === false || !object(call.arguments)
          || call.name === producer.name || !available(call.name)) return stopped("read_unavailable");
      if (input.alreadyAttempted(call) || attempted.some(other => same(call, other))) return stopped("repeated_input");
      attempted.push(call);
      counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
    }
    counts.set(producer.name, 1);
    counts.set(materialize, 1);
    for (const [name, count] of counts) if (count > input.remaining(name)) return stopped("tool_quota");
    remaining -= reads.length + 2;
    const basis = current.resultRef.resultId;
    const resultIds = previous ? [previous] : [];
    for (const read of reads) {
      if (!available(producer.name) || !available(materialize) || !available(read.name)) return stopped("method_unavailable");
      const item = await input.dispatch({ id: randomUUID(), name: read.name, arguments: read.arguments }, basis);
      if (!committed(item)) return stopped("read_not_committed");
      if (resultIds.includes(item.resultRef.resultId)) return stopped("duplicate_result");
      resultIds.push(item.resultRef.resultId);
    }
    // Never overwrite a user's file. The materializer checks each Result
    // under the current grant and retains hashes of nested bundles.
    const path = `sources/${randomUUID()}.json`;
    const bundle = await input.dispatch({ id: randomUUID(), name: materialize, arguments: { resultIds, path } }, basis);
    if (!committed(bundle)) return stopped("bundle_not_committed");
    const value = bundle.committedValue;
    if (!object(value) || value.schema !== "agentloop.runtimeResultMaterialization/v2"
        || !object(value.artifact) || value.artifact.path !== path || typeof value.artifact.sha256 !== "string"
        || !/^[a-f0-9]{64}$/.test(value.artifact.sha256) || !Array.isArray(value.sourceResultRefs)
        || !isDeepStrictEqual(value.sourceResultRefs.map(ref => ref?.resultId), resultIds)) return stopped("bundle_mismatch");
    previous = bundle.resultRef.resultId;
    const next = await input.dispatch({ id: randomUUID(), name: producer.name,
      arguments: { ...seed.call.arguments, [parameter]: `@workspace/${path}` } }, previous);
    if (!committed(next)) return stopped("preparation_not_committed");
    current = next;
  }
}
