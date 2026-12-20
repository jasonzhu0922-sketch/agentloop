import json
import shutil
from collections import Counter
from pathlib import Path

audit = Path("verification/plan-admission-execution-audit-20261217")
events_path = Path("/tmp/agentloop-category-final-events.jsonl")
events = [json.loads(line) for line in events_path.read_text().splitlines() if line.startswith("{")]
summaries = [e["data"] for e in events if e.get("type") == "test:summary" and "file" not in e["data"]]
if not summaries:
    raise SystemExit("Full suite is not finished; refusing to publish a partial count")
summary = summaries[-1]
baseline = json.loads((audit / "current-final-triage.json").read_text())
failures = [e for e in events if e.get("type") == "test:fail"]
current = {(Path(e["file"]).name, e["name"]): e for e in failures}
groups = {
    "assessment-evidence-references.test.ts": ("runtime_source_reference_boundary", "Runtime owns exact source identity, alias scope, conflicting pairs and read selectors. Model process/QA references are retired. The rewritten tests exercise the reference registry, not model QA."),
    "assessment-retry.test.ts": ("rewrite_result_context_retry", "Preserve judgment retention, no business replay, durable reopen, retry lease/concurrency, cancellation, stale scope and provider failure using ID-free judgments and an admitted query method."),
    "planning-profile-projection.test.ts": ("migrate_v2_profile_fixture", "Preserve operation/practice projection, user authority, history and input immutability. Submit v2 execution once; retain the legal planning-input tool."),
    "planning-artifact-skill-selection.test.ts": ("rewrite_v2_native_artifact_planning", "Preserve PDF merge order, all grouped/separate outputs, selected native builder, uploaded source binding and required Skill. Remove v2/v3 schema duplication and old fixed correction-turn expectations."),
    "plan-draft-evidence-contract.test.ts": ("migrate_v2_input_evidence_fixture", "Preserve uploaded source evidence, dependency Result reuse, unauthorized-source rejection, actual provider bodies and historical Plan reopening. Reject retired model fields; do not reintroduce a v1 model entry."),
    "progressive-plan.test.ts": ("migrate_public_execution_limits", "Preserve cross-round provisional/final admission, assessed Result reuse and persisted budget caps. Remove the superseded implicit auto-approve default test; explicit auto-approve remains a product setting."),
    "storage-postgres.test.ts": ("unblock_schema_owner_and_migrate_storage_mocks", "Read identity DDL from its actual package. Preserve schema completion, SQL binding, pinned transaction/session sequence and portable storage checks; remove exact migration-count assumptions."),
}
review = []
for item in baseline["items"]:
    if item["failureType"] != "testCodeFailure":
        continue
    file = Path(item["file"]).name
    key = (file, item["test"])
    group = groups.get(file)
    entry = {"file": item["file"], "lineAtBaseline": item["line"], "test": item["test"],
        "currentFailure": key in current}
    if group and key not in current:
        entry.update(category=group[0], decision="rewritten_or_retired_protocol_expectation", reason=group[1],
            verification="Owning file and full suite rerun; see category-batch-events.jsonl",
            validationBoundary="Scripted model / Runtime source tests. No real-model business acceptance.")
        if file == "assessment-evidence-references.test.ts" and "artifact version binding" in item["test"]:
            entry.update(decision="retired_model_claim_protocol_runtime_coverage_pending",
                reason="Model claim version arrays retired. Artifact identity validation belongs to its Runtime owner; artifact-assessment-references remains a failing category and is not claimed covered by this rewrite.")
    else:
        entry.update(category=item.get("priorCategory") or "needs_review", decision="preserved_pending_category_review",
            reason="No deletion or semantic change authorized from the generic error alone.")
    review.append(entry)
remaining = []
for event in failures:
    remaining.append({"file": event["file"], "line": event["line"], "test": event["name"],
        "failureType": event["details"]["error"].get("failureType"), "error": event["details"]["error"]})
report = {"baseline": baseline["summary"], "current": summary,
    "failureTypes": dict(Counter(i["failureType"] for i in remaining)),
    "baselineAtomicReviewCounts": dict(Counter(i["decision"] for i in review)),
    "reviewedBaselineEntries": review, "remaining": remaining}
(audit / "category-batch-triage.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
shutil.copy2(events_path, audit / "category-batch-events.jsonl")
for source, name in [
    ("/tmp/agentloop-batch1-categories.log", "category-assessment-profile-artifact.log"),
    ("/tmp/agentloop-draft-evidence-current.log", "category-upload-evidence.log"),
    ("/tmp/agentloop-progressive-current-2.log", "category-round-limits.log"),
    ("/tmp/agentloop-storage-owner-current-2.log", "category-storage-owner.log"),
]:
    shutil.copy2(source, audit / name)
print(json.dumps({"summary": summary, "failureTypes": report["failureTypes"],
    "baselineAtomicReviewCounts": report["baselineAtomicReviewCounts"]}, ensure_ascii=False))
