import { parseEnv } from "node:util";

/** Node env-file precedence, then remove control-plane authority from execution/UI processes. */
export function localServiceEnvironment(role, environment, envContents = [], { modelCredentialKeys = [] } = {}) {
  const fileEnvironment = Object.assign({}, ...envContents.map(content => parseEnv(content)));
  const merged = { ...fileEnvironment, ...environment };
  if (role !== "router") {
    if (merged.PLATFORM_MODEL_CATALOG_ENABLED === "1") for (const key of modelCredentialKeys) delete merged[key];
    for (const key of Object.keys(merged)) {
      if (key === "ACCOUNT_ADMIN_SERVICE_TOKEN" || key === "PLATFORM_ADMIN_SUBJECTS"
        || key.startsWith("ACCOUNT_SERVICE_DATABASE_") || key.startsWith("AGENTLOOP_ROUTER_STATE_")) delete merged[key];
    }
  }
  return merged;
}
