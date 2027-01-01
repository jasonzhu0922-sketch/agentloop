import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { defineToolOutput } from "../src/runtime/tool-output-protocol.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ModelAdapter, ModelInvocation } from "../src/runtime/contracts.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import { singleStepTestPlanner, approvingTestAssessor } from "./runtime-test-helpers.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { TEST_MODEL_LIMITS, conversationDecisionResponse, conversationDecisionToolName } from "./runtime-test-helpers.ts";

// Synthetic library records: a display reference is deliberately not an internal
// identity. A second branch is necessary to establish complete date coverage.
function nativeWire(model: ModelAdapter, configuration: string, hasObservation: () => boolean): ModelAdapter {
  if (!configuration.startsWith("chat-") && !configuration.startsWith("responses-")) return model;
  const responses = configuration.startsWith("responses-");
  const Adapter = responses ? ResponsesModel : OpenAICompatibleModel;
  const adapter = new Adapter({ baseUrl: "https://synthetic.invalid/v1", apiKey: "fixture", model: "fixture",
    contextWindowTokens: TEST_MODEL_LIMITS.contextWindowTokens, maxOutputTokens: 8192, maxAttempts: 1 });
  return { limits: model.limits, complete: async request => {
    const response = await model.complete(request);
    const previous = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)), encoded = JSON.stringify(body);
      assert.equal(body.promptLayout, undefined);
      assert.doesNotMatch(encoded, /submit_recovery_replan|submit_recovery_decision/);
      if (request.phase === "execution" && hasObservation()) {
        assert.match(encoded, /K-9/, "independent input survives actual SDK encoding");
        assert.match(encoded, /R-7/);
      }
      if (request.phase === "execution" && configuration.endsWith("history")) {
        assert.ok(["system", "developer"].includes((body.messages ?? body.input).at(-1).role));
      }
      return Response.json(responses ? { id: "response", status: "completed", output: response.toolCalls.length
        ? response.toolCalls.map(call => ({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) }))
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: response.content }] }] }
        : { id: "response", choices: [{ finish_reason: response.finishReason, message: { role: "assistant", content: response.content,
          ...(response.toolCalls.length ? { tool_calls: response.toolCalls.map(call => ({ id: call.id, type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) } : {}) } }] });
    };
    try { return await adapter.complete(request); } finally { globalThis.fetch = previous; }
  } };
}

test("a stopped leaf preserves its gap while independent work commits and dependent work never runs", async () => {
  const database = new AppDatabase(":memory:");
  let failedCalls = 0, independentCalls = 0, dependentCalls = 0;
  const runs = withPlanFixture({ database, skills: new SkillService(database), assessmentMode: "auto_approve", maxSteps: 8,
    decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
    compiledPlan: () => ({ plan: async task => {
      const base = await singleStepTestPlanner().plan(task), targetIds = base.steps[0]!.targetIds;
      const leaf = (id: string, dependencies: string[], ownsTarget: boolean) => ({ ...base.steps[0]!, id, dependencies,
        objective: id === "independent" ? "Collect the independent scope fact." : "Complete the original remaining target.",
        role: ownsTarget ? "deliver" : "fact_acquisition", targetIds: ownsTarget ? targetIds : [],
        requiredCapabilities: ["fixture.read"], evidenceContract: { requiredKinds: ["source_summary"], caveatPolicy: "none" } });
      return { ...base, steps: [leaf("blocked", [], false), leaf("independent", [], false), leaf("dependent", ["blocked"], true)] };
    } }),
    tools: [{ name: "inspect", description: "Inspect a scoped fixture", inputSchema: { type: "object" },
      capabilities: [{ id: "fixture.read", category: "read", producesEvidenceKinds: ["source_summary"] }],
      effect: "read", replaySafe: true, parse: x => x,
      execute: async ({ grant }) => {
        if (grant.stepId === "independent") { independentCalls++; return { value: "retained independent fact", evidenceReceipt: {
          schema: "agentloop.toolEvidenceReceipt/v1", facts: [{ textPreview: "retained independent fact" }],
          evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }; }
        if (grant.stepId === "dependent") dependentCalls++;
        failedCalls++;
        return { toolOutput: defineToolOutput({ operation: { status: "failed" }, error: { code: "unavailable",
          message: "Current source unavailable; preserve other work.", retry: "after_correction" } }) };
      } }],
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
      if (request.runtimeContext?.content.includes("<runtime_failure_report>"))
        return { content: "Independent progress is preserved, but the original target remains blocked.", finishReason: "stop", toolCalls: [] };
      const plan = await new PlanRepository(database).getByRun(request.runId);
      const step = plan.steps.find(step => step.status === "running")!;
      assert.ok(step);
      if (step.id === "independent" && independentCalls) return { content: "Retained independent fact.", finishReason: "stop", toolCalls: [] };
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "inspect-" + step.id + "-" + request.messages.length, name: "inspect", arguments: {} }] };
    } }) });
  try {
    const run = await runs.execute("owner", "Collect required and independent facts, then deliver the complete result.");
    assert.equal(run.status, "failed");
    const plan = await new PlanRepository(database).getByRun(run.id);
    assert.equal(plan.steps.find(step => step.id === "blocked")?.status, "failed");
    assert.equal(plan.steps.find(step => step.id === "independent")?.status, "completed");
    assert.equal(plan.steps.find(step => step.id === "dependent")?.status, "pending");
    assert.match(run.output ?? "", /execution_failure_circuit_open/);
    assert.match(run.output ?? "", /Published step results: Collect the independent scope fact/);
    assert.match(run.output ?? "", /Undelivered/);
    assert.equal(failedCalls, 1); assert.equal(independentCalls, 1); assert.equal(dependentCalls, 0);
    const events = await runs.events("owner", run.id);
    assert.equal(events.some(event => event.type === "terminal.delivery_committed"), false);
    assert.equal(events.some(event => event.type === "recovery.proposal_attempt_started"), false);
  } finally { database.close(); }
});

for (const configuration of ["correct", "quarantine", "empty", "repeat", "renamed", "chat-stable", "chat-history", "responses-stable", "responses-history"] as const) {
  const mode = configuration.startsWith("chat-") || configuration.startsWith("responses-") ? "correct" : configuration;
  test(`Execution owns scoped correction: ${configuration}`, async t => {
    const startedAt = performance.now();
    const database = new AppDatabase(":memory:");
    const actions: any[] = [];
    const requestSizes: {phase: string; bytes: number; characters: number; toolCount: number}[] = [];
    let turns = 0, corrections = 0, emptyMatches = 0, acquired = false;
    const goal = mode === "empty" ? "Use library to list matches within the confirmed collection A scope."
      : "Use library in collection A to verify the referenced item's owner and earliest date across all its branches.";
    const runs = new RunService({ database, skills: new SkillService(database), decisions: testDecisions,
      ...(configuration.endsWith("history") ? { promptLayout: "history-prefix-v1" } : configuration.endsWith("stable") ? { promptLayout: "stable-prefix-v1" } : {}),
      assessmentMode: "auto_approve", maxSteps: 14,
      tools: [{ name: "inspect", description: "Read a library record", source: { id: "library", transport: "mcp" },
        effect: "read", executionMode: "parallel", replaySafe: true,
        capabilities: [{ id: "library.read", category: "read", producesEvidenceKinds: ["source_summary"] }],
        inputSchema: { type: "object", properties: { kind: { type: "string" }, value: { type: "string" }, collection: { type: "string" } }, required: ["kind", "collection"] },
        parse: value => value as any,
        execute: async (_context, args) => {
          assert.equal(args.collection, "A", "scope must survive correction");
          actions.push(args);
          if (args.kind === "denied") return { toolOutput: defineToolOutput({ operation: { status: "failed" },
            error: { code: "invalid_mapping", message: "This operation cannot verify the mapping. Other authorized reads remain available.", retry: "after_correction" } }) };
          const data = args.kind === "seed" ? { reference: "R-7", independentKey: "K-9", line: 2, collection: "A" }
            : args.kind === "key" && args.value === "K-9" ? { internalId: "I-3", owner: "reader", branches: ["B-1", "B-2"] }
            : args.kind === "dates" && args.value === "I-3" ? [{ branch: "B-1", date: "2026-04-12" }, { branch: "B-2", date: "2026-02-05" }]
            : [];
          if (Array.isArray(data) && data.length === 0) emptyMatches++;
          return { data, complete: true, collection: "A", evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1",
            facts: [{ fields: [{ name: "complete collection A observation", value: JSON.stringify(data) }] }], evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } };
        } }],
      modelFactory: () => {
        const model = nativeWire({ limits: TEST_MODEL_LIMITS, complete: async request => {
        const call = (kind: string, value?: string) => ({ content: "", finishReason: "tool_calls" as const,
          toolCalls: [{ id: `read-${++turns}`, name: "inspect", arguments: { kind, collection: "A", ...(value ? { value } : {}) } }] });
        if (request.runId.startsWith("conversation-turn:")) return conversationDecisionResponse(request, {
          content: "", finishReason: "tool_calls", toolCalls: [{ id: "resolve", name: conversationDecisionToolName(request), arguments: {
            mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: goal, taskIntent: { fileRequests: [], operation: "analysis" },
            evidenceStrategy: "source_grounded", userConstraints: [], memoryAction: "none", memoryIntents: [],
            requiredCapabilityReferences: [{ kind: "tool_source", reference: "library", instructionQuote: "Use library" }],
          } }] });
        if (request.tools.some(tool => tool.name === "select_methods")) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "methods", name: "select_methods", arguments: { skillIds: [], capabilityIds: ["library.read"] } }] };
        const visible = JSON.stringify(request);
        if (visible.includes("<runtime_failure_report>")) return { content: "The work is incomplete; item ownership and complete branch coverage remain unverified.", finishReason: "stop", toolCalls: [] };
        assert.ok(!request.tools.some(tool => tool.name.startsWith("submit_recovery_")), "business correction must stay with Execution");
        if (!actions.length) return call("seed");
        assert.match(visible, /K-9/, "the independent clue must remain actually visible");
        assert.match(visible, /R-7/);
        if (mode === "quarantine" && corrections++ < 2) return call("denied");
        if (mode === "repeat") {
          assert.ok(request.tools.some(tool => tool.name === "inspect"), "repetition cannot force text");
          return call("match", "R-7");
        }
        if (mode === "renamed") return call(`match-${turns}`, "R-7");
        if (mode === "empty") {
          if (!emptyMatches) return call("confirmed_scope");
          return { content: "The confirmed collection A scope has no matching records.", finishReason: "stop", toolCalls: [] };
        }
        if (emptyMatches < 2) return call(emptyMatches ? "other_source" : "match", "R-7");
        if (!actions.some(a => a.kind === "key")) return call("key", "K-9");
        assert.match(visible, /I-3/);
        if (!actions.some(a => a.kind === "dates")) return call("dates", "I-3");
        assert.match(visible, /B-2/);
        const dates = request.messages.filter(m => m.role === "tool" && m.content.includes("2026-02-05"));
        assert.ok(dates.length, "answer must derive from an actual complete Result");
        acquired = true;
        return { content: "Verified I-3 belongs to reader in collection A. Both B-1 and B-2 were checked; the earliest date is 2026-02-05.", finishReason: "stop", toolCalls: [] };
      } }, configuration, () => actions.length > 0);
        return { ...model, complete: async (request: ModelInvocation) => {
          const serialized = JSON.stringify({ systemPrompt: request.systemPrompt, runtimeContext: request.runtimeContext?.content,
            messages: request.messages, tools: request.tools });
          requestSizes.push({ phase: request.phase, bytes: Buffer.byteLength(serialized), characters: serialized.length, toolCount: request.tools.length });
          return model.complete(request);
        } };
      } });
    try {
      const started = await runs.executeConversation("owner", goal).catch(async error => {
        if ((mode === "repeat" || mode === "renamed") && error.details?.runId) return runs.get("owner", error.details.runId);
        if (error.details?.runId) assert.fail(JSON.stringify((await runs.events("owner", error.details.runId)).filter(e => /failed|error|rejected/.test(e.type)).slice(-4)));
        throw error;
      });
      await runs.whenRunIdle(started.id);
      const run = await runs.get("owner", started.id);
      const events = await runs.events("owner", started.id);
      t.diagnostic(JSON.stringify({ schema: "execution-recovery.syntheticRun/v1", configuration, status: run.status,
        actualActions: actions.map(action => ({ kind: action.kind, collection: action.collection })),
        firstEmptyNextAction: actions.findIndex(action => action.kind === "match") < 0 ? null
          : actions[actions.findIndex(action => action.kind === "match") + 1]?.kind ?? null,
        modelRequests: events.filter(event => event.type === "model.request.started").length,
        recoveryProposals: events.filter(event => event.type === "recovery.proposal_attempt_started").length,
        executorCalls: actions.length, actualEmptyMatches: emptyMatches,
        planStarts: events.filter(event => event.type === "plan.step.started").length,
        delivered: events.some(event => event.type === "terminal.delivery_committed"),
        stopReason: run.errorCode ?? "completed", elapsedMs: Math.round(performance.now() - startedAt),
        serializedModelView: { sizes: requestSizes, firstBytes: requestSizes[0]?.bytes, peakBytes: Math.max(...requestSizes.map(item => item.bytes)),
          totalBytes: requestSizes.reduce((sum, item) => sum + item.bytes, 0), unit: "UTF8_bytes_not_supplier_tokens" },
        supplierUsage: "not_measured_scripted_model", privateData: false }));
      assert.equal(events.filter(e => e.type === "recovery.proposal_attempt_started").length, 0);
      if (mode === "repeat" || mode === "renamed") {
        assert.equal(run.status, "failed");
        if (mode === "repeat") {
          assert.ok(events.some(e => e.type === "runtime.observation_synthesis_requested"));
          assert.equal(events.some(e => e.type === "loop.convergence_requested"),false);
        }
        assert.ok(turns <= 16, "renaming cannot escape the existing hard budget");
      } else {
        assert.equal(run.status, "completed", JSON.stringify(events.filter(e => /failed|rejected/.test(e.type)).slice(-3)));
        assert.equal(events.filter(e => e.type === "plan.step.started").length, 1);
        assert.equal(acquired, mode !== "empty");
        if (mode === "empty") assert.equal(actions.length, 2, "confirmed empty scopes need no forced exploration");
      }
      if (mode === "quarantine") assert.equal(actions.filter(a => a.kind === "denied").length, 1, "isolated operation cannot execute again");
    } finally { database.close(); }
  });
}

test("a new Run consumes an explicitly selected failed-leaf read without redispatch", async t=>{
  const db=new AppDatabase(":memory:");
  let continuation=false, calls=0, selected=false, supplied=false;
  const service=new RunService({database:db,skills:new SkillService(db),decisions:testDecisions,maxSteps:6,
    assessmentMode:"auto_approve",tools:[{name:"sensor",source:{id:"inventory",transport:"mcp"},description:"Take a reading",effect:"read",executionMode:"parallel",
      replaySafe:true,capabilities:[{id:"sensor.read",category:"read"}],inputSchema:{type:"object"},parse:x=>x,
      execute:async()=>{calls++;return {marker:"opaque-reading-73"};}}],
    modelFactory:()=>({limits:TEST_MODEL_LIMITS,complete:async req=>{
      const action=(name:string,args:any)=>({content:"",finishReason:"tool_calls" as const,toolCalls:[{id:"call-"+name+"-"+calls,name,arguments:args}]});
      if(req.runId.startsWith("conversation-turn:")){
        let prior;
        if(continuation){
          const view=JSON.parse(req.runtimeContext!.content.split("\n")[1]!);
          prior=view.inputCandidates.find((c:any)=>c.kind==="committed_read");
          assert.ok(prior);
          assert.doesNotMatch(JSON.stringify(prior),/opaque-reading/);
          selected=true;
        }
        return conversationDecisionResponse(req,action(conversationDecisionToolName(req),{
          mode:"execute",relation:prior?"continue_prior":"new_goal",effectiveGoal:"Use inventory and report the sensor reading",
          inputs:prior?[{id:prior.id}]:[],taskIntent:{fileRequests:[]},evidenceStrategy:"none",
          userConstraints:[],memoryAction:"none",memoryIntents:[],requiredCapabilityReferences:prior?[]:[{kind:"tool_source",reference:"inventory",instructionQuote:"Use inventory"}]}));
      }
      if(req.tools.some(t=>t.name==="select_methods")) return action("select_methods",{skillIds:[],capabilityIds:["sensor.read"]});
      if(!continuation)return action("sensor",{});
      supplied=JSON.stringify(req).includes("opaque-reading-73");
      return {content:"The reading is 73.",finishReason:"stop",toolCalls:[]};
    }})});
  t.after(async()=>{await service.closeRunEvents();await db.close();});
  const first=await service.executeConversation("owner","Use inventory and report the sensor reading");
  assert.equal(first.status,"failed");
  const before=calls; assert.equal(before,3);
  continuation=true;
  const second=await service.executeConversation("owner","Continue",{conversationId:first.conversationId});
  assert.ok(selected && supplied);
  assert.equal(calls,before);
  assert.equal(second.status,"completed");
});
