import json
import shutil
from collections import Counter
from pathlib import Path

audit = Path("verification/plan-admission-execution-audit-20261217")
events_path = Path("/tmp/agentloop-plan-admission-final-events.jsonl")
events = [json.loads(line) for line in events_path.read_text().splitlines() if line.startswith("{")]
failures = [event for event in events if event.get("type") == "test:fail"]
summary = [event for event in events if event.get("type") == "test:summary"][-1]["data"]
baseline = json.loads((audit / "failure-classification.json").read_text())
prior = {(Path(item["file"]).name, item["test"]): item for item in baseline["items"]}
items = []
for event in failures:
    error = event["details"]["error"]
    key = (Path(event["file"]).name, event["name"])
    previous = prior.get(key)
    items.append({
        "file": event["file"], "line": event["line"], "test": event["name"],
        "failureType": error.get("failureType"),
        "priorCategory": previous["category"] if previous else None,
        "priorCategoryIsDeletionApproval": False,
        "behaviorValueReview": "pending_individual_review",
        "protocolMatchReview": "pending_individual_review",
        "reviewGuidance": "test-value-review.md",
        "error": error,
    })
atomic = [item for item in items if item["failureType"] == "testCodeFailure"]
report = {
    "source": "current-final-events.jsonl", "summary": summary,
    "failureTypes": dict(Counter(item["failureType"] for item in items)),
    "atomicCategoriesCarriedFromOriginalAudit": dict(Counter(item["priorCategory"] or "new_or_unmapped" for item in atomic)),
    "classificationBoundary": "Prior categories are triage hints, not completed behavior-value or protocol reviews. Completed sample reviews and coverage debts are in test-value-review.md.",
    "items": items,
}
(audit / "current-final-triage.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
for source, target in [
    (events_path, "current-final-events.jsonl"),
    (Path("/tmp/agentloop-assessment-current-validation.log"), "current-assessment-prefix-validation.log"),
    (Path("/tmp/agentloop-current-source-consumers.log"), "current-source-consumers.log"),
]:
    shutil.copy2(source, audit / target)
print(json.dumps({"summary": summary, "failureTypes": report["failureTypes"]}, ensure_ascii=False))
