import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultPlanner } from "../src/index.ts";

test("the selected purpose owns static planning guidance, free of runtime values", () => {
  const planner = createDefaultPlanner();
  const view = { goal: "private goal", facts: { x: "private input" }, userText: "private text",
    scope: "initial" as const, targetIds: ["private id"], skills: [] };
  const methods = planner.prepare({ ...view, purpose: "methods" });
  const graph = planner.prepare({ ...view, purpose: "work_graph" });
  assert.equal(methods.kind, "model");
  assert.equal(graph.kind, "model");
  assert.match(methods.prompt.instructions, /Select a method/);
  assert.equal(methods.prompt.contractLines, undefined);
  assert.match(graph.prompt.instructions, /on-demand work-graph Planner/);
  const contract = graph.prompt.contractLines!.join("\n");
  assert.match(contract, /agentloop\.planDraft\/v2/);
  assert.match(contract, /Keep optional inspections nonblocking/);
  assert.match(contract, /do not invent independent audits, certificates or verification obligations from tool availability/);
  assert.doesNotMatch(JSON.stringify([methods, graph]), /private (goal|text|input|id)/);
});
