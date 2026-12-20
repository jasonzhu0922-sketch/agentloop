import json
import shutil
from collections import Counter
from pathlib import Path

audit = Path("verification/plan-admission-execution-audit-20261217")
events_path = Path("/tmp/agentloop-category2-final-events.jsonl")
events = [json.loads(line) for line in events_path.read_text().splitlines() if line.startswith("{")]
summary = [event["data"] for event in events if event.get("type") == "test:summary" and "file" not in event["data"]][-1]
baseline = json.loads((audit / "category-batch-triage.json").read_text())
failures = [event for event in events if event.get("type") == "test:fail"]
current = {(Path(event["file"]).name, event["name"]): event for event in failures}
groups = {
    "planner-source-constraints.test.ts": ("rewrite_current_v2_source_planning", "Keep canonical source binding, unavailable-source rejection, input namespaces, chosen-Skill closure, bounded/local field correction, prior Result reuse and file/source method composition. Retire mandatory two-step topology and local Plan revision/criterion inheritance model protocol. Existing five passing tests remain."),
    "recovery-context-budget.test.ts": ("separate_bounded_replan_from_capacity_transport", "Keep recorded Plan criteria and Result lineage as historical facts, current authority and unknown effects. Current replan is bounded; test large-history window repair at completeRecoveryContext and actual SDK wire, not by forcing raw event history into a replan."),
    "recovery-transcript.test.ts": ("update_receipt_contract_without_dropping_uncertainty", "Keep exact transcripts, provider reasoning, native pairs, truncated-call exclusion and failure phases. Explicitly assert current toolReceipt; historical completion without operation evidence stays unknown."),
    "literal-temporal-replan.test.ts": ("rewrite_temporal_replan_without_plan_QA", "Use current v2 graph and sibling temporalScopeRevision. Keep atomic correction/rollback, stale and forged conditions, cancellation, revocation and actual Chat/Responses schema. Reject wrong delivered results at result assessment after an admitted graph, not at retired Plan QA."),
    "artifact-assessment-references.test.ts": ("move_artifact_identity_checks_to_Runtime_owner", "Exercise actual writer, registration, archive and Runtime version resolver for current/stale/snapshot identity, cross-owner/Run/parent isolation, forgery and missing bytes. Model claim-version arrays and unrequested-file QA are retired. Requested file result rejection is tested by goal-loop-contract."),
    "goal-loop-contract.test.ts": ("bounded_planning_failure_and_result_only_file_assessment", "Replace truncated-response HIL retry expectations with one bounded failure, durable sanitized diagnostics, original budget and no tools/false completion. Preserve other HIL recovery tests. Keep real HTML file physical validity separate from missing user-required content."),
    "conversation-capability-catalog.test.ts": ("current_input_control_and_requested_inventory_results", "Clarification uses request_planning_input once, without a fake executable Plan or rejected legacy clarify payload. Preserve authorized metadata, exact inventory scope and redaction. A user-requested capability inventory is result data; use ID-free result judgments without process or Skill QA fields."),
}
review = []
for item in baseline["remaining"]:
    key = (Path(item["file"]).name, item["test"])
    group = groups.get(key[0])
    entry = {"file": item["file"], "lineAtBaseline": item["line"], "test": item["test"],
        "failureType": item["failureType"], "currentFailure": key in current}
    if group and key not in current:
        entry.update(category=group[0], decision="rewritten_current_boundary_or_retired_protocol_assertion",
            reason=group[1], validation="Owning file passed in the full source suite; no real-model business acceptance.")
    elif key[0] == "computer-tools.test.ts" and "WeasyPrint fails" in key[1] and key not in current:
        entry.update(category="environmental_exit_code_not_reproduced",
            decision="assertion_unchanged_current_full_run_passed",
            reason="Prior full run returned null instead of synthetic exit(1); isolation and this concurrency=8 full run passed. Root cause remains unconfirmed.")
    else:
        entry.update(category="needs_next_category_review", decision="preserved_pending_review",
            reason="No weakening or deletion based on generic error text.")
    review.append(entry)
remaining = [{"file": event["file"], "line": event["line"], "test": event["name"],
    "failureType": event["details"]["error"].get("failureType"), "error": event["details"]["error"]}
    for event in failures]
report = {
    "baseline": baseline["current"], "current": summary, "testConcurrency": 8,
    "failureTypes": dict(Counter(item["failureType"] for item in remaining)),
    "reviewCounts": dict(Counter(item["decision"] for item in review)),
    "baselineReview": review, "remaining": remaining,
    "coverageBoundary": "Source/test-contract migrations only. Runtime API and policy were not changed in this batch. Archived old assertions are not proof of replacement business coverage; see category2-convergence-results.md.",
}
(audit / "category2-batch-triage.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
shutil.copy2(events_path, audit / "category2-batch-events.jsonl")
for source, target in [
    ("/tmp/agentloop-goal-failure-current.log", "category2-goal-failure-results.log"),
    ("/tmp/agentloop-capability-results-current-2.log", "category2-capability-results.log"),
]:
    shutil.copy2(source, audit / target)
print(json.dumps({"summary": summary, "failureTypes": report["failureTypes"], "reviewCounts": report["reviewCounts"],
    "newFailures": [{"file": item["file"], "test": item["test"]} for item in remaining
        if (Path(item["file"]).name, item["test"]) not in {(Path(old["file"]).name, old["test"]) for old in baseline["remaining"]}]}, ensure_ascii=False))
