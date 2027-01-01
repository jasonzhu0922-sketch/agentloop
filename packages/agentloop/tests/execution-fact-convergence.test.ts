import test from "node:test";
import assert from "node:assert/strict";
import { createRuntimeObservation, observationBasis, observationProgressIdentity } from "../src/runtime/observation-identity.ts";
import { failureFamilyFingerprint } from "../src/runtime/execution-failure-guard.ts";
import { goalCriterionBasis, assertCriterionBasis } from "../src/planning/criterion-basis.ts";
import { resolveTaskIntent } from "../src/runtime/conversation-task-intent.ts";
import { correctedRead, materialProgressFromToolEvidence } from "../src/runtime/execution-progress.ts";

function observed(origin: string, args: string, scope = "A", kind = "fresh") {
  const runtimeObservation = createRuntimeObservation({capability:"measure", recipeVersion:"1", implementationVersion:"1",
    arguments:args, sourceScope:scope, dependencies:[]}, {kind, origin, values:[0,false,null], complete:true, scope},
    [{role:"value", pointer:"/values"},{role:"completeness",pointer:"/complete"},{role:"scope",pointer:"/scope"}],
    {kind:{pointer:"/kind"},origin:{pointer:"/origin"}});
  return {runtimeObservation, invocationStatus:"completed", operationStatus:"succeeded"} as const;
}
test("committed acquisition, not call text, identifies support and progress", () => {
  const a=observed("sensor-1","read"), reuse=observed("sensor-1","other","A","reuse");
  assert.notEqual(a.runtimeObservation.requestKey,reuse.runtimeObservation.requestKey);
  assert.equal(observationProgressIdentity(a),observationProgressIdentity(reuse));
  assert.equal(observationBasis([a]),observationBasis([a,reuse]));
  assert.notEqual(observationProgressIdentity(a),observationProgressIdentity(observed("sensor-1","read","B")));
});
test("equal values on a new acquisition remain independent", () => {
  const a=observed("sensor-1","read"), b=observed("sensor-2","read");
  assert.notEqual(observationProgressIdentity(a),observationProgressIdentity(b));
  assert.notEqual(observationBasis([a]),observationBasis([a,b]));
});
test("failure families respect producer boundaries", () => {
  const family=(toolName:string)=>failureFamilyFingerprint("execution_error",{toolName, failurePhase:"execute"});
  assert.notEqual(family("fetch"),family("convert"));
});
test("effective goal and required delivery survive a nudge", () => {
  const state:any={intent:{id:"i", userInput:"continue",turnResolution:{effectiveGoal:"Deliver a chart as PDF"}},targets:{chart:{}}};
  const basis=goalCriterionBasis(state,["chart"],"user_requirement","chart");
  assert.equal(basis.requirement,state.intent.turnResolution.effectiveGoal);
  assertCriterionBasis(basis,state,["chart"]);
  const prior=resolveTaskIntent({fileRequests:[{purpose:"chart",format:"pdf",targetId:"chart",requestQuote:"chart as PDF"}]},
    "execute","chart as PDF",{userTexts:["chart as PDF"]}).intent!;
  assert.equal(prior.deliverables[0]?.format,"pdf");
  const next=resolveTaskIntent({fileRequests:[{purpose:"new wording",format:null,targetId:"renamed"}]},
    "execute","chart as PDF",{userTexts:["continue"],prior,inheritOmitted:true});
  assert.deepEqual(next.intent?.deliverables,prior.deliverables);
  const repeated = resolveTaskIntent({fileRequests:[{purpose:"plot",action:"create",expectedArtifactCount:1,
    format:"pdf",targetId:"again",requestQuote:"continue"}]}, "execute","chart as PDF",{userTexts:["continue"],prior,inheritOmitted:true});
  assert.deepEqual(repeated.intent?.deliverables,prior.deliverables);
});
test("same tool success is not evidence of a correction", () => {
  const previous:any=[{toolName:"inspect",isError:true}];
  const result:any={...observed("sensor","read"),toolName:"inspect",isError:false};
  assert.equal(materialProgressFromToolEvidence(result,previous),true);
  assert.equal(correctedRead(result,previous),undefined);
});
