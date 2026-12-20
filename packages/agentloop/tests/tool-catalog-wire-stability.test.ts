import assert from "node:assert/strict";
import test from "node:test";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { DefaultStepExecutionStrategy, type StepExecutionStrategy } from "../src/runtime/step-execution-strategy.ts";
import { ToolRegistry, type RuntimeTool } from "../src/tools/tool-registry.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import type { ModelToolDefinition } from "../src/runtime/contracts.ts";

for (const projection of ["canonical", undefined] as const) test(`execution preserves registry order across preferences and awaited rematerialization (${projection ?? "default"})`, async () => {
  const names = ["z_read", "a_verify", "m_compute"];
  const schemas = names.map(() => ({ type: "object", properties: {} as Record<string, unknown> }));
  const tools = names.map((name, index) => ({ name, description: "Read fixture evidence", inputSchema: schemas[index],
    executionMode: "parallel" as const, replaySafe: true, parse: (value: unknown) => value, execute: async () => "fixture evidence" }));
  const registry = new ToolRegistry(tools);
  const base = new DefaultStepExecutionStrategy();
  const preferred: string[] = [];
  const strategy: StepExecutionStrategy = { id: "test.changingPreference", prepareModelStep(input) {
    const decision = base.prepareModelStep(input);
    const name = names[input.modelStep % names.length];
    preferred.push(name);
    return { ...decision, toolCatalog: { ...decision.toolCatalog, preferredToolNames: [name] } };
  } };
  const observed: Array<readonly ModelToolDefinition[]> = [];
  let calls = 0;
  let refreshed = false;
  const grant = createCapabilityGrant({ runId: "wire-order", actorUserId: "tester", depth: 0, allowedToolNames: names, allowedSkillIds: [] });
  const result = await runAgentLoop({ runId: grant.runId, systemPrompt: "Read fixture evidence.", input: "Read fixture evidence.",
    tools: registry, grant, maxSteps: 5, stepExecutionStrategy: strategy,
    ...(projection === undefined ? {} : { contextPolicy: { executionHistoryProjection: projection } }),
    emit: async event => {
      // A durable checkpoint can await a real schema update. The assembly must
      // rebuild from the current candidates without reapplying preferences.
      if (!refreshed && event.type === "step_execution.policy_applied") {
        refreshed = true;
        tools[2].inputSchema = { type: "object", properties: { changed: { type: "boolean" } } };
      }
    },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      observed.push(structuredClone(request.tools));
      assert.deepEqual(request.tools.map(tool => tool.name), names);
      calls++;
      return calls < 3 ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${calls}`, name: names[calls - 1], arguments: {} }] }
        : { content: "fixture complete", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(result.output, "fixture complete");
  assert.ok(new Set(preferred).size > 1);
  assert.deepEqual(observed[0], observed[1]);
  assert.deepEqual(observed[1], observed[2]);
  assert.deepEqual((observed[0][2].inputSchema as any).properties.changed, { type: "boolean" });
});

test("awaited availability changes remove tools immediately without restoring non-candidates", async () => {
  let available = true;
  let calls = 0;
  const tools: RuntimeTool<unknown>[] = ["z_current", "a_revoked", "never_granted"].map(name => ({ name,
    description: "Read fixture", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true,
    isAvailableInGrant: () => name !== "a_revoked" || available,
    parse: value => value, execute: async () => "fixture evidence" }));
  const grant = createCapabilityGrant({ runId: "wire-revoke", actorUserId: "tester", depth: 0,
    allowedToolNames: ["z_current", "a_revoked"], allowedSkillIds: [] });
  const result = await runAgentLoop({ runId: grant.runId, systemPrompt: "Read fixture.", input: "Read fixture.",
    tools: new ToolRegistry(tools), grant, maxSteps: 3,
    emit: async event => { if (event.type === "step_execution.policy_applied" && calls > 0) available = false; },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      assert.deepEqual(request.tools.map(tool => tool.name), calls === 0 ? ["z_current", "a_revoked"] : ["z_current"]);
      return calls++ === 0 ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "z_current", arguments: {} }] }
        : { content: "done", finishReason: "stop", toolCalls: [] };
    } },
  });
  assert.equal(result.output, "done");
});
