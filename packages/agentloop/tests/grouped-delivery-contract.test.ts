import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveWorkProductObservations, type WorkProductToolEvent } from "../src/runtime/work-product-observations.ts";
import { deriveWorkProductSemantics, workProductDeclarationFromContent } from "../src/runtime/work-product-semantics.ts";
import { WorkProductContext } from "../src/runtime/work-product-context.ts";
import { createDeliveryBindingTool } from "./fixtures/legacy-delivery-binding.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { deliveryClaimsForCurrentTargetBindings } from "../src/runtime/delivery-candidate.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { acceptedCanonicalDelivery } from "../src/runtime/canonical-run-state.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const targets = [1, 2, 3].map(i => ({ targetId: `parts.${i}`, deliveryTargetId: "parts", purpose: "Three parts", kind: "document", format: "pdf" }));
const files = [1, 2, 3].map(i => ({ path: `part-${i}.pdf`, bytes: 100 + i, sha256: String(i).repeat(64) }));
function event(seq: number, toolName: string, result: unknown): WorkProductToolEvent {
  return { runId: "run", workspaceId: "workspace", seq, evidence: { toolCallId: `call-${seq}`, toolName, isError: false, result: JSON.stringify(result) } };
}
function command(seq: number, members = files, id = "parts") {
  return event(seq, "computer_run_command", { exitCode: 0, outputBindings: members.map(f => ({ targetId: id, path: f.path })),
    fileChanges: members.map(f => ({ ...f, changeType: "created" })) });
}
function registration(seq: number, members = files) {
  return event(seq, "register_artifacts", { schema: "agentloop.artifactRegistration/v1", artifacts: members.map(f => ({ ...f,
    artifactRef: `ar_${f.sha256}`, registration: { status: "registered" } })) });
}
function derive(events: WorkProductToolEvent[], admitted = targets) {
  const facts = deriveWorkProductObservations({ runId: "run", workspaceId: "workspace", events });
  return { facts, semantics: deriveWorkProductSemantics({ facts, goalId: "goal", declarations: [], deliveryTargets: admitted }) };
}
for (const mode of ["command", "registration"] as const) test(`one three-file delivery resolves all admitted instances via ${mode}`, () => {
  const events = mode === "command" ? [command(1)] : [registration(1)];
  const verifyEvents = files.map((f, i) => event(i + 2, "verify_artifact_acceptance", { schema: "agentloop.artifactAcceptance/v1", verdict: "accepted", artifact: f }));
  const { facts, semantics } = derive([...events, ...verifyEvents]);
  assert.deepEqual(semantics.deliveryTargets!.map(b => [b.targetId, b.deliveryTargetId, b.path]),
    targets.map((t, i) => [t.targetId, "parts", files[i].path]));
  const verify = verifyEvents.map(e => e.evidence);
  const claims = deliveryClaimsForCurrentTargetBindings(semantics.deliveryTargets!, [...events.map(e => e.evidence), ...verify], targets, facts);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].artifacts!.length, 3);
  const identity = (bindings: typeof semantics.deliveryTargets) => bindings!.map(b => [b.targetId, b.deliveryTargetId, b.path, b.sha256]);
  assert.deepEqual(identity(derive([mode === "command" ? command(1, [...files].reverse()) : registration(1, [...files].reverse())]).semantics.deliveryTargets), identity(semantics.deliveryTargets));
});

test("an incomplete replacement never borrows missing members from an older complete set", () => {
  for (const replacement of [command(2, files.slice(0, 2)), command(2, [...files, { ...files[0], path: "extra.pdf" }])]) {
    const { semantics } = derive([command(1), replacement]);
    assert.deepEqual(semantics.deliveryTargets, []);
    assert.equal(semantics.deliverySelections!.length, 3);
    assert.ok(semantics.deliverySelections!.every(s => !s.current));
  }
});

test("independent registrations accumulate a complete delivery without another binding or registration call", () => {
  const events = files.map((file, i) => registration(i + 1, [file]));
  assert.equal(derive(events.slice(0, 2)).semantics.deliveryTargets!.length, 0);
  const { semantics, facts } = derive(events);
  assert.equal(semantics.deliveryTargets!.length, 3);
  assert.equal(deliveryClaimsForCurrentTargetBindings(semantics.deliveryTargets!, events.map(e => e.evidence), targets, facts)[0].artifacts!.length, 3);
  assert.equal(derive([command(1), registration(2, files.slice(0, 1))]).semantics.deliveryTargets!.length, 3,
    "publishing one member must not revoke the complete explicitly selected set");
});

test("registration preserves the producer's allocation of instances and excludes unrelated files", () => {
  const members = [...files].reverse();
  const produced = command(1);
  const receipt = JSON.parse(produced.evidence.result);
  receipt.outputBindings = members.map((f, i) => ({ path: f.path, targetId: targets[i].targetId }));
  const observations = [{ ...produced, evidence: { ...produced.evidence, result: JSON.stringify(receipt) } },
    registration(2, [...files, { ...files[0], path: "working.pdf" }])];
  const { semantics } = derive(observations);
  assert.deepEqual(semantics.deliveryTargets!.map(b => [b.targetId, b.path, b.registrationToolCallId]),
    targets.map((t, i) => [t.targetId, members[i].path, "call-2"]));
});

test("a second compatible registration does not silently replace an earlier single-file choice", () => {
  const admitted = [{ ...targets[0], targetId: "summary", deliveryTargetId: "summary" }];
  const { semantics } = derive([registration(1, files.slice(0, 1)), registration(2, files.slice(1, 2))], admitted);
  assert.deepEqual(semantics.deliveryTargets, []);
});

test("registration cannot choose between independent same-format deliveries", () => {
  const ambiguous = [...targets, { ...targets[0], targetId: "other", deliveryTargetId: "other" }];
  assert.deepEqual(derive([registration(1)], ambiguous).semantics.deliveryTargets, []);
  assert.deepEqual(derive([command(1, files, "unknown")]).semantics.deliveryTargets, []);
});

test("explicit instance IDs and current physical identities retain their old contract", () => {
  const explicit = command(1);
  const result = JSON.parse(explicit.evidence.result);
  result.outputBindings = files.map((f, i) => ({ path: f.path, targetId: targets[i].targetId }));
  const bound = { ...explicit, evidence: { ...explicit.evidence, result: JSON.stringify(result) } };
  assert.equal(derive([bound]).semantics.deliveryTargets!.length, 3);
  const deletion = event(2, "computer_run_command", { exitCode: 0, fileChanges: [{ path: files[0].path, changeType: "deleted" }] });
  const { facts, semantics } = derive([bound, deletion]);
  assert.equal(semantics.deliveryTargets!.length, 2);
  assert.deepEqual(deliveryClaimsForCurrentTargetBindings(semantics.deliveryTargets!, [], targets, facts), []);
});

test("legacy declarations and the binding Tool resolve the same complete logical file set", async () => {
  const observed = command(1, files, "support");
  const products = new WorkProductContext("run", { workspaceId: "workspace", goalId: "goal", goal: "Three files", deliveryTargets: targets, storeSnapshot: async () => { throw new Error("Unused by fact derivation"); } });
  products.capture({ type: "tool.completed", data: { ...observed.evidence } });
  const facts = products.derive().observations;
  const artifacts = facts.objects.map(object => ({ path: object.path, versionId: object.currentVersionId! }));
  const grant = createCapabilityGrant({ actorUserId: "owner", runId: "run", depth: 0, allowedToolNames: [], allowedSkillIds: [], artifactTargetIds: targets.map(t => t.targetId) });
  const tool = createDeliveryBindingTool(products, grant);
  await assert.rejects(tool.execute({ grant }, { targetId: "parts", artifacts: artifacts.slice(0, 2) }), /complete admitted/);
  await assert.rejects(tool.execute({ grant }, { targetId: "unknown", artifacts }), /not admitted/);
  const receipt = await tool.execute({ grant }, { targetId: "parts", artifacts });
  const bound = derive([observed, event(2, "bind_delivery_target", receipt)]).semantics;
  assert.equal(bound.deliveryTargets!.length, 3);
  const declaration = workProductDeclarationFromContent({ runId: "run", workspaceId: "workspace", goalId: "goal", modelStep: 1,
    throughSeq: 1, content: `<work_product_progress>${JSON.stringify({ updates: [{ kind: "delivery_target", targetId: "parts", ...artifacts[0], artifacts }] })}</work_product_progress>` })!;
  const declared = deriveWorkProductSemantics({ facts, goalId: "goal", deliveryTargets: targets, declarations: [declaration] });
  assert.deepEqual(declared.deliveryTargets!.map(b => [b.targetId, b.path]), bound.deliveryTargets!.map(b => [b.targetId, b.path]));
  const partial = { ...declaration, payload: { updates: [{ kind: "delivery_target", targetId: "parts", ...artifacts[0], artifacts: artifacts.slice(0, 2) }] } };
  assert.equal(deriveWorkProductSemantics({ facts, goalId: "goal", deliveryTargets: targets, declarations: [partial] }).rejected[0].reason, "incomplete_delivery_target_set");
});

for (const assessmentMode of ["auto_approve", "advisory"] as const) for (const explicit of [false, true, "individual", "missing", "partial", "automatic"] as const) test(`real RunService completes a three-file target in its first round (${assessmentMode}, ${explicit === "automatic" ? "registered handles" : explicit === "partial" ? "partial selection" : explicit === "missing" ? "create only missing member" : explicit === "individual" ? "individual registration" : explicit ? "logical command binding" : "registration"})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "grouped-delivery-"));
  const filename = explicit === "missing" ? join(root, "group.sqlite") : ":memory:";
  let database = new AppDatabase(filename);
  let turns = 0, plans = 0;
  const goal = "Create three plain text parts";
  const paths = ["one.txt", "two.txt", "three.txt"];
  try {
    const create = () => withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot: root, skills: new SkillService(database), allowDirectWorkspaceCommands: true, assessmentMode, stepCandidateControl: explicit === "automatic" || explicit === "partial",
      assessorFactory: () => ({ assess: async input => {
        assert.equal(input.evidence.deliveryCandidate!.deliveryClaims[0].artifacts!.length, 3);
        return approvingTestAssessor().assess(input);
      } }),
      maxSteps: 10, compiledPlan: () => ({ plan: async () => {
        assert.equal(++plans, 1, "a completed file set must not start another planning round");
        return { goal, selectedSkillIds: [], steps: [{ id: "produce", objective: goal, dependencies: [], skillIds: [], targetIds: ["parts"],
          requiredCapabilities: ["workspace_artifact_write"], successCriteria: [{ id: "parts", description: goal, source: "task" }] }] };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: "resolve_conversation_turn", arguments: {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          taskIntent: { fileRequests: [{ targetId: "parts", purpose: goal, requestQuote: goal, expectedArtifactCount: 3, kind: "document", format: "txt" }] },
        } }] };
        if (++turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write", name: "computer_run_command", arguments: {
          command: "node", args: ["-e", `for (const p of ${JSON.stringify(explicit === "missing" ? paths.slice(0, 2) : paths)}) require('node:fs').writeFileSync(p, 'Part ' + p)`],
          outputBindings: (explicit === true || explicit === "automatic" ? paths : explicit === "partial" ? paths.slice(0, 2) : []).map(path => ({ targetId: "parts", path })),
        } }] };
        if (explicit === "missing" && turns === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "write-missing", name: "computer_run_command", arguments: {
          command: "node", args: ["-e", `require('node:fs').writeFileSync('three.txt', 'Part three.txt')`], outputBindings: [],
        } }] };
        const offset = explicit === "missing" ? 1 : 0;
        const registerTurn = 2 + offset;
        if (explicit !== "automatic" && explicit !== true && turns >= registerTurn && turns < registerTurn + (explicit === "individual" ? 3 : 1)) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `register-${turns}`, name: "register_artifacts", arguments: { files: (explicit === "individual" ? [paths[turns - registerTurn]] : paths).map(path => ({ path })) } }] };
        if (explicit === "automatic" || explicit === "partial") {
          const receipt = request.messages.find(item => item.role === "tool" && item.name === "register_artifacts");
          assert.ok(receipt);
          const artifactRefs = JSON.parse(receipt.content).artifacts.map((item: { artifactRef: string }) => item.artifactRef);
          assert.equal(artifactRefs.length, 3);
          return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "submit", name: "submit_step_candidate",
            arguments: { output: "Three files are ready.", ...(explicit === "partial" && { deliveries: [{ targetId: "parts", artifactRefs }] }) } }] };
        }
        return { content: "Three files are ready.", finishReason: "stop", toolCalls: [] };
      } }),
    });
    let runs = create();
    const run = await runs.executeConversation("owner", goal, { allowDangerousTools: true });
    const events = await runs.events("owner", run.id);
    assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type))));
    assert.equal(events.filter(e => e.type === "terminal.delivery_committed").length, 1);
    assert.equal(plans, 1);
    const registrations = events.filter(e => e.type === "tool.planned" && e.data.toolName === "register_artifacts");
    assert.equal(registrations.length, explicit === "individual" ? 3 : 1);
    assert.equal(!!registrations[0]!.data.runtimeOwned, explicit === "automatic" || explicit === true);
    assert.equal(turns, explicit === "automatic" || explicit === true ? 2 : 3 + (explicit === "individual" ? 2 : explicit === "missing" ? 1 : 0));
    assert.equal(events.some(e => e.type === "round.next.started"), false);
    assert.equal(events.some(e => e.type === "artifact.delivery_binding.unbound"), explicit === "partial");
    if (explicit === "missing") {
      const writes = events.filter(e => e.type === "tool.completed" && e.data.toolName === "computer_run_command").map(e => JSON.parse(String(e.data.result)));
      assert.equal(writes.length, 2);
      assert.deepEqual(writes.map(write => write.fileChanges.map(file => file.path).sort()), [["one.txt", "two.txt"], ["three.txt"]]);
      await runs.closeRunEvents();
      await database.close();
      database = new AppDatabase(filename);
      runs = create();
    }
    const target = (await new CanonicalRunStateRepository(database).get(run.id)).targets.parts;
    assert.equal(acceptedCanonicalDelivery(target)!.artifacts!.length, 3);
    const artifacts = await runs.processArtifacts("owner", run.id);
    assert.equal(artifacts.length, 3);
    for (const artifact of artifacts) assert.equal((await runs.readProcessArtifact("owner", run.id, artifact.id)).content.toString(), `Part ${artifact.path}`);
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});
