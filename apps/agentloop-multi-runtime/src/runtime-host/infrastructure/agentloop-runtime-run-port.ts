import type { RunService } from "@zhujun/agentloop";
import type {
  RuntimeRunUsage,
  RuntimeArtifact,
  RuntimeArtifactPreview,
  RuntimeCommandOutput,
  RuntimeHumanLoopRequest,
  RuntimeHumanLoopResponse,
  RuntimeRecoveryDetail,
  RuntimeRunEvent,
  RuntimeRoundHistoryEntry,
  RuntimeToolArguments,
} from "../../shared/contracts.ts";
import type { RuntimeHostRun, RuntimeHostRunPort, RuntimeRunCheckpoint } from "../ports/runtime-run-port.ts";

/** Infrastructure adapter from the AgentLoop kernel to the Host application port. */
export class AgentLoopRuntimeRunPort implements RuntimeHostRunPort {
  private readonly runs: RunService;
  // Retain only small lifecycle receipts, never prompts, outputs or tool payloads.
  private readonly usageCache = new Map<string, { cursor: number; events: RuntimeRunEvent[]; usage: RuntimeRunUsage }>();
  private readonly usageLoads = new Map<string, Promise<RuntimeRunUsage>>();
  private readonly artifacts: Pick<RunService, "processArtifacts" | "readProcessArtifact" | "previewProcessArtifact">;

  constructor(runs: RunService, artifacts?: AgentLoopRuntimeRunPort["artifacts"]) {
    this.runs = runs;
    this.artifacts = artifacts ?? runs;
  }

  async ensureConversation(actorUserId: string, conversationId: string, input: string): Promise<void> {
    await this.runs.ensureConversation(actorUserId, conversationId, input);
  }

  async startConversation(actorUserId: string, input: unknown, options?: {
    readonly conversationId?: string;
    readonly sourceIds?: readonly string[];
    readonly connectorConnectionIds?: readonly string[];
    readonly allowDangerousTools?: boolean;
    readonly modelKey?: string;
  }, persistence?: { persist(run: { id: string; ownerUserId: string; conversationId?: string }): Promise<void> }): Promise<RuntimeHostRun> {
    return await this.runs.startConversation(actorUserId, input, options, persistence);
  }

  async get(actorUserId: string, runId: string): Promise<RuntimeHostRun> {
    const run = await this.runs.get(actorUserId, runId);
    return { ...run, usage: await this.runUsage(actorUserId, runId) };
  }

  private runUsage(actorUserId: string, runId: string): Promise<RuntimeRunUsage> {
    const key = JSON.stringify([actorUserId, runId]);
    const pending = this.usageLoads.get(key);
    if (pending) return pending;
    const load = (async () => {
      const prior = this.usageCache.get(key);
      const events = await this.runs.eventsAfter(actorUserId, runId, prior?.cursor ?? 0);
      const receipts = [...(prior?.events ?? []), ...events.filter(event =>
        event.type === "model.request.started" || event.type === "model.request.completed" || event.type === "model.request.failed")
        .map(event => ({ seq: event.seq, type: event.type, createdAt: event.createdAt,
          data: { usage: event.data.usage, cacheUsageReporting: event.data.cacheUsageReporting } }))];
      const usage = events.length || !prior ? summarizeRunUsage(receipts) : prior.usage;
      this.usageCache.delete(key);
      this.usageCache.set(key, { cursor: events.at(-1)?.seq ?? prior?.cursor ?? 0, events: receipts, usage });
      if (this.usageCache.size > 100) this.usageCache.delete(this.usageCache.keys().next().value!);
      return usage;
    })().finally(() => this.usageLoads.delete(key));
    this.usageLoads.set(key, load);
    return load;
  }

  submitInput(actorUserId: string, runId: string, input: { requestId: string; text: string }) { return this.runs.submitInput(actorUserId, runId, input); }
  inputMessages(actorUserId: string, runId: string) { return this.runs.inputMessages(actorUserId, runId); }

  async roundHistory(actorUserId: string, runId: string): Promise<readonly RuntimeRoundHistoryEntry[]> {
    const history = await this.runs.roundHistory(actorUserId, runId);
    return history.map((round) => ({
      ...(round.roundScope === undefined ? {} : { roundScope: round.roundScope }),
      roundNumber: round.roundNumber,
      status: round.status,
      ...(round.planId === undefined ? {} : { planId: round.planId }),
      revision: round.revision,
      ...(round.result === undefined ? {} : {
        result: {
          ...round.result,
          output: round.result.output.length <= 8_000 ? round.result.output : `${round.result.output.slice(0, 7_999)}...`,
        },
      }),
    }));
  }

  async cancel(actorUserId: string, runId: string): Promise<RuntimeHostRun> {
    return await this.runs.cancel(actorUserId, runId);
  }

  async events(actorUserId: string, runId: string): Promise<readonly RuntimeRunEvent[]> {
    return await this.runs.events(actorUserId, runId);
  }

  async latestEvent(actorUserId: string, runId: string): Promise<RuntimeRunEvent | undefined> {
    return await this.runs.latestEvent(actorUserId, runId);
  }

  async processArtifacts(actorUserId: string, runId: string): Promise<readonly RuntimeArtifact[]> {
    return await this.artifacts.processArtifacts(actorUserId, runId);
  }

  async readProcessArtifact(actorUserId: string, runId: string, artifactId: string): Promise<{ readonly artifact: RuntimeArtifact; readonly content: Uint8Array }> {
    return await this.artifacts.readProcessArtifact(actorUserId, runId, artifactId);
  }

  async previewProcessArtifact(actorUserId: string, runId: string, artifactId: string): Promise<RuntimeArtifactPreview> {
    return await this.artifacts.previewProcessArtifact(actorUserId, runId, artifactId);
  }

  async readCommandOutput(actorUserId: string, runId: string, toolCallId: string, stream: "stdout" | "stderr"): Promise<RuntimeCommandOutput> {
    return await this.runs.readCommandOutput(actorUserId, runId, toolCallId, stream);
  }

  async readToolArguments(actorUserId: string, runId: string, toolCallId: string): Promise<RuntimeToolArguments> {
    return await this.runs.readToolArguments(actorUserId, runId, toolCallId);
  }

  async advanceRecovery(actorUserId: string, runId: string): Promise<RuntimeRecoveryDetail> {
    return await this.runs.advanceRecovery(actorUserId, runId);
  }

  async resumeRecovery(actorUserId: string, runId: string): Promise<RuntimeHostRun> {
    return await this.runs.resumeRecovery(actorUserId, runId);
  }

  async checkpointForRun(actorUserId: string, runId: string): Promise<RuntimeRunCheckpoint | undefined> {
    return await this.runs.checkpointForRun(actorUserId, runId);
  }

  async startFromCheckpoint(actorUserId: string, checkpointId: string): Promise<RuntimeHostRun> {
    return await this.runs.startFromCheckpoint(actorUserId, checkpointId);
  }

  async currentHumanLoop(actorUserId: string, runId: string): Promise<RuntimeHumanLoopRequest | undefined> {
    return await this.runs.currentHumanLoop(actorUserId, runId);
  }

  async respondHumanLoop(actorUserId: string, runId: string, requestId: string, value: unknown, expectedRevision: unknown): Promise<RuntimeHumanLoopResponse> {
    return await this.runs.respondHumanLoop(actorUserId, runId, requestId, value, expectedRevision);
  }
}

/** Count only request lifecycle receipts; phase events repeat the same usage. */
export function summarizeRunUsage(events: readonly RuntimeRunEvent[]): RuntimeRunUsage {
  let started = 0, completed = 0, failed = 0, reported = 0, cacheReported = 0, cacheReadCovered = 0;
  const sums: Record<string, number> = {};
  const seen = new Set<number>();
  const number = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  for (const event of events) {
    if (seen.has(event.seq)) continue;
    seen.add(event.seq);
    if (event.type === "model.request.started") started++;
    if (event.type === "model.request.failed") failed++;
    if (event.type !== "model.request.completed") continue;
    completed++;
    const usage = event.data.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") continue;
    if (number(usage.inputTokens) && number(usage.outputTokens)) reported++;
    for (const key of ["inputTokens", "outputTokens"]) if (number(usage[key])) sums[key] = (sums[key] ?? 0) + usage[key];
    // Derive total per request only when both sides are reported. Never add cache
    // reads again: they are already part of inputTokens.
    const total = number(usage.totalTokens) ? usage.totalTokens
      : number(usage.inputTokens) && number(usage.outputTokens) ? usage.inputTokens + usage.outputTokens : undefined;
    if (total !== undefined) sums.totalTokens = (sums.totalTokens ?? 0) + total;
    if (event.data.cacheUsageReporting === "reported") {
      cacheReported++;
      for (const key of ["cacheReadInputTokens", "cacheWriteInputTokens"]) if (number(usage[key])) sums[key] = (sums[key] ?? 0) + usage[key];
      if (number(usage.inputTokens) && number(usage.cacheReadInputTokens) && usage.cacheReadInputTokens <= usage.inputTokens) {
        cacheReadCovered++;
        sums.cacheReadCoveredInputTokens = (sums.cacheReadCoveredInputTokens ?? 0) + usage.inputTokens;
        sums.cacheReadCoveredTokens = (sums.cacheReadCoveredTokens ?? 0) + usage.cacheReadInputTokens;
      }
    }
  }
  return { requestCount: Math.max(started, completed + failed), completedRequests: completed, failedRequests: failed,
    reportedRequests: reported, cacheReportedRequests: cacheReported, cacheReadCoveredRequests: cacheReadCovered, ...sums };
}
