import assert from "node:assert/strict";
import test from "node:test";

test("Release model policy allows credential rotation and rejects semantic/endpoint drift", async () => {
  const { modelPolicyFingerprint } = await import("../src/platform/release-policy.ts");
  const original = { defaultModelKey: "one", providers: { p: { baseUrl: "https://fixture.example.test", apiKey: "synthetic-old" } }, models: { one: { providerKey: "p", providerModel: "one" } } };
  assert.equal(modelPolicyFingerprint(original), modelPolicyFingerprint({ ...original, providers: { p: { ...original.providers.p, apiKey: "synthetic-rotated" } } }));
  assert.notEqual(modelPolicyFingerprint(original), modelPolicyFingerprint({ ...original, models: { one: { providerKey: "p", providerModel: "changed" } } }));
});
