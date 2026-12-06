import { PlatformError } from "../../platform/contracts.ts";
import type { AdminRuntimeNode, PlatformOperationsPort } from "../admin/ports/operations.ts";
import type { IntegrationSettingsService } from "./integration-settings-service.ts";
import { probeSecrets, safeProbeText, type IntegrationProbePayload, type IntegrationProbeResult } from "../../shared/integration-probe-contracts.ts";

export class IntegrationProbeService {
  private readonly settings: IntegrationSettingsService;
  private readonly operations: () => Promise<PlatformOperationsPort>;
  private readonly dispatch: (node: AdminRuntimeNode, payload: IntegrationProbePayload) => Promise<IntegrationProbeResult>;
  constructor(settings: IntegrationSettingsService, operations: () => Promise<PlatformOperationsPort>, dispatch: (node: AdminRuntimeNode, payload: IntegrationProbePayload) => Promise<IntegrationProbeResult>) {
    this.settings = settings; this.operations = operations; this.dispatch = dispatch;
  }
  async targets() { return (await this.operations()).runtimeNodes.map(({ id, status }) => ({ id, status })); }
  async run(body: unknown): Promise<IntegrationProbeResult> {
    const input = body as { runtimeId?: string };
    if (!input || typeof input.runtimeId !== "string") throw new PlatformError("invalid_integration_probe", 400);
    const node = (await this.operations()).runtimeNodes.find(node => node.id === input.runtimeId);
    if (!node || node.status !== "ready") throw new PlatformError("integration_probe_runtime_unavailable", 409);
    const payload = await this.settings.resolveProbe(body), start = Date.now();
    try {
      const result = await this.dispatch(node, payload);
      if (result.runtimeId !== node.id || result.kind !== payload.kind || !["success", "warning", "failure"].includes(result.status)
        || typeof result.summary !== "string" || !["initialize", "initialized", "tools/list", "search", "runtime"].includes(result.stage)
        || !Number.isSafeInteger(result.elapsedMs) || result.elapsedMs < 0 || !Number.isSafeInteger(result.checkedAt)) throw new Error("invalid_integration_probe_response");
      const secrets = probeSecrets(payload);
      // Project only the safe contract. Hosts cannot attach credential/config payloads to admin responses.
      return { kind: result.kind, status: result.status, runtimeId: node.id, stage: result.stage, elapsedMs: result.elapsedMs,
        checkedAt: result.checkedAt, summary: safeProbeText(result.summary, secrets),
        ...(typeof result.protocolVersion === "string" ? { protocolVersion: safeProbeText(result.protocolVersion, secrets, 64) } : {}),
        ...(Number.isSafeInteger(result.toolCount) && result.toolCount! >= 0 ? { toolCount: result.toolCount } : {}),
        ...(Array.isArray(result.toolNames) ? { toolNames: result.toolNames.filter(name => typeof name === "string").slice(0, 20).map(name => safeProbeText(name, secrets, 160)) } : {}),
        ...(Number.isSafeInteger(result.resultCount) && result.resultCount! >= 0 ? { resultCount: result.resultCount } : {}) };
    } catch (error) {
      return { kind: payload.kind, status: "failure", runtimeId: node.id, stage: "runtime", checkedAt: start, elapsedMs: Date.now() - start,
        summary: safeProbeText(error instanceof Error ? error.message : String(error), probeSecrets(payload)) };
    }
  }
}
