import assert from "node:assert/strict";
import test from "node:test";
import { encodeSelectedContext } from "../src/runtime/selected-context-encoding.ts";
import { shareStageContextValues, USER_AUTHORITY_COPIES } from "../src/runtime/stage-context-sharing.ts";

function expand(view: Record<string, unknown>): any {
  const visit = (value: any): any => {
    if (value?.schema === "agentloop.assessmentEvidenceReference/v1") {
      const target = value.ref.slice(2).split("/").reduce((node: any, key: string) => node[key.replaceAll("~1", "/").replaceAll("~0", "~")], view);
      assert.notEqual(target, undefined);
      return visit(target);
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "contextEncoding").map(([key, child]) => [key, visit(child)]));
    return value;
  };
  return visit(view);
}

for (const phase of ["resolver", "planning", "execution", "recovery"])
test(`${phase}: exact selected values share one primary copy and reconstruct without facts or rights changing`, () => {
  const value = { zero: 0, no: false, empty: "", explicit: null, rows: Array.from({ length: 40 }, (_, i) => ({ id: i,
    date: "2026-11-01", value: i, caveat: "November scope only; source coverage outside this scope remains unknown." })) };
  const input = { primary: { ...value, identity: "source-A", version: 2 },
    secondary: { ...value, identity: "source-B", version: 2 }, selected: value,
    historical: { ...value, identity: "source-A", version: 1 },
    raw: '{"duplicate":1,"duplicate":2}', userAuthority: { originalUserInput: "Exact current user constraint." } };
  const before = structuredClone(input), result = encodeSelectedContext(input, ["primary", "userAuthority"]);
  assert.equal(result.applied, true);
  assert.ok(result.encodedCharacters < result.originalCharacters / 2);
  assert.deepEqual(result.view.primary, input.primary);
  assert.deepEqual(result.view.userAuthority, input.userAuthority);
  assert.equal((result.view.secondary as any).identity, "source-B");
  assert.equal((result.view.historical as any).version, 1);
  assert.deepEqual(expand(result.view), input);
  assert.deepEqual(input, before);
});

test("small contexts retain the exact existing shape when reference instructions cost more than they save", () => {
  for (const input of [{ current: "small", old: "small" }, { current: { name: "A" }, old: { name: "B" } },
    { constraint: "One exact long constraint. ".repeat(30) }]) {
    const result = encodeSelectedContext(input);
    assert.equal(result.applied, false);
    assert.equal(result.view, input);
    assert.equal(result.originalCharacters, result.encodedCharacters);
  }
});

test("new owner versions and changed scopes are reconstructed independently on the next boundary", () => {
  const text = "Exact required contents from the current scope. ".repeat(70);
  const input = { current: { version: 1, scope: "November", text }, old: { version: 1, scope: "November", text } };
  const before = encodeSelectedContext(input, ["current"]);
  const changed = { current: { version: 2, scope: "December", text: text + "new value" }, old: input.old };
  const after = encodeSelectedContext(changed, ["current"]);
  assert.deepEqual(expand(before.view), input);
  assert.deepEqual(expand(after.view), changed);
  assert.deepEqual(after.view.current, changed.current);
  assert.equal(Object.hasOwn(after.view, "contextEncoding"), false, "distinct values provide no encoding win");
  assert.equal(encodeSelectedContext({ ...input, contextEncoding: { instruction: "existing owner" } }).applied, false);
});

test("phase-declared authority copies keep the current requirement direct even inside a protected root", () => {
  const text = "Exact November scope; preserve the given source and explicit limits. ".repeat(80);
  const input = { userAuthority: { originalUserInput: text, currentUserInput: text, amendments: [], humanLoopAnswers: [], decisionLedger: [] } };
  const result = encodeSelectedContext(input, ["userAuthority"], USER_AUTHORITY_COPIES);
  assert.equal(result.applied, true);
  assert.equal((result.view.userAuthority as any).currentUserInput, text);
  assert.deepEqual((result.view.userAuthority as any).originalUserInput,
    { schema: "agentloop.assessmentEvidenceReference/v1", ref: "#/userAuthority/currentUserInput" });
  assert.deepEqual(expand(result.view), input);
  const amended = { userAuthority: { ...input.userAuthority, currentUserInput: text + "Use December instead." } };
  assert.deepEqual(expand(encodeSelectedContext(amended, ["userAuthority"], USER_AUTHORITY_COPIES).view), amended);
});

test("typed copy relationships reject self references, replaced anchors and unsafe paths", () => {
  const value = { long: "exact content ".repeat(100) };
  assert.throws(() => shareStageContextValues({ a: value }, [{ primary: ["a", "long"], duplicate: ["a"] }]), /own primary/);
  assert.throws(() => shareStageContextValues({ a: value, b: value, c: value }, [
    { primary: ["a", "long"], duplicate: ["b", "long"] }, { primary: ["c"], duplicate: ["a"] },
  ]), /prior primary/);
  assert.throws(() => shareStageContextValues({}, [{ primary: ["__proto__"], duplicate: ["x"] }]), /Invalid/);
});
