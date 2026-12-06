import assert from "node:assert/strict";
import test from "node:test";
import { localServiceEnvironment } from "../scripts/local-service-environment.mjs";

test("local Hosts and Web never inherit account administration or Router PG credentials from process or env files", () => {
  const contents = ["ACCOUNT_ADMIN_SERVICE_TOKEN=synthetic-file-secret\nPLATFORM_ADMIN_SUBJECTS=[]\nAGENTLOOP_ROUTER_STATE_DATABASE_URL=postgres://synthetic\nMODEL_SETTING=first\n",
    "ACCOUNT_SERVICE_DATABASE_URL=postgres://synthetic-account\nMODEL_SETTING=last\n"];
  const environment = { ACCOUNT_ADMIN_SERVICE_TOKEN: "synthetic-process-secret", AGENTLOOP_ROUTER_STATE_DRIVER: "postgres", MODEL_SETTING: "explicit", RUNTIME_ID: "host" };
  for (const role of ["host", "web"]) {
    const result = localServiceEnvironment(role, environment, contents);
    for (const key of ["ACCOUNT_ADMIN_SERVICE_TOKEN", "PLATFORM_ADMIN_SUBJECTS", "AGENTLOOP_ROUTER_STATE_DRIVER", "AGENTLOOP_ROUTER_STATE_DATABASE_URL", "ACCOUNT_SERVICE_DATABASE_URL"]) assert.equal(result[key], undefined);
    assert.equal(result.MODEL_SETTING, "explicit"); assert.equal(result.RUNTIME_ID, "host");
  }
  const router = localServiceEnvironment("router", environment, contents);
  assert.equal(router.ACCOUNT_ADMIN_SERVICE_TOKEN, "synthetic-process-secret");
  assert.equal(router.AGENTLOOP_ROUTER_STATE_DATABASE_URL, "postgres://synthetic");
  assert.equal(localServiceEnvironment("router", {}, contents).MODEL_SETTING, "last");
});

test("central model catalog keeps bootstrap provider credentials on Router only", () => {
  const environment = { PLATFORM_MODEL_CATALOG_ENABLED: "1", FIXTURE_MODEL_KEY: "synthetic-key", CONNECTOR_TOKEN: "synthetic-connector" };
  for (const role of ["host", "web"]) {
    const result = localServiceEnvironment(role, environment, [], { modelCredentialKeys: ["FIXTURE_MODEL_KEY"] });
    assert.equal(result.FIXTURE_MODEL_KEY, undefined); assert.equal(result.CONNECTOR_TOKEN, "synthetic-connector");
  }
  assert.equal(localServiceEnvironment("router", environment, [], { modelCredentialKeys: ["FIXTURE_MODEL_KEY"] }).FIXTURE_MODEL_KEY, "synthetic-key");
  assert.equal(localServiceEnvironment("host", { ...environment, PLATFORM_MODEL_CATALOG_ENABLED: "0" }, [], { modelCredentialKeys: ["FIXTURE_MODEL_KEY"] }).FIXTURE_MODEL_KEY, "synthetic-key");
});
