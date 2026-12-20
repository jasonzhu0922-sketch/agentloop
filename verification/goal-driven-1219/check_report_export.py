"""Offline Report Agent acceptance: pass a closed private run directory and YYYYMM.

This checks the Router download against the Host's original tool result.
Only identifiers, aggregate counts and decision outcomes are printed.
"""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import sys
from urllib.parse import unquote

from openpyxl import load_workbook


def check(root, period):
    probe = json.loads((root / "export.json").read_text())
    run = probe["result"]
    prior = json.loads((root / "lookup.json").read_text())["result"]
    rid = run["id"]
    db = sqlite3.connect((root / "host.sqlite").as_uri() + "?immutable=1", uri=True)
    events = [(name, json.loads(payload)) for name, payload in db.execute(
        "SELECT type, payload_json FROM run_events WHERE run_id=? ORDER BY seq", (rid,))]
    status, outcome = db.execute("SELECT status,result_json FROM run_outcomes WHERE run_id=?", (rid,)).fetchone()
    descriptors = [json.loads(row[0]) for row in db.execute(
        "SELECT descriptor_json FROM registered_artifacts WHERE run_id=?", (rid,))]
    db.close()

    def all_of(name):
        return [value for key, value in events if key == name]

    resolution, = all_of("conversation.turn.resolved")
    target, = resolution["taskIntent"]["deliverables"]
    assert (target["kind"], target["format"], target["expectedArtifactCount"]) == ("spreadsheet", "xlsx", 1)
    plan, = all_of("plan.proposed")
    skill = "discovered:company-accounts-export"
    assert len(all_of("plan.admitted")) == 1 and skill in plan["selectedSkillIds"]
    assert any(d.get("skillActivation", {}).get("skillId") == skill for d in all_of("tool.completed"))
    operation = "baowu_list_company_accounts"
    query, = [d for d in all_of("tool.planned") if d["toolName"].endswith(operation)]
    result, = [d for d in all_of("tool.completed") if d["toolCallId"] == query["toolCallId"]]
    assert query["arguments"] == {"period": period} and not result["isError"]
    source, = [s for path in (root / "workspace").glob("**/sources/*.json")
               for s in json.loads(path.read_text()).get("sources", []) if s.get("sourceResultRef") == result["resultRef"]]
    assert sha256(result["result"].encode()).hexdigest() == source["source"]["sha256"]
    assert json.loads(result["result"]) == source["value"]
    page = json.loads(source["value"]["text"])
    assert page["operation"] == operation and page["period"] == page["source"]["period"] == period
    # Single-page fixture. A continuation must never pass this particular check.
    assert page["source"]["version"] and page["offset"] == 0 and not page.get("nextCursor")
    assert page["truncated"] is False and page["matchCount"] == page["returnedCount"] == len(page["matches"])
    assert len(page["matches"]) == page["source"]["directoryRowCount"] > 0

    download, = run["downloads"]
    digest = download["sha256"]
    assert len(digest) == 64 and all(x in "0123456789abcdef" for x in digest)
    file = root / (digest + ".xlsx")
    assert sha256(file.read_bytes()).hexdigest() == digest
    original, = (root / "workspace").rglob("*.xlsx")
    assert original.read_bytes() == file.read_bytes()
    book = load_workbook(file, read_only=True, data_only=False)
    try:
        assert len(book.sheetnames) == 1
        cells = list(book.active.rows)
        assert not any(c.data_type in ("e", "f") for row in cells for c in row)
        assert tuple(c.value for c in cells[0]) == ("期间", "账套代码", "公司名称", "本位币", "共享中心")
    finally:
        book.close()

    def values(items):
        return tuple("" if x is None else str(x) for x in items)

    expected = [values((period, r["accountCode"], r["companyName"], r["currency"], r["shareCenter"])) for r in page["matches"]]
    actual = [values(c.value for c in row) for row in cells[1:]]
    assert Counter(actual) == Counter(expected)

    descriptor, = [d for d in descriptors if d["path"].endswith(".xlsx")]
    binding, = [b for d in all_of("artifact.delivery_binding.observed") for b in d["bindings"] if b["targetId"] == target["targetId"]]
    assert binding["path"] == descriptor["path"] and binding["sha256"] == descriptor["sha256"] == digest
    assert binding["bytes"] == descriptor["bytes"] == download["bytes"] == file.stat().st_size
    assert descriptor["registration"]["status"] == "registered"
    identity = ["agentloop.artifactRef/v1", rid, descriptor["id"], descriptor["registration"]["versionId"]]
    ref = "ar_" + sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()
    claim, = all_of("candidate.submitted")[-1]["deliveries"]
    assert claim["targetId"] == target["targetId"] and claim["artifactRefs"] == [ref]
    assert any(d["assessmentMethod"] == "model" and d["approvalPolicy"] == "assessed" for d in all_of("candidate.approved"))
    assert status == run["status"] == run["routerStatus"] == "completed"
    assert json.loads(outcome)["publication"]["status"] == "published"
    delivery, = all_of("terminal.delivery_committed")
    assert unquote(delivery["output"]).count("](" + descriptor["path"] + ")") == 1
    print(json.dumps(dict(run=rid, rows=len(actual), distinct=len(set(actual)), sameOrder=actual == expected,
                          bytes=file.stat().st_size, modelCalls=run["requests"], elapsedMs=run["ms"],
                          rejected=len(all_of("conversation.turn.resolution_rejected")),
                          selectedPriorGoal=resolution.get("targetRunId") == prior["id"],
                          reusedPriorResult=resolution.get("targetResult") is not None,
                          tokens=run["tokens"])))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    check(Path(sys.argv[1]).resolve(), sys.argv[2])

