import { parseEnv } from "node:util";

/** Node env-file precedence, then remove control-plane authority from execution/UI processes. */
export function localServiceEnvironment(role, environment, envContents = []) {
  const fileEnvironment = Object.assign({}, ...envContents.map(content => parseEnv(content)));
  const merged = { ...fileEnvironment, ...environment };
  if (role !== "router") {
    for (const key of Object.keys(merged)) {
      if (key === "ACCOUNT_ADMIN_SERVICE_TOKEN" || key === "PLATFORM_ADMIN_SUBJECTS"
        || key.startsWith("ACCOUNT_SERVICE_DATABASE_") || key.startsWith("AGENTLOOP_ROUTER_STATE_")) delete merged[key];
    }
  }
  return merged;
}
