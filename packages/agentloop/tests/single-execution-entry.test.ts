import { conversationDecisionArguments } from "./runtime-test-helpers.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { conversationDecisionToolName } from "./runtime-test-helpers.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { compilePlanDraft } from "../src/planning/planner.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { readLoopStepFrame } from "./fixtures/prompt-context.ts";

const call = (name: string, arguments_: unknown) => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: name + Math.random(), name, arguments: arguments_ }] });

for (const repair of [false, "resume", "replace", "redirect"]) test(`single default execution owns initial work and goal recovery (repair=${repair})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "single-entry-"));
  const database = new AppDatabase(":memory:");
  let reads = 0, replans = 0, initialPlannerCalls = 0, sourceResultId = "";
  try {
    const runs = new RunService({ decisions: testDecisions, database, skills: new SkillService(database), workspaceRoot: root, assessmentMode: "advisory",
      executionLimits: { maxRounds: 4, maxPlanningCalls: 6, maxStepExecutions: 8 },
      tools: [{ name: "finance_read", description: "Read the requested finance amount", effect: "read", replaySafe: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false }, parse: value => value,
        capabilities: [{ id: "finance.read", category: "source_acquisition", sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }], source: { id: "finance", transport: "mcp",  },
        execute: async () => ({ amount: 42, reads: ++reads,
          evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }) }],
      assessorFactory: () => ({ assess: async input => {
        const approved = await approvingTestAssessor().assess(input);
        if (!repair || replans) return approved;
        return { ...approved, approved: false, criteria: approved.criteria.map(c => ({ ...c, satisfied: false })),
          feedback: "The requested answer is missing; reuse the committed Result.", failedBoundary: { stepId: input.step.id,
            suggestedRepairShape: "revise_plan", missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: [sourceResultId] } };
      } }),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
        if (request.runId.startsWith("conversation-turn:")) return call(conversationDecisionToolName(request), conversationDecisionArguments(request, {
          mode: "execute", relation: "new_goal", inputs: [], effectiveGoal: "Read the finance amount and answer.",
          taskIntent: { fileRequests: [], operation: "lookup" },
          evidenceStrategy: "lookup_lite", userConstraints: [],
          memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [{ kind: "tool_source", reference: "finance", instructionQuote: "读取 finance MCP" }],
        }));
        assert.ok(!request.tools.some(tool => tool.name === "submit_plan_revision_assessment"), "Admission must not schedule model plan QA");
        if (request.tools.some(tool => tool.name === "submit_outcome_plan")) { initialPlannerCalls++; throw Error("Unnecessary initial model Planner"); }
        if (request.tools.some(tool => tool.name === "submit_recovery_replan")) {
          replans++;
          const context = JSON.parse(request.runtimeContext!.content);
          const schema = request.tools.find(tool => tool.name === "submit_recovery_replan")!.inputSchema as any;
          assert.equal(schema.properties.plan.properties.schema.const, "agentloop.planDraft/v2");
          if (repair === "resume") {
            const control = request.tools.find(tool => tool.name === "submit_recovery_decision")!.inputSchema as any;
            assert.ok(control.properties.decision.enum.includes("resume_step"));
            return call("submit_recovery_decision", { decision: "resume_step", rationale: "Use the committed amount to correct the answer." });
          }
          if (repair === "redirect") return call("replace_recovery_method", { execution: { kind: "conversation" }, inputs: [{ kind: "result", id: sourceResultId }] });
          return call("submit_recovery_replan", {
            rationale: "Answer using the selected committed finance Result.", evidenceRefs: [sourceResultId],
            plan: { schema: "agentloop.planDraft/v2", shape: "single_leaf", leaves: [{ key: "answer", objective: "Report the committed amount 42.",
              role: "deliver", targetIds: ["answer"], execution: { kind: "conversation" }, inputs: [{ kind: "result", id: sourceResultId }] }] } });
        }
        const source = request.messages.findLast(message => message.role === "tool" && message.name === "finance_read");
        if (source) sourceResultId = source.content.match(/"resultId":"(rr_[a-f0-9-]{36})"/)?.[1] ?? sourceResultId;
        const frame = readLoopStepFrame(request.runtimeContext?.content);
        if (!reads) {
          assert.ok(request.tools.some(tool => tool.name === "request_work_transition"));
          return call("finance_read", {});
        }
        const unread = frame?.currentDecisionView.currentGap.unreadResultRefs?.[0]?.resultId;
        if (unread) return call("read_result", { resultId: unread });
        return { content: repair && !replans ? "待补充答案。" : "金额为 42。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation("owner", "读取 finance MCP 的金额并回答。");
    const events = await runs.events("owner", run.id);
    assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
    assert.equal(reads, 1); assert.equal(initialPlannerCalls, 0); assert.equal(replans, repair ? 1 : 0);
    assert.ok(events.some(event => event.type === "plan.step.started" && (event.data.executionBinding as any)?.schema === "agentloop.stepExecutionBinding/v2"));
    assert.equal(events.filter(event => event.type === "recovery.plan_revision_applied").length, repair && repair !== "resume" ? 1 : 0);
    assert.match(run.output!, /42/);
    await runs.closeRunEvents();
  } finally { await database.close(); await rm(root, { recursive: true, force: true }); }
});

test("removed orchestration selectors and model draft protocols fail explicitly", () => {
  const database = new AppDatabase(":memory:");
  try {
    for (const key of ["goalExecution", "progressivePlanning", "planningDraftProtocol", "assessmentProtocol", "planRevisionAssessorFactory"]) {
      assert.throws(() => new RunService({ decisions: testDecisions, database, skills: new SkillService(database),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => { throw Error("unused"); } }), [key]: {} } as any), /Removed execution option/);
    }
    const canonicalState = createCanonicalRunState({ runId: "draft", userInput: "Answer", understanding: understandTask({ objective: "Answer" }) });
    const task = { runId: "draft", canonicalState, availableSkills: [], availableToolNames: [], availableTools: registeredTestTools([]) };
    for (const schema of ["agentloop.planDraft/v1", "agentloop.outcomePlan/v2", "agentloop.outcomePlan/v3"]) {
      assert.throws(() => compilePlanDraft({ schema, leaves: [] } as any, task), /planDraft\/v2/);
    }
  } finally { database.close(); }
});


test("retired development Runs remain inspectable and cannot enter recovery", async () => {
  const { CanonicalRunStateRepository } = await import('../src/runtime/canonical-run-state-repository.ts');
  const database = new AppDatabase(':memory:');let modelCalls=0;
  try {
    await database.prepare("INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,output,created_at) VALUES ('retired','owner',0,0,'running','old request','preserved history',1)").run();
    const state={...createCanonicalRunState({runId:'retired',userInput:'old request',understanding:understandTask({objective:'old request'})}),
      executionProtocol:{planningDraft:'v1',stepCandidateControl:false}} as any;
    const repository=new CanonicalRunStateRepository(database);await repository.create(state);
    const runs=new RunService({ decisions: testDecisions,database,skills:new SkillService(database),modelFactory:()=>({limits:TEST_MODEL_LIMITS,complete:async()=>{modelCalls++;throw Error('retired protocol must never reach a model');}})});
    assert.equal((await runs.get('owner','retired')).output,'preserved history');
    assert.deepEqual(await runs.events('owner','retired'),[]);
    await assert.rejects(runs.advanceRecovery('owner','retired'),(error:any)=>error.details?.reason==='retired_execution_protocol');
    assert.deepEqual(await repository.get('retired'),state);assert.equal(modelCalls,0);
    await runs.closeRunEvents();
  } finally {await database.close();}
});
