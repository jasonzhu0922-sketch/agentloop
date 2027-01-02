import { createHash } from "node:crypto";
import { canonicalJson, PlatformError } from "./contracts.ts";

/** Provider credentials may rotate; model semantics, endpoints and configuration references cannot drift within a Release. */
export function modelPolicyFingerprint(config: unknown): string {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new PlatformError("invalid_model_policy", 400);
  const value = config as Record<string, unknown>;
  const withoutCredentials = (catalog: unknown) => catalog && typeof catalog === "object" && !Array.isArray(catalog)
    ? Object.fromEntries(Object.entries(catalog).map(([key, entry]) => [key, entry && typeof entry === "object" ? Object.fromEntries(Object.entries(entry).filter(([name]) => name !== "apiKey")) : entry])) : catalog;
  return createHash("sha256").update(canonicalJson({ ...value, providers: withoutCredentials(value.providers), models: withoutCredentials(value.models) })).digest("hex");
}

export function deploymentFingerprint({deployment,release}:Pick<import("./deployment-config.ts").HostEntry,"deployment"|"release">) {
  return createHash("sha256").update(canonicalJson({deployment,release})).digest("hex");
}
