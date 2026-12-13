import { readLoopStepFrame } from "./fixtures/prompt-context.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { admitPlan } from "../src/planning/admission.ts";
import { goalCriterionBasis } from "../src/planning/criterion-basis.ts";
import { PlanRepository } from "../src/planning/plan-repository.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { ModelRecoveryPlanner, parseRecoveryDecision, recoveryRevisionCorrection } from "../src/runtime/recovery-planning.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppError } from "../src/shared/errors.ts";
import { approvingTestAssessor, singleStepTestPlanner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

function fixture() {
  const userInput = "Read the two recorded totals once and explain their difference.";
  const state = createCanonicalRunState({ runId: "retained-run", userInput,
    understanding: understandTask({ objective: userInput, resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: userInput, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }],
    } }) });
  const basis = goalCriterionBasis(state, ["answer"], "necessary_condition", "Both totals are needed for the requested comparison.");
  const plan = admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [], availableToolNames: new Set(), proposal: {
    goal: userInput, selectedSkillIds: [], steps: [
      { id: "facts", role: "fact_acquisition", objective: "Record both supplied totals.", dependencies: [], skillIds: [], requiredCapabilities: [], targetIds: [],
        requiredFacts: [{ id: "both-totals", description: "The two totals, with exact source provenance.", evidenceKinds: ["source_summary"], basis }],
        successCriteria: [{ id: "facts-result", description: "Preserve the two totals and explicit caveats.", source: "planner", basis }] },
      { id: "answer", objective: "Explain the difference.", dependencies: ["facts"], skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: ["answer"],
        successCriteria: [{ id: "comparison", description: "State the difference.", source: "task" }] },
    ],
  } });
  return { state, plan: { ...plan, steps: plan.steps.map(step => ({ ...step, status: step.id === "facts" ? "completed" as const : "failed" as const })) } };
}

function revision(goal: string) {
  return { goal, shape: "recovery_patch" as const, selectedSkillIds: [], retainedStepIds: ["facts"], steps: [{
    id: "answer.repair.2", objective: "Explain the difference using the accepted facts.", dependencies: ["facts"],
    skillIds: [], requiredCapabilities: ["conversation_delivery"], targetIds: ["answer"],
    successCriteria: [{ id: "comparison", description: "State the difference.", source: "task" as const }],
  }] };
}


function call(planRevision: unknown) {
  return { id: "decision", name: "submit_recovery_decision", arguments: { actionId: "review", expectedActionRevision: 1,
    decision: "revise_plan", rationale: "Preserve facts and repair only the answer.", evidenceRefs: [], planRevision } };
}

test("duplicate ids report all exact paths without mutating distinct work", () => {
  const { state, plan } = fixture();
  const proposal = revision(plan.goal);
  proposal.steps.push({ ...proposal.steps[0], objective: "A different necessary result.", dependencies: [proposal.steps[0].id] });
  const original = structuredClone(proposal);
  assert.throws(() => parseRecoveryDecision(call(proposal), state, plan), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.match(error.message, /Duplicate step IDs/);
    assert.match(error.message, /planRevision.steps\[0\].id, planRevision.steps\[1\].id/);
    assert.equal(recoveryRevisionCorrection(plan, undefined, error.message)?.invalidField, "planRevision.steps[].id");
    return true;
  });
  assert.deepEqual(proposal, original, "Runtime must not deduplicate or rename ambiguous model definitions");
});

for (const recoveryMode of ["corrected", "exhausted"] as const) {
  test(`duplicate Step ids ${recoveryMode}: bounded automatic correction preserves the original Result`, async () => {
    const database = new AppDatabase(":memory:");
    let queries = 0;
    let resultId = "";
    let reads = 0;
    let proposals = 0;
    let assessments = 0;
    try {
      const runs = new RunService({ database, skills: new SkillService(database), maxSteps: 5, assessmentMode: "model", plannerFactory: singleStepTestPlanner,
        tools: [{ name: "observe_total", description: "Observe a total", inputSchema: { type: "object" }, executionMode: "parallel", replaySafe: true,
          parse: value => value, execute: async () => ({ total: 42, queries: ++queries }) }],
        assessorFactory: () => ({ assess: async input => {
          const base = await approvingTestAssessor().assess(input);
          if (input.step.id !== "test-step") return base;
          return { ...base, approved: false, criteria: base.criteria.map(item => ({ ...item, satisfied: false })), feedback: "Reuse the observed total and correct the answer.",
            failedBoundary: { stepId: input.step.id, missingEvidenceKinds: [], violatedSkillRequirements: [],
              reusableEvidenceRefs: ["original-query"], suggestedRepairShape: "revise_plan" as const } };
        } }),
        planRevisionAssessorFactory: () => ({ assess: async input => {
          assessments++;
          const repair = input.proposal.steps.find(step => step.id !== "test-step")!;
          assert.deepEqual(repair.inputResultRefs, [{ schema: "agentloop.resultRef/v1", resultId }]);
          return { approved: true, feedback: "", evidenceRefs: [resultId] };
        } }),
        modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async request => {
          if (["submit_recovery_decision", "submit_recovery_graph_correction"].includes(request.tools[0]?.name)) {
            proposals++;
            const context = JSON.parse(request.runtimeContext!.content);
            if (proposals > 1) {
              assert.ok(context.contractCorrection);
              assert.equal(context.events, undefined);
              assert.equal(context.decisionWorkingSet, undefined);
              const rejection = context.contractCorrection.latestRejection;
              assert.equal(rejection.stage, "parse");
              assert.match(rejection.feedback, /planRevision.steps\[0\].id, planRevision.steps\[1\].id/);
              assert.equal(rejection.proposal.planRevision.steps.length, 2);
              assert.equal(rejection.proposal.planRevision.steps[1].objective, "placeholder");
              assert.equal(context.recoveryGraphContract.invalidField, "planRevision.steps[].id");
              assert.equal(context.recoveryAction.id, rejection.proposal.actionId);
              assert.ok(context.userAuthority);
              assert.ok(context.canonicalState);
              assert.ok(Array.isArray(context.unresolvedActionEffects));
            }
            const result = context.availableResults.find((result: any) => result.producer.toolCallId === "original-query");
            assert.equal(result.result.resultId, resultId);
            if (request.tools[0]?.name === "submit_recovery_graph_correction") {
              const original = context.contractCorrection.latestRejection.proposal.planRevision.steps;
              const selected = recoveryMode === "exhausted" ? original : original.slice(0, 1);
              return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "graph-correction", name: "submit_recovery_graph_correction", arguments: {
                steps: selected.map((step: any, sourceIndex: number) => ({ sourceIndex, id: step.id, dependencies: step.dependencies, parentId: null })),
              } }] };
            }
            const failed = context.currentPlan.steps.find((step: any) => step.id === "test-step");
            const response = { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan-repair", name: "submit_recovery_decision", arguments: {
              actionId: context.recoveryAction.id, expectedActionRevision: context.recoveryAction.revision, decision: "revise_plan", rationale: "Correct the answer using the existing observation.", evidenceRefs: [resultId],
              planRevision: { goal: context.currentPlan.goal, selectedSkillIds: [], retainedStepIds: [], steps: [{ id: "answer-repair", objective: failed.objective,
                dependencies: [], inputResultRefs: [result.result], requiredCapabilities: ["conversation_delivery"], skillIds: [], targetIds: failed.executionBinding.targetIds,
                successCriteria: [{ id: "answer", description: "State the observed total.", source: "task" }] }] },
            } }] };
            if (proposals === 1 || recoveryMode === "exhausted") {
              const steps = response.toolCalls[0].arguments.planRevision.steps;
              steps.push({ ...steps[0], objective: "placeholder" });
            }
            return response as any;
          }
          const context = request.runtimeContext!.content;
          const frame = readLoopStepFrame(context)!;
          const stepId = frame.currentDecisionView.identity.stepId;
          if (queries === 0) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "original-query", name: "observe_total", arguments: {} }] };
          resultId ||= context.match(/"resultId":"(rr_[0-9a-f-]{36})"/)?.[1]
            ?? JSON.parse(request.messages.find(message => message.role === "tool" && message.name === "observe_total")!.content as string).resultRef.resultId;
          if (stepId === "test-step") return { content: "The total is incorrect.", finishReason: "stop", toolCalls: [] };
          if (reads === 0) {
            assert.notEqual(frame.currentDecisionView.nextAction, "read_bound_results");
            assert.match(context, /bound_result_inputs/);
            reads += 1;
            return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "consume-original", name: "read_result", arguments: { resultId } }] };
          }
          assert.ok(request.messages.some(message => message.role === "tool" && message.name === "read_result" && String(message.content).includes('42')));
          return { content: "The observed total is 42.", finishReason: "stop", toolCalls: [] };
        } }),
      });
      const run = await runs.execute("owner", "Read the total once and report it.");
      const events = await runs.events("owner", run.id);
      if (recoveryMode === "exhausted") {
        assert.equal(run.status, "failed");
        assert.equal(proposals, 2, "An unchanged rejected proposal has no progress to justify another identical retry");
        assert.equal(assessments, 0);
        assert.equal(queries, 1);
        assert.equal(reads, 0);
        assert.equal(events.filter(event => event.type === "recovery.proposal_rejected").length, 2);
        assert.equal(events.some(event => event.type === "recovery.plan_revision_applied"), false);
        return;
      }
      assert.equal(proposals, 2);
      assert.equal(assessments, 1, "Only the corrected candidate reaches independent assessment");
      assert.equal(events.filter(event => event.type === "recovery.proposal_rejected").length, 1);
      assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
      assert.equal(queries, 1);
      assert.equal(reads, 1);
      const applied = events.find(event => event.type === "recovery.plan_revision_applied")!;
      assert.deepEqual((applied.data.inputResultBindings as any[])[0].resultRefs, [{ schema: "agentloop.resultRef/v1", resultId }]);
      const plan = await new PlanRepository(database).getByRun(run.id);
      const published = plan.steps.find(step => step.retiredAt === undefined)!.evidence!.publishedResult!;
      assert.ok(published.inputs.some(ref => ref.resultId === resultId));
      assert.equal(events.filter(event => event.type === "run.completed").length, 1);
    } finally { database.close(); }
  });
}

test("replan starts from bounded state; legacy assessment keeps its evidence context", async () => {
  const {state,plan}=fixture();
  const contexts: any[]=[];
  const planner=new ModelRecoveryPlanner({limits:TEST_MODEL_LIMITS,complete:async request=>{
    contexts.push(JSON.parse(request.runtimeContext!.content));
    if (request.tools[0]?.name === "submit_recovery_graph_correction") return {content:"",finishReason:"tool_calls",toolCalls:[{id:"graph",name:"submit_recovery_graph_correction",arguments:{steps:[{sourceIndex:0,id:"answer.repair.2",dependencies:["facts"],parentId:null}]}}]};
    return {content:"",finishReason:"tool_calls",toolCalls:[{id:"stop",name:"submit_recovery_decision",arguments:{
      actionId:"review",expectedActionRevision:1,decision:"fail",rationale:"No execution during context projection test.",evidenceRefs:[],
    }}]};
  }});
  const input:any={runId:state.runId,userInput:state.intent.userInput,canonicalState:state,plan,
    action:{id:"review",runId:state.runId,kind:"recovery_review",state:"recovery_required",replayPolicy:"safe",effectState:"not_started",
      attempt:1,maxAttempts:3,revision:1,fence:1,metadata:{},createdAt:1,updatedAt:1},
    events:[{seq:1,type:"action.result_committed",data:{actionId:"review",historyMarker:"historical-tool-payload-"+"x".repeat(200_000)}}],
    userResponses:[],unresolvedActionEffects:[{actionId:"unknown-effect",effectState:"unknown"}],
  };
  const proposal=call(revision(plan.goal)).arguments;
  const feedback={attempt:1,stage:"parse",code:"PLANNING_ERROR",feedback:"step IDs must not contain duplicates",evidenceRefs:[],proposal,
    correction:recoveryRevisionCorrection(plan,undefined,"step IDs must not contain duplicates")};
  await planner.decide(input);
  await planner.decide({...input,revisionFeedback:[feedback]});
  await planner.decide({...input,revisionFeedback:[{...feedback,stage:"assessment"}]});
  assert.equal(contexts[0].events,undefined);
  assert.ok(contexts[0].currentPlan.steps.length > 0);
  assert.equal(contexts[1].events,undefined);
  assert.deepEqual(contexts[1].contractCorrection.latestRejection.proposal,proposal);
  assert.deepEqual(contexts[1].unresolvedActionEffects,input.unresolvedActionEffects);
  assert.ok(contexts[1].contractCorrection.instruction.length > 0);
  assert.ok(contexts[2].events[0].data.historyMarker);
  assert.deepEqual(contexts[2].contractCorrection.latestRejection.proposal,proposal);
  assert.ok(contexts[2].contractCorrection.allowedEdits.some((edit: any) => edit.path.endsWith(".objective")));
});

for (const tamper of [false, true]) test(`identity edits preserve distinct work and reject business-field edits; tamper=${tamper}`, async () => {
  const {state,plan}=fixture();
  const proposal=call({ ...revision(plan.goal), basePlanVersion: plan.version }).arguments;
  const step=proposal.planRevision.steps[0];
  Object.assign(step,{inputResultRefs:[{schema:"agentloop.resultRef/v1",resultId:"rr_00000000-0000-4000-8000-000000000001"}],
    sourceConstraint:{requiredToolSourceIds:["authorized-source"]},
    contractChanges:[{field:"sourceConstraint",rationale:"Explicitly bind the authorized source for this replacement."}]});
  proposal.planRevision.steps.push({...step,objective:"A distinct prerequisite that must survive.",targetIds:[]});
  const original=structuredClone(proposal);
  const planner=new ModelRecoveryPlanner({limits:TEST_MODEL_LIMITS,complete:async request=>{
    assert.equal(request.tools[0].name,"submit_recovery_graph_correction");
    const edits:any[]=[{sourceIndex:0,id:"final-answer",dependencies:["prerequisite"],parentId:null},
      {sourceIndex:1,id:"prerequisite",dependencies:["facts"],parentId:null}];
    if(tamper) edits[0].objective="Weaken the business obligation";
    return {content:"",finishReason:"tool_calls",toolCalls:[{id:"edits",name:"submit_recovery_graph_correction",arguments:{steps:edits}}]};
  }});
  const input:any={runId:state.runId,userInput:state.intent.userInput,canonicalState:state,plan,events:[],userResponses:[],
    action:{id:"review",runId:state.runId,revision:1,kind:"recovery_review",state:"recovery_required",metadata:{}},
    revisionFeedback:[{attempt:1,stage:"parse",code:"PLANNING_ERROR",feedback:"Duplicate step IDs: answer.repair.2",proposal,
      correction:recoveryRevisionCorrection(plan,undefined,"Duplicate step IDs: answer.repair.2")}],
  };
  if(tamper) await assert.rejects(planner.decide(input),(e:any)=>e instanceof AppError
    && /cannot change Step business fields/.test(e.message)&&JSON.stringify(e.details.rejectedProposal)===JSON.stringify(original));
  else {
    const corrected=await planner.decide(input);
    assert.equal(corrected.planRevision!.steps.length,2);
    for(const [index,repaired] of corrected.planRevision!.steps.entries()) {
      assert.equal(repaired.objective,original.planRevision.steps[index].objective);
      for (const criterion of repaired.successCriteria) {
        const submitted = original.planRevision.steps[index].successCriteria.find((value:any) => value.id === criterion.id)!;
        assert.equal(criterion.description, submitted.description);
        assert.equal(criterion.source, submitted.source);
        const persisted = plan.steps.flatMap(step => step.successCriteria).find(value => value.id === criterion.id);
        if (persisted && repaired.targetIds?.includes("answer")) assert.deepEqual(criterion, persisted);
      }
      assert.deepEqual(repaired.inputResultRefs,(original.planRevision.steps[index] as any).inputResultRefs);
      assert.deepEqual(repaired.sourceConstraint,(original.planRevision.steps[index] as any).sourceConstraint);
    }
    assert.deepEqual(corrected.planRevision!.steps[0].dependencies,["prerequisite"]);
  }
  assert.deepEqual(proposal,original);
});
