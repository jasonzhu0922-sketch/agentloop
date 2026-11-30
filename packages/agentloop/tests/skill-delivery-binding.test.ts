import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { WorkProductContext } from "../src/runtime/work-product-context.ts";
import { deriveCurrentDecisionView, projectCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { createDeliveryBindingTool } from "../src/tools/delivery-binding-tool.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const storeSnapshot = async (content: string) => ({ kind: "content_addressed" as const, path: "snapshot.json", format: "json" as const,
  sha256: createHash("sha256").update(content).digest("hex"), bytes: Buffer.byteLength(content), characters: content.length });
const target = { targetId: "report", purpose: "A report", kind: "document", format: "markdown" };
function context() { return new WorkProductContext("run", { goalId: "goal", goal: "Deliver", workspaceId: "workspace", deliveryTargets: [target], storeSnapshot }); }
function capture(products: WorkProductContext, n: number, result: unknown, toolName = "computer_run_command") {
  products.capture({ type: "tool.completed", data: { toolCallId: `call-${n}`, toolName, result: JSON.stringify(result), isError: false } });
}
const hash = "a".repeat(64);
function output(path = "z-report.md", sha256 = hash) { return { path, sha256, bytes: 20, changeType: "created" }; }

for (const id of ["205db05f", "438b37ec"]) test(`real Run ${id}: replay exact committed file/acceptance/stop events and repair selection without regeneration`, async () => {
  const fixture = JSON.parse(readFileSync(new URL(`./fixtures/work-product/skill-binding-${id}.json`, import.meta.url), "utf8"));
  const products = new WorkProductContext(fixture.runId, { goalId: fixture.goalId, goal: "Report", workspaceId: fixture.workspaceId,
    deliveryTargets: [{ ...fixture.target, targetId: fixture.target.id }], storeSnapshot });
  for (const event of fixture.events) products.capture(event);
  const facts = products.derive();
  if (id === "205db05f") {
    assert.equal(facts.semantics.deliveryTargets?.length, 1, "the exact correct stop-turn declaration repairs the binding");
    assert.equal(facts.semantics.deliveryTargets![0].versionId, "43f13327382099ebebe121c45208e40c3119e6f32ad90b0054367b29f8626ad6");
  } else {
    assert.equal(facts.semantics.deliveryTargets?.length, 0, "the invented version cannot bind");
    assert.ok(facts.semantics.rejected.some(rejection => rejection.reason === "unobserved_object_version"));
  }
  const file = facts.observations.objects.find(object => object.path.startsWith("reports/") && object.checks.some(check => check.binding === "current"))!;
  assert.ok(file);
  const grant = createCapabilityGrant({ actorUserId: "owner", runId: fixture.runId, depth: 0, allowedSkillIds: [], allowedToolNames: ["bind_delivery_target"], artifactTargetIds: [fixture.target.id] });
  const tool = createDeliveryBindingTool(products, grant);
  const selected = await tool.execute({ grant }, { targetId: fixture.target.id, artifacts: [{ path: file.path, versionId: file.currentVersionId }] });
  capture(products, 99, selected, "bind_delivery_target");
  assert.equal(products.derive().semantics.deliveryTargets?.[0].path, file.path);
  assert.equal(products.derive().semantics.deliveryTargets?.[0].versionId, file.currentVersionId);
  assert.equal(products.derive().observations.objects.length, facts.observations.objects.length);
});

test("formal output and checked unbound candidate survive a window full of support files", () => {
  const products = context();
  capture(products, 1, { exitCode: 0, fileChanges: [...Array.from({ length: 30 }, (_, n) => output(`a-support-${n}.md`)), output()],
    skillAction: { deliveryOutputs: [{ id: "report", paths: ["z-report.md"] }] } });
  const view = deriveCurrentDecisionView({ runId: "run", workProducts: products.derive() });
  assert.equal(projectCurrentDecisionView(view).workProducts.currentObjects[0].path, "z-report.md");
  assert.equal(view.workProducts.objects.length, 31);
  assert.deepEqual(view.currentGap.unboundDeliveryTargetIds, ["report"]);
});

test("structured selection rejects unknown target, stale version, incomplete identity, duplicates and cross-scope grants", async () => {
  const products = context(); capture(products, 1, { exitCode: 0, fileChanges: [output()] });
  const grant = createCapabilityGrant({ actorUserId: "owner", runId: "run", stepId: "step", depth: 0, allowedSkillIds: [], allowedToolNames: ["bind_delivery_target"], artifactTargetIds: ["report"] });
  const tool = createDeliveryBindingTool(products, grant);
  const member = { path: "z-report.md", versionId: products.derive().observations.objects[0].currentVersionId! };
  for (const value of [{ targetId: "unknown", artifacts: [member] }, { targetId: "report", artifacts: [{ ...member, versionId: "invented" }] },
    { targetId: "report", artifacts: [member, member] }, { targetId: "report", artifacts: [{ path: "missing.md", versionId: "missing" }] }]) {
    await assert.rejects(() => tool.execute({ grant }, value));
  }
  await assert.rejects(() => tool.execute({ grant: { ...grant, runId: "other" } }, { targetId: "report", artifacts: [member] }));
  assert.equal(products.derive().semantics.deliveryTargets?.length, 0);
});

test("stop declaration repair keeps execution available when a binding gap remains", async () => {
  const products = context(); capture(products, 1, { exitCode: 0, fileChanges: [output()] });
  const observed = products.derive().observations.objects[0];
  let calls = 0;
  const events: any[] = [];
  const result = await runAgentLoop({ runId: "run", systemPrompt: "Deliver the current report", input: "Deliver", maxSteps: 5,
    grant: createCapabilityGrant({ runId: "run", depth: 0, allowedSkillIds: [], allowedToolNames: [], artifactTargetIds: ["report"] }),
    tools: new ToolRegistry([]), initialWorkProductEvents: [{ type: "tool.completed", data: { toolName: "computer_run_command", toolCallId: "call-1", result: JSON.stringify({ exitCode: 0, fileChanges: [output()] }), isError: false } }],
    workProductContext: { goalId: "goal", goal: "Deliver", workspaceId: "workspace", deliveryTargets: [target], storeSnapshot },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      if (calls === 1) return { content: '<work_product_progress>{"updates":[{"kind":"delivery_target","targetId":"report","path":"z-report.md","versionId":"invented"}]}</work_product_progress>', finishReason: "stop", toolCalls: [] };
      if (calls === 2) {
        assert.doesNotMatch(request.runtimeContext!.content, /Do not request or emit tool calls\./);
        assert.ok(request.tools.some(tool => tool.name === "bind_delivery_target"));
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "select", name: "bind_delivery_target", arguments: { targetId: "report", artifacts: [{ path: observed.path, versionId: observed.currentVersionId }] } }] };
      }
      return { content: "The report is ready for independent assessment.", finishReason: "stop", toolCalls: [] };
    } }, emit: event => { events.push(event); },
    evaluateCandidate: async () => ({ approved: true, feedback: "fixture assessment" }),
  });
  assert.equal(calls, 3);
  assert.equal(events.filter(event => event.type === "tool.completed").length, 1);
  assert.equal(events.some(event => event.type === "candidate.repair_limit_blocked"), false);
  assert.match(result.output, /report/);
});

test("failed-origin, hashless and ambiguous observations never acquire delivery ownership", async () => {
  for (const [file, exitCode] of [[output(), 2], [{ path: "z-report.md", bytes: 20, changeType: "created" }, 0], [{ ...output(), bytes: 0 }, 0]] as const) {
    const products = context();
    capture(products, 1, { exitCode, fileChanges: [file, output("other.md")] });
    const grant = createCapabilityGrant({ actorUserId: "owner", runId: "run", depth: 0, allowedSkillIds: [], allowedToolNames: ["bind_delivery_target"], artifactTargetIds: ["report"] });
    const tool = createDeliveryBindingTool(products, grant);
    const object = products.derive().observations.objects.find(object => object.path === file.path)!;
    await assert.rejects(() => tool.execute({ grant }, { targetId: "report", artifacts: [{ path: object.path, versionId: object.currentVersionId }] }));
    assert.equal(products.derive().semantics.deliveryTargets?.length, 0);
  }
  const products = context();
  capture(products, 1, { exitCode: 0, fileChanges: [output(), output("other.md")], stdout: 'reports/z-report.md' });
  assert.equal(products.derive().semantics.deliveryTargets?.length, 0, "same format, stdout and a single target do not establish purpose");
});
