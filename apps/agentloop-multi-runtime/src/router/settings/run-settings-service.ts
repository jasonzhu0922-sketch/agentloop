import type { SqlConnection } from "@zhujun/agentloop";
import { AgentRegistry } from "../../platform/registry.ts";
import { canonicalJson, PlatformError } from "../../platform/contracts.ts";
import { PLATFORM_PROMPT_LAYOUT, parseRunSettings, assertRunSettingsPlacement, type RuntimeRunSettings, type RunSettingsSnapshot } from "../../shared/run-settings-contracts.ts";

/** SQL policy for next-start Hosts. Saving never mutates a live RunService. */
export class RunSettingsService {
  private readonly database: SqlConnection;
  private readonly registry: AgentRegistry;
  private readonly defaults: RuntimeRunSettings;
  constructor(database: SqlConnection, registry: AgentRegistry,
    defaults: Pick<RuntimeRunSettings, "assessmentMode"> = { assessmentMode: "advisory" }) {
    this.database = database; this.registry = registry; this.defaults = parseRunSettings({ ...defaults, promptLayout: PLATFORM_PROMPT_LAYOUT });
  }
  /** One-time audited migration; live Hosts retain their previously loaded policy. */
  async migratePolicy(): Promise<void> {
    const saved = await this.registry.get<{ schema: string; revision: number; assessmentMode: string; promptLayout: string }>("runtime-run-settings", "current");
    if (!saved) return;
    const mode = saved.schema === "agentloop.platformRunSettings/v1" && saved.assessmentMode === "model"
      ? "advisory" : saved.assessmentMode;
    if (!["agentloop.platformRunSettings/v1", "agentloop.platformRunSettings/v2"].includes(saved.schema)
      || !["advisory", "auto_approve"].includes(mode)
      || !["legacy", "stable-prefix-v1", "history-prefix-v1", PLATFORM_PROMPT_LAYOUT].includes(saved.promptLayout))
      throw new PlatformError("invalid_run_settings", 400);
    if (saved.schema === "agentloop.platformRunSettings/v2" && saved.promptLayout === PLATFORM_PROMPT_LAYOUT) return;
    await this.save({ expectedRevision: saved.revision, assessmentMode: mode }, "runtime-settings-migration");
  }
  async snapshot(): Promise<RunSettingsSnapshot> {
    return await this.registry.get<RunSettingsSnapshot>("runtime-run-settings", "current")
      ?? { schema: "agentloop.platformRunSettings/v2", revision: 0, saved: false, ...this.defaults };
  }
  async save(body: unknown, actor: string): Promise<RunSettingsSnapshot> {
    const value = body as Pick<RuntimeRunSettings, "assessmentMode"> & { expectedRevision: number };
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some(key => !["expectedRevision", "assessmentMode"].includes(key))
      || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0) throw new PlatformError("invalid_run_settings", 400);
    let settings: RuntimeRunSettings;
    try { settings = parseRunSettings({ ...value, promptLayout: PLATFORM_PROMPT_LAYOUT }); } catch { throw new PlatformError("invalid_run_settings", 400); }
    await this.database.transaction(async () => {
      if (this.database.dialect === "postgres") await this.database.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get("agentloop.platform.model-catalog");
      const current = await this.snapshot();
      if (current.revision !== value.expectedRevision) throw new PlatformError("run_settings_revision_conflict", 409);
      if (current.saved && current.schema === "agentloop.platformRunSettings/v2"
        && current.assessmentMode === settings.assessmentMode && current.promptLayout === settings.promptLayout) return;
      for (const catalog of await this.registry.list<{ configuration: unknown }>("model-catalog-revision")) {
        try { assertRunSettingsPlacement(settings, catalog.configuration); } catch { throw new PlatformError("run_settings_placement_conflict", 400); }
      }
      const next: RunSettingsSnapshot = { schema: "agentloop.platformRunSettings/v2", revision: current.revision + 1,
        saved: true, ...settings, updatedAt: Date.now() };
      if (current.saved) {
        const result = await this.database.prepare("UPDATE mr_platform_records SET payload = ? WHERE kind = ? AND id = ? AND payload = ?")
          .run(canonicalJson(next), "runtime-run-settings", "current", canonicalJson(current));
        if (Number(result.changes) !== 1) throw new PlatformError("run_settings_revision_conflict", 409);
      } else {
        try { await this.database.prepare("INSERT INTO mr_platform_records(kind, id, payload) VALUES (?, ?, ?)").run("runtime-run-settings", "current", canonicalJson(next)); }
        catch (error) {
          const code = String((error as { code?: string }).code ?? "");
          if (["23505", "ER_DUP_ENTRY", "ERR_SQLITE_ERROR"].includes(code)) throw new PlatformError("run_settings_revision_conflict", 409);
          throw error;
        }
      }
      await this.registry.audit(actor, "runtime.settings.update", "runtime-settings", { before: current, after: next });
    });
    return this.snapshot();
  }
}
