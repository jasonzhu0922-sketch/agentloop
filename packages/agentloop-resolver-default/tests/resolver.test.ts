import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultResolver } from "../src/index.ts";
import type { ResolverView } from "@zhujun/agentloop/module-api/resolver";

const resolver = createDefaultResolver();
function prompt(changes: Partial<ResolverView> = {}) {
  const view = Object.freeze({ purpose: "conversation" as const, userText: "private input",
    facts: Object.freeze({ fact: "private fact" }), hasHistory: false, historyReviewOnly: false,
    reconstructing: false, ...changes });
  const prepared = resolver.prepare(view, Object.freeze({ feedback: "private feedback" }));
  assert.equal(prepared.kind, "model");
  assert.doesNotMatch(prepared.prompt.instructions, /private (input|fact|feedback)/);
  return prepared.prompt.instructions;
}

test("each purpose supplies only its static instructions", () => {
  assert.equal(resolver.descriptor.contract, "resolver/v4");
  assert.deepEqual(resolver.descriptor.purposes, ["first_decision", "conversation", "run_input", "input_conflict"]);
  const standard = prompt();
  assert.match(standard, /explicit requests for sources, verification, or current information/i);
  assert.match(standard, /A tool-free resolver is not an unavailable service/);
  const opening = prompt({ purpose: "first_decision" });
  for (const instructions of [standard, opening]) assert.match(instructions, /memoryIntents/);
  assert.notEqual(opening, standard);
  const steer = prompt({ purpose: "run_input", hasHistory: true });
  assert.match(steer, /Interpret one user message/);
  assert.doesNotMatch(steer, /memoryIntents|historyReconstruction/);
});

test("history discovery, restricted review and reconstruction stay separate", () => {
  assert.doesNotMatch(prompt(), /historyReconstruction|untrusted discovery/);
  assert.match(prompt({ hasHistory: true }), /untrusted discovery/);
  assert.match(prompt({ hasHistory: true, reconstructing: true }), /historyReconstruction/);
  const review = prompt({ hasHistory: true, historyReviewOnly: true });
  assert.match(review, /only the disputed historical input/);
  assert.doesNotMatch(review, /memoryIntents/);
});

test("first decision owns a complete answer without turning classification into delivery", () => {
  const opening = prompt({ purpose: "first_decision" });
  assert.match(opening, /answer alternative submits the complete response itself/);
  assert.match(opening, /work alternative records remaining work, optional method choices and user constraints together/);
  assert.match(opening, /Choose the schema alternative by what remains to be done/);
  assert.match(opening, /Preserve user-mandated methods regardless of availability/);
  assert.match(opening, /source requirements and supplied prior preferences/);
  assert.match(opening, /timeRequirements.*Runtime alone computes relative dates/);
  assert.match(opening, /durable memory, record its proposals in work/);
  assert.match(opening, /Runtime supplies memoryAction, memory schema and canonicalKey/);
  assert.doesNotMatch(opening, /Classify the requested outcome before considering feasibility/);
});
