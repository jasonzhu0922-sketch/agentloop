from pathlib import Path
import json,re,collections
root=Path(__file__).resolve().parent
raw=[json.loads(l) for l in (root/'current-failures.jsonl').read_text().splitlines()]
fail=[x for x in raw if x.get('type')=='test:fail' and x.get('details',{}).get('error',{}).get('failureType')=='testCodeFailure']
parents=[x for x in raw if x.get('type')=='test:fail' and x.get('details',{}).get('error',{}).get('failureType')=='subtestsFailed']
other=[x for x in raw if x.get('type')=='test:fail' and x.get('details',{}).get('error',{}).get('failureType') not in ('testCodeFailure','subtestsFailed')]
# Each primary assertion is assigned by its first broken contract. These are triage
# buckets, not claims that all rows in a bucket have had a production fix applied.
def classify(x):
 e=x['details']['error']; msg=str(e.get('message','')); name=x.get('name',''); f=Path(x['file']).name
 if 'does not exist' in msg and ('Skill' in msg or 'skill' in msg) or f in {'pdf-skill-font.test.ts','research-skill.test.ts','skills-catalog-validation.test.ts'} and ('does not exist' in msg or 'regex' in msg or 'falsy' in msg):
  return ('test_fixture_or_repo_asset','Restore/update the checked-in Skill/font fixture and test root; do not remove the capability test.')
 if 'Invalid toolOutput at continuation.actions' in msg or 'continuation.actions' in msg and 'TypeError' in msg or 'read_result' in name and 'toolOutput' in msg:
  return ('production_result_protocol','Fix continuation action projection at the tool-output boundary; retain actual Result read/recovery tests.')
 if 'Tool result handoff failed after execution' in msg:
  return ('production_result_commit_or_test_contract','Inspect durable Result sink failure handling and update the assertion only if the failure is the specified contract; never swallow an executed-but-uncommitted effect.')
 if 'Result assessment must use the active CanonicalRunState' in msg:
  return ('migrate_assessment_fixture','Construct the admitted active Plan/Step/result-set basis; the security check is current and must stay.')
 if 'Removed execution option' in msg or 'does not provide an export named' in msg and any(k in msg for k in ('parseRecoveryDecision','ModelPlanRevisionAssessor','PLAN_DRAFT_TOOL')):
  return ('migrate_or_remove_retired_protocol_test','Remove only assertions for retired Plan QA/local revision/v1 protocol; migrate adjacent goal, authorization, unknown-effect and Result tests to current v2.')
 if 'agentloop.planDraft/v2' in msg and ('explicit execution selection' in msg or 'expected "agentloop.planDraft/v2"' in msg) or 'agentloop.outcomePlan/v2' in msg or 'agentloop.outcomePlan/v3' in msg or 'progressivePlanning' in msg:
  return ('migrate_plan_protocol_test','Rewrite fixture/schema/option expectation to current planDraft/v2 and executionLimits while retaining target, dependency and bound-input assertions.')
 if 'does not perform Skill QA' in msg or 'Skill QA' in name or 'skill compliance' in name.lower():
  return ('remove_skill_qa_assessment_expectation','Keep result correctness and publication coverage; remove only assessor-owned Skill/workflow QA expectations.')
 if 'result-context' in msg.lower() or 'assessment' in name.lower() and ('assessment' in msg.lower() or 'criterion' in msg.lower()):
  return ('migrate_result_assessment_contract','Update to ID-free result judgments, active canonical basis and selected Result set; retain exact evidence/source/approval assertions.')
 if 'Skill package directory' in msg or 'Configured Skill directory' in msg:
  return ('test_fixture_or_repo_asset','Test references a missing package directory; restore or update fixture root.')
 if any(k in msg for k in ('toolReceipt','continuation','current decision','current work','Plan-first','plan-first','catalogSummary','promptSections','Expected values to be strictly deep-equal')) and any(k in f for k in ('recovery','result','context','prefix','protocol','conversation','provider','practice')):
  return ('update_current_contract_expectation','Inspect actual produced contract and update stale assertion only after confirming source semantics; preserve authorization and wire-boundary coverage.')
 if f in {'domain-context.test.ts'} or 'persistence_failed' in msg:
  return ('production_persistence_boundary','Diagnose why append to the existing Run event ledger fails; retain idempotency/owner-scope checks.')
 if 'timed out' in msg or e.get('failureType')=='testTimeoutFailure':
  return ('reproduce_async_or_fixture_failure','Rerun in isolation and inspect owner/queue lifecycle; do not count as one of the 359 assertion failures.')
 return ('needs_individual_root_cause','Reproduce with current source, inspect Run events/Action/Result; no deletion decision from a generic assertion alone.')
rows=[]
for x in fail:
 cat,action=classify(x); rows.append({'file':str(Path(x['file']).relative_to(Path.cwd())),'line':x.get('line'),'test':x.get('name'),'category':cat,'action':action,'error':str(x['details']['error'].get('message',''))[:700]})
counts=collections.Counter(r['category'] for r in rows)
report={'source':'current-failures.jsonl','testCodeFailures':len(rows),'subtestAggregateFailures':len(parents),'otherFailuresOutsideReported359':len(other),'categories':dict(sorted(counts.items())),
 'items':rows,'subtestAggregates':[{'file':str(Path(x['file']).relative_to(Path.cwd())),'line':x.get('line'),'test':x.get('name'),'details':x['details']['error'].get('message')} for x in parents],
 'otherFailures':[{'file':x.get('file'),'line':x.get('line'),'test':x.get('name'),'failureType':x['details']['error'].get('failureType')} for x in other],
 'caveat':'Automated first-pass classification for triage. Directly reproduced findings are separately marked in README.md. Rows in needs_individual_root_cause are unresolved, not deletable.'}
(root/'failure-classification.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
print(json.dumps({'primaryTestFailures':len(rows),'parentAggregatesInside359':len(parents),'cancelledOrOtherOutside359':len(other),'categories':dict(counts)},ensure_ascii=False,indent=2))
