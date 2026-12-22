/** Current platform layout is Runtime-owned, not an administrator choice. */
export const PLATFORM_PROMPT_LAYOUT = "history-prefix-v2" as const;

/** Platform Runtime policy; independent of model profiles and provider parameters. */
export interface RuntimeRunSettings {
  assessmentMode: "auto_approve" | "advisory";
  promptLayout: "legacy" | "stable-prefix-v1" | "history-prefix-v1" | "history-prefix-v2";
}
export interface RunSettingsSnapshot extends RuntimeRunSettings {
  schema: "agentloop.platformRunSettings/v2";
  revision: number;
  saved: boolean;
  updatedAt?: number;
}
export interface ActiveRunSettings {
  revision: number;
  assessmentMode: RuntimeRunSettings["assessmentMode"];
  /** Absent for an old Host whose per-model layout has not been unified. */
  promptLayout?: RuntimeRunSettings["promptLayout"];
}
export function parseRunSettings(value: unknown): RuntimeRunSettings {
  const item = value as RuntimeRunSettings;
  if (!item || !["auto_approve", "advisory"].includes(item.assessmentMode)
    || !["legacy", "stable-prefix-v1", "history-prefix-v1", "history-prefix-v2"].includes(item.promptLayout)) throw new TypeError("invalid_run_settings");
  return { assessmentMode: item.assessmentMode, promptLayout: item.promptLayout };
}
export function parseActiveRunSettings(value: unknown): ActiveRunSettings {
  const item = value as ActiveRunSettings;
  const settings = parseRunSettings({ ...item, promptLayout: item?.promptLayout ?? "legacy" });
  if (!item || !Number.isSafeInteger(item.revision) || item.revision < 0) throw new TypeError("invalid_run_settings_revision");
  return { revision: item.revision, assessmentMode: settings.assessmentMode, ...(item.promptLayout === undefined ? {} : { promptLayout: settings.promptLayout }) };
}
/** Validate deployment/model placement, including retained catalog revisions. No provider secrets needed. */
export function assertRunSettingsPlacement(settings: RuntimeRunSettings, configuration: any): void {
  if (settings.promptLayout === "legacy") return;
  for (const model of Object.values(configuration?.models ?? {}) as any[]) {
    const provider = configuration?.providers?.[model.providerKey];
    if ((model.runtimeContextPlacement ?? provider?.runtimeContextPlacement) === "user-envelope") throw new TypeError("run_settings_placement_conflict");
  }
}
