import assert from "node:assert/strict";
import test from "node:test";
import { resolveSkillDeliveryOutputs, canBindSkillDeliveryOutputs, type SkillExecutionAction } from "../src/skills/skill-execution-manifest.ts";

const action = (deliveryOutputs: NonNullable<SkillExecutionAction["deliveryOutputs"]>): SkillExecutionAction => ({
  id: "produce", description: "Formal producer", inputs: [], args: [], result: "Receipt", effect: "write",
  replayPolicy: "never", producesEvidenceKinds: [], deliveryOutputs,
});
const output = (id: string, kind?: string, required = false) => ({ id, pathInputs: [id], ...(kind && { kind }), required });
const normalize = (value: readonly { outputId: string; targetId: string }[]) => [...value].sort((a,b) => a.outputId.localeCompare(b.outputId));

test("the formal slot relation determines several outputs jointly, independently of declaration order", () => {
  const slots = [output("flexible", undefined, true), output("chart", "image", true)];
  const targets = [{ id: "figure", kind: "image" }, { id: "report", kind: "document" }];
  for (const orderedSlots of [slots, [...slots].reverse()]) for (const orderedTargets of [targets, [...targets].reverse()]) {
    const resolved = resolveSkillDeliveryOutputs(action(orderedSlots), orderedTargets);
    assert.equal(resolved.kind, "determined");
    assert.deepEqual(normalize(resolved.bindings), [{ outputId: "chart", targetId: "figure" }, { outputId: "flexible", targetId: "report" }]);
    assert.ok(canBindSkillDeliveryOutputs(action(orderedSlots), orderedTargets));
  }
});

test("a genuinely ambiguous relation does not choose by slot, target or file order", () => {
  const slots = [output("draft"), output("final")];
  const targets = [{ id: "one", kind: "document" }, { id: "two", kind: "document" }];
  for (const ordered of [targets, [...targets].reverse()]) {
    const resolved = resolveSkillDeliveryOutputs(action(slots), ordered);
    assert.equal(resolved.kind, "choice_required");
    assert.deepEqual(resolved.bindings, []);
  }
});

test("a partially determined relation asks only for the unresolved correspondence", () => {
  const resolved = resolveSkillDeliveryOutputs(action([output("image", "image"), output("text-a", "document"), output("text-b", "document")]),
    [{ id: "figure", kind: "image" }, { id: "one", kind: "document" }, { id: "two", kind: "document" }]);
  assert.equal(resolved.kind, "choice_required");
  assert.deepEqual(resolved.bindings, [{ outputId: "image", targetId: "figure" }]);
});

test("missing required output capacity makes the same operation inadmissible without creating targets", () => {
  const operation = action([output("one", "document", true), output("two", "document", true)]);
  const targets = [{ id: "single", kind: "document" }];
  assert.equal(resolveSkillDeliveryOutputs(operation, targets).kind, "incompatible");
  assert.equal(canBindSkillDeliveryOutputs(operation, targets), false);
  assert.deepEqual(targets, [{ id: "single", kind: "document" }]);
});

test("typed outputs can serve an open target without changing its constraints or choosing among peers", () => {
  const operation = action([{ ...output("report", "document", true), format: "pdf" }]);
  const open = { id: "original" };
  assert.deepEqual(resolveSkillDeliveryOutputs(operation, [open]), {
    kind: "determined", bindings: [{ outputId: "report", targetId: "original" }],
  });
  assert.equal(resolveSkillDeliveryOutputs(operation, [open, { id: "other" }]).kind, "choice_required");
  assert.deepEqual(open, { id: "original" });
});

test("support work and incompatible encodings cannot acquire a new delivery obligation", () => {
  const operation = action([{ ...output("report", "document"), format: "docx" }]);
  assert.deepEqual(resolveSkillDeliveryOutputs(operation, []), { kind: "determined", bindings: [] });
  assert.deepEqual(resolveSkillDeliveryOutputs(operation, [{ id: "pdf", kind: "document", format: "pdf" }]), { kind: "determined", bindings: [] });
  assert.equal(resolveSkillDeliveryOutputs(action([{ ...operation.deliveryOutputs![0]!, required: true }]),
    [{ id: "pdf", kind: "document", format: "pdf" }]).kind, "incompatible");
});
