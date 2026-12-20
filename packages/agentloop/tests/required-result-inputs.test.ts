import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelToolCall } from "../src/runtime/contracts.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";
import { fulfillRequiredResultInputs } from "../src/runtime/required-result-inputs.ts";

type Options = Parameters<typeof fulfillRequiredResultInputs>[0];
type Commit = Options["seed"];
const materialize = "materialize_result_json";
const page = (offset: number) => ({ name: "read_snapshot", arguments: { version: "v3", offset, length: 10 } });
const seed = { id: "s", name: "prepare_index", arguments: { source: "snapshot" } };

function receipt(call: ModelToolCall, committedValue?: unknown, unknown = false): Commit {
  const resultRef = { resultId: call.id };
  return { call, committedValue, resultRef, isError: false,
    toolReceipt: { schema: "agentloop.toolReceipt/v1",
      invocation: { toolCallId: call.id, toolName: call.name, status: "completed" },
      operation: { status: unknown ? "unknown" : "succeeded" },
      execution: { actionId: call.id, attempt: 1, fence: 1, },
      result: { ref: resultRef, sha256: "a".repeat(64), characters: 24 },
    } as Commit["toolReceipt"] };
}

async function scenario(mode = "normal") {
  const sent: ModelToolCall[] = [];
  const stops: string[] = [];
  const basis: string[] = [];
  const producer = { name: seed.name, effect: "read", requiredResultInputs: async ({ result }: { result: unknown }) => {
    if (mode === "drift") throw Error("package unavailable");
    if (result === "done") return;
    return { parameter: "manifest", reads: result === "next" ? [page(mode === "cycle" ? 0 : 20)]
      : [page(0), page(mode === "duplicate" ? 0 : 10)] };
  }};
  const tools = new Map<string, RuntimeTool>();
  for (const t of [mode === "advisory" ? { name: seed.name, effect: "read" } : producer,
    { name: materialize, effect: "write", workspaceOutput: "result_file" },
    { name: "read_snapshot", effect: mode === "write" ? "write" : "read" }]) tools.set(t.name, t as RuntimeTool);
  await fulfillRequiredResultInputs({
    seed: receipt(mode === "bound" ? { ...seed, arguments: { manifest: "chosen" } } : seed,
      { continuation: { state: "ready", actions: [page(0)] } }, mode === "uncertain"),
    grant: {} as Options["grant"], lookup: name => tools.get(name),
    available: name => !(mode === "revoked" && sent.length && name === producer.name),
    remaining: () => mode === "quota" ? 1 : 20,
    alreadyAttempted: () => mode === "reopened", budget: mode === "budget" ? 3 : 12,
    stopped: async reason => { stops.push(reason); },
    dispatch: async (call, reason) => {
      sent.push(call);
      basis.push(reason);
      if (call.name === materialize) {
        const { path, resultIds } = call.arguments as { path: string; resultIds: string[] };
        return receipt(call, { schema: "agentloop.runtimeResultMaterialization/v2",
          artifact: { path, sha256: "a".repeat(64) },
          sourceResultRefs: (mode === "mismatch" ? resultIds.slice().reverse() : resultIds).map(resultId => ({ resultId })) });
      }
      if (call.name === seed.name) return receipt(call, sent.length === 4 ? "next" : "done");
      if (mode === "failed" && sent.length === 2) return { ...receipt(call), isError: true };
      return receipt(call, undefined, mode === "unknown");
    },
  });
  return { sent, stops, basis };
}

test("an independent snapshot method prepares ordered immutable inputs with cumulative Result references", async () => {
  const { sent, stops, basis } = await scenario();
  assert.deepEqual(stops, []);
  assert.deepEqual(sent.map(c => c.name), ["read_snapshot", "read_snapshot", materialize, seed.name, "read_snapshot", materialize, seed.name]);
  for (const [i, ids] of [[2, [0, 1]], [5, [2, 4]]] as const) {
    const { resultIds, path } = sent[i]!.arguments as { resultIds: string[]; path: string };
    assert.deepEqual(resultIds, ids.map(j => sent[j]!.id));
    assert.deepEqual(sent[i+1]!.arguments, { source: "snapshot", manifest: "@workspace/" + path });
    assert.equal(basis[i+1], sent[i]!.id);
  }
  assert.equal(basis[4], sent[3]!.id);
});

test("an advisory, existing selection, duplicate, unsafe operation or exhausted budget cannot start a read", async () => {
  for (const mode of ["advisory","uncertain","bound","duplicate","write","reopened","quota","budget","drift"]) {
    assert.deepEqual((await scenario(mode)).sent, [], mode);
  }
});

test("stop after revocation, partial failure, unknown effect, reordered bundle or repeated input", async () => {
  for (const [mode, count, reason] of [["revoked", 1, "method_unavailable"], ["unknown", 1, "read_not_committed"],
    ["failed", 2, "read_not_committed"], ["mismatch", 3, "bundle_mismatch"], ["cycle", 4, "repeated_input"]] as const) {
    const { sent, stops } = await scenario(mode);
    assert.equal(sent.length, count, mode);
    assert.deepEqual(stops, [reason]);
  }
});
