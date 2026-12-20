"""Summarize synthetic Multi Runtime trials. Content checks remain separate."""
from pathlib import Path
import json
import sys

root = Path(__file__).parent


def measure(label, count, task):
    report = json.loads((root / f"upload-{label}-{count}" / f"{task}.json").read_text())
    requests = report["requests"]
    wire = report["wire"]
    events = [e[0] for e in report["events"]]
    usage = [request.get("usage", {}) for request in requests]
    assert all(all(k in u for k in ("inputTokens", "outputTokens", "cacheReadInputTokens", "inputTokensNoCache"))
               for u in usage), "Missing provider details, do not assume zero"
    execution = [m for m in wire if "request_work_transition" in (m.get("tools") or [])]
    reads = report["reads"]
    bound = report.get("uploads", [])
    totals = {k: sum(u[k] for u in usage) for k in ("inputTokens", "outputTokens", "cacheReadInputTokens", "inputTokensNoCache")}
    return dict(task=task, extraTools=count, id=report["id"], status=report["status"],
                models=sorted({m["model"] for m in wire}),
                inputMode=report.get("input"), selectedUploads=len(bound), reads=len(reads),
                boundFullRead=bool(bound and any(r[0] in bound and r[1:] == [2, 2] for r in reads)),
                resolverRejected=events.count("conversation.turn.resolution_rejected"),
                methodTurns=events.count("planning.turn.started"), admitted="plan.admitted" in events,
                candidateRejected=events.count("candidate.rejected"), waiting="run.waiting_user" in events,
                assessment=events.count("assessment.turn.completed"), delivery=events.count("terminal.delivery_committed"),
                operations=report["calls"], executionRequests=len(execution),
                readerExposures=sum("read_source" in m["tools"] for m in execution),
                unrelatedExposures=sum(t.startswith("lookup_") for m in execution for t in m["tools"]),
                toolChanges=sum(a["schema"] != b["schema"] for a,b in zip(execution,execution[1:])),
                chunksInRequests=[[m.get("headCopies"),m.get("chunkCopies")] for m in wire],
                artifactInRequests=[m.get("priorContent") for m in wire],
                http=len(wire), completed=len(usage), ms=report["ms"], **totals)


def summary(rows):
    total = {key: sum(r[key] for r in rows) for key in (
        "http", "completed", "ms", "inputTokens", "outputTokens", "cacheReadInputTokens", "inputTokensNoCache",
        "resolverRejected", "methodTurns", "admitted", "candidateRejected", "assessment", "waiting", "delivery",
        "reads", "boundFullRead", "executionRequests", "readerExposures", "unrelatedExposures", "toolChanges")}
    total["tokens"] = total["inputTokens"] + total["outputTokens"]
    total["hitPct"] = round(total["cacheReadInputTokens"] * 100 / total["inputTokens"], 2) if total["inputTokens"] else None
    return total


def compare(label):
    core = ["site", "summary", "correction"]
    extra = [] if label in ("before", "a", "b", "c") or label.startswith("correct-") else ["history", "mixed", "unrelated"]
    rows = [measure(label, n, task) for n in (0, 9) for task in core + extra]
    return {"core": summary([r for r in rows if r["task"] in core]),
            "summaryAndCorrection": summary([r for r in rows if r["task"] in core[1:]]),
            "all": summary(rows), "runs": rows}


if __name__ == "__main__":
    reports = {label: compare(label) for label in sys.argv[1:]}
    print(json.dumps(reports, indent=2))

