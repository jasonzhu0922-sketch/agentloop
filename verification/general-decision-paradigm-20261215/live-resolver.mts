import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { AppDatabase, RunService } from "@zhujun/agentloop";
import { SkillService } from "/Users/zhujun/coding/agentloop/packages/agentloop/src/skills/skill-service.ts";
import { singleStepTestPlanner, approvingTestAssessor } from "/Users/zhujun/coding/agentloop/packages/agentloop/tests/runtime-test-helpers.ts";
import { ModelSettings } from "/Users/zhujun/coding/data-agent/src/model-settings.ts";

const repoRoot = "/Users/zhujun/coding/agentloop";
const dataAgentRoot = "/Users/zhujun/coding/data-agent";
const mode = process.argv[2];
const repairMode = typeof mode === "string" && mode.startsWith("repair-candidate");
if (mode !== "baseline" && mode !== "candidate" && !repairMode) throw new Error("Pass baseline, candidate, or repair-candidate-<attempt>");
const mockSeedForFinalCheck = mode === "repair-candidate-followup3";
const maxProviderRequests = mockSeedForFinalCheck ? 2 : repairMode ? 5 : 6;
const outputRoot = join(repoRoot, "verification/general-decision-paradigm-20261215/live-resolver", mode);
await mkdir(outputRoot, { recursive: true, mode: 0o700 });
const modelConfigPath = process.env.DATA_AGENT_MODEL_CONFIG ?? join(dataAgentRoot, "config/llm-providers.json");
const models = await new ModelSettings(modelConfigPath).load();
const modelKey = process.env.VERIFICATION_MODEL_KEY ?? models.defaultModelKey;
const profile = models.registry.modelCatalog().find(item => item.key === modelKey);
if (!profile) throw new Error("Configured verification model is not available");
const liveModel = models.registry.create(modelKey);
const originalFetch = globalThis.fetch.bind(globalThis);
let outboundRequests = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (outboundRequests >= maxProviderRequests) throw new Error("Approved request ceiling reached for this verification mode");
  outboundRequests++;
  return originalFetch(input, init);
}) as typeof fetch;

const database = new AppDatabase(":memory:");
const workspaceRoot = join(outputRoot, "workspace");
await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
const requests: any[] = [];
let injectedSemanticError = false;
const seedInput = "Using this fictional table [{device_name:'unit A',device_code:'A-01',date:'2025-01-02',value:5},{device_name:'unit A',device_code:'A-01',date:'2025-01-02',value:7},{device_name:'unit B',device_code:'B-01',date:'2025-01-02',value:9}], count unit A rows and sum value for 2025-01-02.";
const followupInput = "Actually, filter unit A using the device_code column.";
const summarize = (events: readonly any[]) => ({
  resolutions: events.filter(event => event.type === "conversation.turn.resolved").map(event => ({
    seq: event.seq, mode: event.data.mode, relation: event.data.relation, inputMode: event.data.inputMode,
    targetRunBound: typeof event.data.targetRunId === "string",
    targetResultBound: event.data.targetResult !== undefined,
  })),
  rejections: events.filter(event => event.type === "conversation.turn.resolution_rejected").map(event => ({
    seq: event.seq, category: event.data.category, relation: event.data.relation, inputMode: event.data.inputMode,
    feedback: typeof event.data.feedback === "string" ? event.data.feedback.slice(0, 1200) : undefined,
    fieldDiagnostics: event.data.fieldDiagnostics,
  })),
  planAdmitted: events.some(event => event.type === "plan.admitted"),
  terminalDeliveryCommitted: events.some(event => event.type === "terminal.delivery_committed"),
  completedModelRequests: events.filter(event => event.type === "model.request.completed").length,
  eventCounts: Object.fromEntries([...new Set(events.map(event => event.type))].map(type => [type, events.filter(event => event.type === type).length])),
});

const outcomes: any[] = [];
const startedAt = new Date().toISOString();
try {
  const service = new RunService({
    database, workspaceRoot, skills: new SkillService(database), timeZone: "UTC",
    clock: () => Date.parse("2026-12-15T12:00:00.000Z"), promptLayout: "history-prefix-v1",
    modelFactory: () => ({ limits: liveModel.limits, complete: async request => {
      if (!request.runId.startsWith("conversation-turn:")) {
        return { content: "Synthetic fixture result: unit A has 2 rows and a total value of 12.", finishReason: "stop", toolCalls: [] };
      }
      const latestUserText = request.messages.at(-1)?.content;
      if (mockSeedForFinalCheck && latestUserText === seedInput) {
        const seedGoal = "Count unit A rows and total value for 2025-01-02.";
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "synthetic-seed",
          name: "resolve_conversation_turn", arguments: {
            mode: "reply", relation: "new_goal", inputMode: "none", effectiveGoal: seedGoal,
            taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: false,
              deliverables: [{ targetId: "answer", purpose: seedGoal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
            evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
            memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [], temporalScope: { expression: "2025-01-02" },
          } }] };
      }
      if (repairMode && !injectedSemanticError && latestUserText === followupInput) {
        injectedSemanticError = true;
        const badCandidate = {
          mode: "reply", relation: "new_goal", inputMode: "none",
          effectiveGoal: "Count unit A rows and total value using the supplied table.",
          taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: false,
            deliverables: [{ targetId: "answer", purpose: "Count unit A rows and total value using the supplied table.",
              expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
          evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          temporalScope: { expression: "2025-01-02" },
        };
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "injected-semantic-error",
          name: "resolve_conversation_turn", arguments: badCandidate }] };
      }
      const before = outboundRequests;
      const response = await liveModel.complete(request, AbortSignal.timeout(120_000));
      requests.push({ durationMs: undefined, request: request.runId, providerCalls: outboundRequests - before,
        phase: request.phase, protocol: request.protocol, toolNames: request.tools.map(tool => tool.name),
        finishReason: response.finishReason, returnedToolNames: response.toolCalls.map(call => call.name), usage: response.usage });
      return response;
    } }),
    plannerFactory: () => singleStepTestPlanner(), assessorFactory: () => approvingTestAssessor(),
  });
  const owner = `synthetic-resolver-${mode}`;
  for (const [index, input] of [seedInput, followupInput].entries()) {
    const conversationId = index === 0 ? undefined : outcomes[0].conversationId;
    const run = await service.executeConversation(owner, input, conversationId === undefined ? {} : { conversationId });
    const events = await service.events(owner, run.id);
    const outcome = { turn: index + 1, runId: run.id, status: run.status, errorCode: run.errorCode,
      conversationId: run.conversationId,
      ...summarize(events), outputLength: typeof run.output === "string" ? run.output.length : undefined,
      outputSha256: typeof run.output === "string" ? createHash("sha256").update(run.output).digest("hex") : undefined };
    outcomes.push(outcome);
    await writeFile(join(outputRoot, `turn-${index + 1}.json`), JSON.stringify(outcome, null, 2), { mode: 0o600 });
    if (index === 0 && run.status !== "completed") break;
  }
  const followupResolution = outcomes[1]?.resolutions[0];
  const repairSuccess = !repairMode || injectedSemanticError === true
    && outcomes[1]?.rejections.length > 0 && followupResolution !== undefined
    && followupResolution.relation !== "new_goal" && followupResolution.targetRunBound === true
    && followupResolution.inputMode !== "prior_result" && followupResolution.targetResultBound === false;
  const summary = {
    schema: "agentloop.syntheticLiveResolverComparison/v1", mode, modelKey, providerModel: profile.providerModel,
    kernelPackage: mode === "baseline" ? JSON.parse(await readFile(join(dataAgentRoot, "package.json"), "utf8")).dependencies["@zhujun/agentloop"]
      : "workspace candidate loaded from packages/agentloop/dist",
    promptLayout: "history-prefix-v1", clock: "2026-12-15T12:00:00.000Z", startedAt,
    inputs: [seedInput, followupInput],
    dataPolicy: "synthetic-only; no business credentials, connection files, catalogue, MCP query, or running-service access",
    outcomes, modelCalls: requests, outboundHttpRequestCount: outboundRequests,
    ...(repairMode ? {} : { firstPassCorrect: followupResolution !== undefined && followupResolution.relation !== "new_goal"
      && followupResolution.targetRunBound === true && followupResolution.inputMode !== "prior_result" }),
    injectedSemanticError, repairSuccess,
    completedAt: new Date().toISOString(),
  };
  await writeFile(join(outputRoot, "summary.json"), JSON.stringify(summary, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ mode, modelKey, providerModel: profile.providerModel,
    statuses: outcomes.map(item => item.status), followup: followupResolution,
    rejections: outcomes.map(item => item.rejections.length), modelCalls: requests.length, outboundHttpRequestCount: outboundRequests,
    firstPassCorrect: summary.firstPassCorrect, injectedSemanticError, repairSuccess }));
} finally {
  await database.close();
}
