import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
// Isolated supplied-data Run. Never installs a consumer or touches its database.
import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "../tests/fixtures/resolver-only-policy.ts";
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { RunService } from '../src/runtime/run-service.ts';
import { AppDatabase } from '../src/storage/database.ts';
import { SkillService } from '../src/skills/skill-service.ts';
import { LlmProviderRegistry } from '../src/runtime/provider-registry.ts';
const graphPlanner = createDefaultPlanner();
import { admitPlan } from '../src/planning/admission.ts';
import { AutoApprovedStepAssessor } from '../src/planning/assessor.ts';
const option = name => process.argv[process.argv.indexOf(name) + 1];
for (const name of ['--config', '--output']) if (!process.argv.includes(name)) throw Error(`Missing ${name}`);
const output = resolve(option('--output'));
await mkdir(output, { recursive: true });
const config = JSON.parse(await readFile(resolve(option('--config')), 'utf8'));
const key = process.argv.includes('--model') ? option('--model') : 'deepseek-v4-flash';
const assessmentMode = process.argv.includes('--assessment-mode') ? option('--assessment-mode') : 'advisory';
const standard = process.argv.includes('--standard');
assert.ok(['auto_approve', 'advisory'].includes(assessmentMode), 'Unknown assessment mode');
const selected = config.models[key];
assert.equal(selected?.providerModel, 'deepseek-v4.1-flash', 'Verify the actual provider mapping, not its alias');
config.providers[selected.providerKey].maxAttempts = 1;
config.providers[selected.providerKey].timeoutMs = 60000;
config.models[key] = { ...selected, maxOutputTokens: 6000 };
const goal = '使用 staged-trial Skill，仅使用已给定数值 A=17、B=29、C=5。先试算两个候选组合 S1=A+B 和 S2=B+C，比较结果；根据试算再决定选择哪个较小的组合，最后说明选择理由并给出差值。不查询外部来源，不创建文件。';
const calls = [], report = { schema: 'agentloop.progressiveLive/v1', modelKey: key, providerModel: selected.providerModel,
  assessmentMode, planningMode: standard ? 'standard' : 'progressive-v1',
  data: { A: 17, B: 29, C: 5 }, source: 'current checkout; isolated SQLite; real Planner/execution/independent Assessment',
  limitations: ['One synthetic supplied-data sample; not Report/HR/data-agent application business acceptance.', 'The first-round observation boundary is supplied by a test planning extension; the model still creates and validates the Plan.', 'Conversation entry with an explicit synthetic Skill; earlier routing/configuration failures are retained.', 'No total token/time savings claim.'], calls };
const db = new AppDatabase(resolve(output, 'runtime.sqlite'));
let planningInput, round = 0, sameCandidateStrictRejected = false, recoveryInjected = false;
const injectRecovery = process.argv.includes('--inject-recovery');
report.recoveryRequested = injectRecovery;
const started = performance.now();
const save = () => writeFile(resolve(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
try {
 const skills = new SkillService(db);
 await skills.create('isolated-verification-owner', { name: 'staged-trial', description: 'Trial calculation and comparison using only the user supplied exact values.', instructions: [
   '---', 'name: staged-trial', 'description: Trial calculation and comparison using supplied values.', 'agentloop:', '  roles:', '    - primary_builder', '  artifactKinds:', '    - none', '---',
   'Use only user supplied values. Calculate both candidate combinations and compare them. Preserve all requested final selection, rationale and difference requirements. Intermediate trial output is reusable evidence; do not claim it alone completes the final target. No external data and no files.',
 ].join('\n') });
 const runs = new RunService({ decisions: { resolver: createDefaultResolver(), planner: standard ? graphPlanner : { ...graphPlanner, descriptor: { ...graphPlanner.descriptor, purposes: ["work_graph"] } }, workPolicy: standard ? OPEN_WORK_POLICY : RESOLVER_ONLY_TEST_POLICY }, database: db, workspaceRoot: output, skills, assessmentMode, promptLayout: 'stable-prefix-v1',
   ...(injectRecovery ? { assessorFactory: () => ({ assess: async (...args) => {
     const assessment = await new AutoApprovedStepAssessor().assess(args[0]);
     if (recoveryInjected || args[0].step.executionBinding.targetIds.length === 0) return assessment;
     recoveryInjected = true;
     return { ...assessment, approved: false, criteria: assessment.criteria.map(criterion => ({ ...criterion, satisfied: false })),
       feedback: 'Controlled verification rejection by the fixture application validator. The requested final selection, rationale and difference remain unaccepted. Reconstruct the remaining plan from the current user goal and committed trial Result. Preserve the confirmed values and evidence limits; choose the new work graph and Result inputs. Do not rerun the accepted trial or assume an unknown effect succeeded.',
       failedBoundary: { stepId: args[0].step.id, suggestedRepairShape: 'revise_plan', repairPrerequisite: 'existing_evidence',
         missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: args[0].step.executionBinding.inputResultRefs?.map(ref => ref.resultId) ?? [] } };
   } }) } : {}),
   executionLimits: standard ? undefined : { maxRounds: 3, maxPlanningCalls: 8, maxStepExecutions: 4 },
   maxSteps: 8,
   modelFactory: () => {
     const raw = LlmProviderRegistry.fromConfigObject(config).create(key);
     return new Proxy(raw, { get(target, name) {
       if (name === 'complete' || name === 'streamComplete') return async (...args) => {
         const t = performance.now();
         try { const response = await target[name](...args); calls.push({ phase: args[0].phase, durationMs: performance.now() - t, usage: response.usage, cacheUsageReporting: response.cacheUsageReporting,
           contextPresentations: response.promptDiagnostics?.attempts.map(attempt => attempt.contextPresentation).filter(Boolean),
           finishReason: response.finishReason, toolNames: response.toolCalls.map(c => c.name) }); await save(); return response; }
         catch(error) { calls.push({ phase: args[0].phase, durationMs: performance.now() - t, errorCode: error.code ?? 'unknown' }); await save(); throw error; }
       }; const value = Reflect.get(target, name, target); return typeof value === 'function' ? value.bind(target) : value;
     } });
   },
   planningExtensions: standard ? [] : [{ name: 'progressive-verification',
     async beforePlanning(input) {
     planningInput = input;
     round++;
     const instruction = round === 1
       ? '本验收首轮必须为 progressive exploration：只执行两个候选组合的真实试算和比较，role=produce、targetIds=[]，支持当前开放目标。局部完成边界为两个试算值与比较；尚不安排最终选择交付。试算结果会成为下一轮的正式 Result。保留全部用户要求。'
       : '本轮读取上一轮已评估 Result，依据试算形成最终交付 Plan，保持全部原始要求；使用普通 final 准入，不能把旧中间结果直接标成最终交付。';
     return { kind: 'planner_context', context: { schema: 'agentloop.planningExtensionContext/v1',
       extensionName: 'progressive-verification', kind: 'round-boundary', content: { instruction } } };
   }, async afterPlanAdmission({ proposal, admitted, runId }) {
     if (!admitted) return;
     const task = planningInput;
     if (round === 1) {
       assert.equal(proposal.roundScope?.kind, 'exploration');
       try { admitPlan({ runId, canonicalState: task.canonicalState, proposal, availableSkills: task.availableSkills, availableToolNames: new Set(task.availableToolNames ?? []) }); }
       catch(error) { if (error.code === 'PLAN_NOT_ADMITTED') sameCandidateStrictRejected = true; else throw error; }
       assert.ok(sameCandidateStrictRejected);
     }
   } }],
 });
 const run = await runs.executeConversation('isolated-verification-owner', goal);
 report.runId = run.id;
 while ((await runs.get('isolated-verification-owner', run.id)).status === 'running' && performance.now() - started < 240000) {
   if ((await runs.events('isolated-verification-owner', run.id)).some(e => ['run.waiting_user', 'assessment.incomplete'].includes(e.type))) break;
   await new Promise(resolve => setTimeout(resolve, 200));
 }
 const final = await runs.get('isolated-verification-owner', run.id);
 report.status = final.status; report.output = final.output; report.sameCandidateStrictRejected = sameCandidateStrictRejected;
 const history = await runs.roundHistory('isolated-verification-owner', run.id);
 report.rounds = history.map(r => ({ roundNumber: r.roundNumber, status: r.status, mode: r.result?.admission?.mode, decision: r.result?.decision.kind, obligations: r.result?.planningState?.obligations.map(o => ({ id: o.id, status: o.status })) }));
 report.qualityPassed = final.status === 'completed' && (standard || sameCandidateStrictRejected && history.length === 2 && history[0].result?.admission?.mode === 'provisional' && history[1].result?.admission?.mode === 'final') && /34/.test(final.output ?? '') && /12/.test(final.output ?? '');
 report.assessmentModelCalls = calls.filter(call => call.phase === 'assessment').length;
 if (assessmentMode === 'auto_approve') report.qualityPassed = report.qualityPassed && report.assessmentModelCalls === 0;
 const events = await runs.events('isolated-verification-owner', run.id);
 report.recoveryInjected = recoveryInjected;
 report.recoveryApplied = events.some(event => event.type === 'recovery.plan_revision_applied');
 if (injectRecovery) report.qualityPassed = report.qualityPassed && recoveryInjected && report.recoveryApplied;
 const presentations = calls.flatMap(call => call.contextPresentations ?? []);
 report.contextRequirements = { requests: presentations.length, wireVerified: presentations.filter(receipt => receipt.wireVerified).length,
   declaredRequests: presentations.filter(receipt => receipt.stageRequirements?.count > 0).length,
   declaredNeeds: presentations.reduce((n, receipt) => n + (receipt.stageRequirements?.count ?? 0), 0),
   unsatisfied: presentations.reduce((n, receipt) => n + (receipt.stageRequirements?.counts.unsatisfied ?? 0), 0),
   coverage: 'declared_phase_inputs_only' };
 report.requirementsPassed = presentations.length > 0 && report.contextRequirements.unsatisfied === 0
   && report.contextRequirements.wireVerified === presentations.length && report.contextRequirements.declaredRequests === presentations.length;
 report.qualityPassed = report.qualityPassed && report.requirementsPassed;
 report.boundaries = events.filter(e => ['plan.admitted', 'round.completed', 'round.next.failed', 'run.failed', 'run.completed', 'recovery.requested', 'assessment.incomplete'].includes(e.type)).map(e => ({ type: e.type, planId: e.data.planId, code: e.data.code, mode: e.data.admission?.mode }));
} catch(error) { report.errorCode = error.code ?? error.name; report.errorMessage = String(error.message).slice(0, 400); }
finally { report.durationMs = performance.now() - started; await save(); await db.close(); }
console.log(JSON.stringify({ status: report.status, qualityPassed: report.qualityPassed, rounds: report.rounds, errorCode: report.errorCode, errorMessage: report.errorMessage }));
if (!report.qualityPassed) process.exitCode = 1;
