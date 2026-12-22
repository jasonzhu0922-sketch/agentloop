import { parseRunSettings, type RunSettingsSnapshot } from "../../shared/run-settings-contracts.ts";
/** Load once per Host startup. Unknown old Router keeps the deployment policy. Other failures fail closed. */
export async function loadRouterRunSettings(options: { routerUrl: string; runtimeId: string; token: string; binding?: unknown; fetchImpl?: typeof fetch }): Promise<RunSettingsSnapshot | undefined> {
  const response = await (options.fetchImpl ?? fetch)(new URL("/v1/internal/run-settings", options.routerUrl), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
    body: JSON.stringify({ runtimeId: options.runtimeId, ...(options.binding ? { binding: options.binding } : {}) }),
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`router_run_settings_denied:${response.status}`);
  const text = await response.text(); if (text.length > 8192) throw new Error("router_run_settings_oversize");
  const value = JSON.parse(text) as RunSettingsSnapshot;
  parseRunSettings(value);
  if (value.schema !== "agentloop.platformRunSettings/v2" || !Number.isSafeInteger(value.revision) || value.revision < 0
    || typeof value.saved !== "boolean" || value.saved !== (value.revision > 0)) throw new Error("router_run_settings_invalid");
  return value;
}

/** A saved central value wins, including explicit legacy. An unsaved/old Router preserves deployment behavior. */
export function runtimeOptionsFromSettings(settings: RunSettingsSnapshot | undefined, deployment: {
  assessmentMode?: "auto_approve" | "advisory"; promptLayout?: "legacy" | "stable-prefix-v1" | "history-prefix-v1" | "history-prefix-v2";
}) {
  const selected = settings?.saved ? parseRunSettings(settings) : deployment;
  return { ...selected };
}
