import { RunService } from '../../packages/agentloop/src/runtime/run-service.ts';
const execute=RunService.prototype.execute;
RunService.prototype.execute=async function(owner,...args){
 if(process.env.AUDIT_ASSESSMENT_MODE==='model') this.assessmentMode='model';
 const run=await execute.call(this,owner,...args);
 const events=await this.events(owner,run.id);
 const actions=await this.actionsForRun(owner,run.id);
 const detail=await this.plan(owner,run.id);
 process.stderr.write('AUDIT_PROBE '+JSON.stringify({input:run.input,status:run.status,
   tools:events.filter(e=>['tool.completed','tool.failed','tool.rejected'].includes(e.type)).map(e=>({type:e.type,name:e.data.toolName,invocation:e.data.invocationStatus,operation:e.data.operationStatus})),
   actions:actions.map(a=>({kind:a.kind,state:a.state,effectState:a.effectState,replayPolicy:a.replayPolicy})),
   criteria:detail.plan.steps.map(s=>({targetIds:s.executionBinding.targetIds,criteria:s.successCriteria.map(c=>({id:c.id,blocking:c.blocking,verification:c.verification,basis:c.basis?.kind}))})),
   assessments:detail.assessments?.map(a=>({approved:a.approved,criteria:a.criteria.map(c=>({id:c.criterionId,satisfied:c.satisfied,blocking:c.blocking,status:c.status,contractIssue:c.contractIssue}))}))})+'\n');
 return run;
};
