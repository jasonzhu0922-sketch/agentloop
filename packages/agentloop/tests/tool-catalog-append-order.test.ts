import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { PromptCacheDiagnostics } from "../src/runtime/prompt-cache-diagnostics.ts";
import { composeRunTools } from "../src/tools/compose.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import type { ModelToolDefinition } from "../src/runtime/contracts.ts";

const settings = { baseUrl: "https://append-order.example.test/v1", apiKey: "fixture-key", model: "fixture",
  contextWindowTokens: 128000, maxOutputTokens: 2048, maxAttempts: 1, promptLayout: "history-prefix-v1" as const };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const wireName = (tool: any) => tool.function?.name ?? tool.name;
const wireSchema = (tool: any) => tool.function?.parameters ?? tool.parameters;

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const projection of ["canonical", undefined] as const)
for (const controls of [false, true]) test(`${Model.name} ${projection ?? "current"} controls=${controls}: 13 to 17 appends new HTTP definitions, updates schemas and removes then regrants tools`, async t => {
  const original = Array.from({ length: controls ? 12 : 13 }, (_, index) => "original_"+index);
  const offered = controls ? [...original, "request_work_transition"] : original;
  const added = ["new_find", "new_list", "new_read", "new_search"];
  const registered = [original[0], ...added, ...original.slice(1)];
  const schemas = new Map<string, ModelToolDefinition["inputSchema"]>(registered.map(name =>
    [name, { type: "object", properties: {}, additionalProperties: false }]));
  let expanded = false, revoked = false, executed = 0;
  const tools = registered.map(name => ({ name, scopeRole: "base" as const, description: ("Exact fixture operation "+name+". ").repeat(35),
    get inputSchema() { return schemas.get(name)!; },
    effect: "read" as const, executionMode: "parallel" as const, replaySafe: true,
    isAvailableInGrant: () => (!added.includes(name) || expanded) && (name !== original[2] || !revoked),
    parse: (value: unknown) => value,
    execute: async () => {
      executed++;
      if (name === original[0]) expanded = true;
      if (name === added[0]) {
        revoked = true;
        schemas.set(original[1], { type: "object", properties: { revision: { type: "boolean" } }, additionalProperties: false });
      }
      if (name === original[1]) revoked = false;
      return JSON.stringify({ name, executed, current: true });
    },
  }));
  const bodies: any[] = [];
  const chosen = [original[0], added[0], original[1], original[2]];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const name = chosen[bodies.length-1], id = "call-"+bodies.length;
    return Response.json(Model === ResponsesModel
      ? name ? { status: "completed", output: [{ type: "function_call", id: "fc-"+bodies.length, call_id: id, name, arguments: "{}" }] }
        : { status: "completed", output_text: "done" }
      : { choices: [{ finish_reason: name ? "tool_calls" : "stop", message: name
        ? { content: "", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] }
        : { content: "done" } }] });
  });
  const sdk = new Model(settings);
  const grant = createCapabilityGrant({ runId: "append-order-"+Model.name+"-"+projection+"-"+controls, actorUserId: "tester",
    depth: 0, allowedToolNames: registered, allowedSkillIds: [] });
  const result = await runAgentLoop({ runId: grant.runId, systemPrompt: "Use only current authorized fixture operations.",
    input: "Complete four distinct fixture reads, then return done.", tools: new ToolRegistry(tools), grant, maxSteps: 6,
    ...(controls ? { workTransition: {
      currentBasis: () => ({ canonical: { stateId: "state", runId: grant.runId, intentId: "intent", revision: 1 }, planVersion: 1, stepId: "work" }),
      apply: async () => { throw new Error("No work transition was requested"); },
    } } : {}),
    ...(projection === undefined ? {} : { contextPolicy: { executionHistoryProjection: projection } }),
    // Exercise Runtime selection, admission and actual SDK HTTP encoding without
    // substituting a streaming protocol fixture for the tool-order contract.
    model: { limits: sdk.limits, complete: (invocation, signal) => sdk.complete(invocation, signal),
      estimateInputTokens: invocation => sdk.estimateInputTokens(invocation) },
  });
  assert.equal(result.output, "done");
  assert.equal(executed, 4);
  assert.equal(bodies.length, 5);
  const names = bodies.map(body => body.tools.map(wireName));
  for (const [index, body] of bodies.entries()) {
    assert.equal(new Set(names[index]).size, names[index].length);
    assert.doesNotMatch(JSON.stringify(body.messages ?? body.input), /Exact fixture operation|baseOperations/);
  }
  assert.deepEqual(names[0], offered);
  assert.deepEqual(names[1], [...offered, ...added], "newly available tools append after every previously offered tool");
  assert.deepEqual(bodies[1].tools.slice(0, 13), bodies[0].tools, "all 13 previous wire definitions remain byte-equivalent");
  const oldJson = JSON.stringify(bodies[0].tools), expandedJson = JSON.stringify(bodies[1].tools);
  assert.ok(expandedJson.startsWith(oldJson.slice(0, -1)+","), "the old array content is an exact wire prefix");
  assert.deepEqual(names[2], [...offered.filter(name => name !== original[2]), ...added]);
  assert.ok(!names[2].includes(original[2]), "revocation takes effect in the next HTTP request");
  const changed = bodies[2].tools.find((tool: any) => wireName(tool) === original[1]);
  assert.deepEqual(wireSchema(changed).properties.revision, { type: "boolean" }, "new order never revives old schemas");
  assert.deepEqual(names[3], [...names[2], original[2]], "a regranted tool is newly visible and appends at the end");
  assert.deepEqual(bodies[4].tools, bodies[3].tools, "an unchanged 17-tool set stays entirely identical");
  t.diagnostic(JSON.stringify({ firstToolCount: names[0].length, expandedToolCount: names[1].length,
    preservedPrefixBytes: Buffer.byteLength(oldJson.slice(0, -1)), protocol: Model.name, scope: "actual_sdk_http_fixture;not_provider_cache_hits" }));
});

test("catalog diagnostics preserve actual wire entry order while membership and definition hashes stay order-independent", () => {
  const diagnostic = new PromptCacheDiagnostics();
  const definition = (name: string) => ({ type: "function", function: { name, description: "fixture", parameters: { type: "object" } } });
  const observe = (names: string[]) => diagnostic.observe("fixture", { messages: [], tools: names.map(definition) }, "chat-completions") as any;
  const first = observe(["z_existing", "a_existing"]);
  const expanded = observe(["z_existing", "a_existing", "m_new"]);
  assert.equal(expanded.toolCatalog.entryOrder, "provider_wire");
  assert.deepEqual(expanded.toolCatalog.entries.map((entry: any) => entry.nameSha256),
    ["z_existing", "a_existing", "m_new"].map(digest));
  assert.deepEqual(expanded.toolCatalog.entries.slice(0, 2), first.toolCatalog.entries);
  const reorder = observe(["m_new", "z_existing", "a_existing"]);
  assert.equal(reorder.toolCatalog.comparison, "order_only");
  assert.equal(reorder.toolCatalog.setSha256, expanded.toolCatalog.setSha256);
  assert.equal(reorder.toolCatalog.definitionsSha256, expanded.toolCatalog.definitionsSha256);
  assert.doesNotMatch(JSON.stringify(expanded), /z_existing|a_existing|m_new|fixture-key/);
});

test("discovery timing does not reorder the initial catalog or mutate host registration", () => {
  const coreTools = registeredTestTools(["computer_write_file", "computer_read_file"]);
  const additionalTools = registeredTestTools(["websearch", "webfetch"]);
  const first = composeRunTools({ coreTools, additionalTools });
  const second = composeRunTools({ coreTools, additionalTools: [...additionalTools].reverse() });
  assert.deepEqual(first, second);
  assert.deepEqual(first.slice(0, coreTools.length), coreTools);
  assert.deepEqual(additionalTools.map(tool => tool.name), ["websearch", "webfetch"]);
});
