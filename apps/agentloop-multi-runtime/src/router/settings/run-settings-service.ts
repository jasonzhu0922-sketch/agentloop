import type { SqlConnection } from "@zhujun/agentloop";
import { AgentRegistry } from "../../platform/registry.ts";
import { canonicalJson, PlatformError } from "../../platform/contracts.ts";
import { parseRunSettings, assertRunSettingsPlacement, type RuntimeRunSettings, type RunSettingsSnapshot } from "../../shared/run-settings-contracts.ts";

/** SQL policy for next-start Hosts. Saving never mutates a live RunService. */
export class RunSettingsService {
  private readonly database: SqlConnection;
  private readonly registry: AgentRegistry;
  private readonly defaults: RuntimeRunSettings;
  constructor(database: SqlConnection, registry: AgentRegistry,
    defaults: RuntimeRunSettings = { assessmentMode: "advisory", promptLayout: "legacy" }) {
    this.database = database; this.registry = registry; this.defaults = parseRunSettings(defaults);
  }
  /** Run once at Router startup. Preserve the full previous policy in the audited CAS update. */
  async migrateReviewMode(): Promise<void> {
    const saved = await this.registry.get<{ schema: string; revision: number; assessmentMode: string; promptLayout: string }>("runtime-run-settings", "current");
    if (!saved || saved.schema === "agentloop.platformRunSettings/v2") return;
    if (saved.schema !== "agentloop.platformRunSettings/v1" || !["model", "auto_approve"].includes(saved.assessmentMode))
      throw new PlatformError("invalid_run_settings", 400);
    await this.save({ expectedRevision: saved.revision, promptLayout: saved.promptLayout,
      assessmentMode: saved.assessmentMode === "model" ? "advisory" : "auto_approve" }, "runtime-settings-migration");
  }
  async snapshot(): Promise<RunSettingsSnapshot> {
    return await this.registry.get<RunSettingsSnapshot>("runtime-run-settings", "current")
      ?? { schema: "agentloop.platformRunSettings/v2", revision: 0, saved: false, ...this.defaults };
  }
  async save(body: unknown, actor: string): Promise<RunSettingsSnapshot> {
    const value = body as RuntimeRunSettings & { expectedRevision: number };
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some(key => !["expectedRevision", "assessmentMode", "promptLayout"].includes(key))
      || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0) throw new PlatformError("invalid_run_settings", 400);
    let settings: RuntimeRunSettings;
    try { settings = parseRunSettings(value); } catch { throw new PlatformError("invalid_run_settings", 400); }
    await this.database.transaction(async () => {
      if (this.database.dialect === "postgres") await this.database.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get("agentloop.platform.model-catalog");
      const current = await this.snapshot();
      if (current.revision !== value.expectedRevision) throw new PlatformError("run_settings_revision_conflict", 409);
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
