"""Offline acceptance of the isolated 189-row fixture only. Never access a service."""
import hashlib
import json
import sqlite3
from pathlib import Path
from urllib.parse import unquote
from openpyxl import load_workbook

root = Path(__file__).resolve().parent
columns = ("期间", "账套代码", "公司名称", "本位币", "共享中心")
expected = sorted(("202609", f"DEMO{i:03}", f"模拟企业{i}" if i else "模拟华东公司",
                   "CNY", "其他" if i else "华东") for i in range(189))

def inspect(folder):
    db = sqlite3.connect((folder / "host.sqlite").as_uri() + "?immutable=1", uri=True)
    def events(run):
        return [(kind,json.loads(data)) for kind,data in db.execute(
            "select type,payload_json from run_events where run_id=? order by seq", (run,))]
    def summary(task):
        run = json.loads((folder / (task + ".json")).read_text())["result"]
        history = events(run["id"])
        requests = [d for t,d in history if t == "model.request.completed"]
        values = {k: run[k] for k in ("id","status","ms","requests","wire")}
        values["resolverCalls"] = sum(d.get("purpose") == "conversation_turn_resolver" for d in requests)
        values["rejected"] = [d["category"] for t,d in history if t == "conversation.turn.resolution_rejected"]
        values["invalidEdits"] = values["rejected"].count("field_correction")
        values["modelErrors"] = sum(t=="model.request.failed" for t,d in history)
        for key in ("inputTokens", "outputTokens", "cacheReadInputTokens"):
            parts = [d.get("usage",{}).get(key) for d in requests]
            values[key] = sum(parts) if parts and None not in parts else None
        if values["inputTokens"] and values["cacheReadInputTokens"] is not None:
            values["uncached"] = values["inputTokens"] - values["cacheReadInputTokens"]
        return values
    result = {"case": folder.name, "lookup": summary("lookup"), "export": summary("export")}
    records = events(result["export"]["id"])
    descriptors = [json.loads(r[0]) for r in db.execute("select descriptor_json from registered_artifacts where run_id=?", (result["export"]["id"],))]
    outcome = db.execute("select status,result_json from run_outcomes where run_id=?", (result["export"]["id"],)).fetchone()
    db.close()
    def all_of(kind):
        return [d for t,d in records if t == kind]
    resolved = next(iter(all_of("conversation.turn.resolved")), {})
    inventory = resolved.get("taskIntent",{}).get("deliverables",[])
    attempts = all_of("conversation.turn.resolution_rejected")
    first = attempts[0].get("privateResolverDraft") if attempts else resolved
    def single_xlsx(outputs):
        return len(outputs)==1 and outputs[0]["kind"]=="spreadsheet" and outputs[0].get("format")=="xlsx" and outputs[0].get("expectedArtifactCount")==1
    plans = all_of("plan.proposed")
    query = [d for d in all_of("tool.planned") if d["toolName"].endswith("list_company_accounts")]
    completed = [d for d in all_of("tool.completed") if d["toolName"].endswith("list_company_accounts")]
    files = list((folder/"workspace").glob("**/*.xlsx"))
    exact = []
    for path in files:
        book = load_workbook(path, read_only=True, data_only=False)
        sheet = list(book.active.values)
        if len(book.sheetnames)==1 and sheet[0]==columns and sorted(sheet[1:])==expected:
            exact.append(path.name)
        book.close()
    source_ok=False
    for path in (folder/"workspace").glob("**/sources/*.json"):
        for source in json.loads(path.read_text()).get("sources",[]):
            if not any(source["sourceResultRef"]==d["resultRef"] for d in completed):
                continue
            data=json.loads(source["value"]["text"])
            if data.get("operation")!="baowu_list_company_accounts":
                continue
            rows = [(data["period"], row["accountCode"], row["companyName"], row["currency"], row["shareCenter"]) for row in data["matches"]]
            source_ok = (data["offset"]==0 and data["truncated"] is False and
                         data["matchCount"]==data["returnedCount"]==data["source"]["directoryRowCount"]==189 and sorted(rows)==expected)
    deliveries = all_of("terminal.delivery_committed")
    locked = [a for d in all_of("artifact.delivery_binding.observed") for a in d["bindings"]]
    published = bool(outcome and outcome[0]=="completed" and outcome[1] and json.loads(outcome[1])["publication"]["status"]=="published")
    downloads = json.loads((folder/"export.json").read_text())["result"].get("downloads")
    returned = None
    if downloads is not None:
        returned = False
        for obj in downloads:
            content = (folder/(obj["sha256"]+".xlsx")).read_bytes()
            digest = hashlib.sha256(content).hexdigest()
            returned = (len(downloads)==1 and digest==obj["sha256"] and obj["bytes"]==len(content)
                and any(p.name in exact and p.read_bytes()==content for p in files)
                and any(d["sha256"]==digest and d["registration"]["status"]=="registered"
                        and any(a["path"]==d["path"] and a["sha256"]==digest and a["bytes"]==len(content)
                                and a["targetId"]==inventory[0]["targetId"] for a in locked) for d in descriptors))
    candidates = all_of("candidate.submitted")
    claims = candidates[-1].get("deliveries",[]) if candidates else []
    claimed = bool(inventory and len(claims)==1 and claims[0]["targetId"]==inventory[0]["targetId"] and len(claims[0]["artifactRefs"])==1)
    result.update(published=published, candidateBound=claimed, downloadedExact=returned,firstAccepted=bool(resolved) and not attempts,
        firstXlsx=single_xlsx(first["taskIntent"].get("deliverables",[])) if first and "taskIntent" in first else None,
        finalXlsx=single_xlsx(inventory), relation=resolved.get("relation"),
        priorGoalSelected=resolved.get("targetRunId")==result["lookup"]["id"],
        resolvedPeriod=resolved.get("temporalScope",{}).get("expression"),
        plannedSkill=bool(plans) and "discovered:company-accounts-export" in plans[0].get("selectedSkillIds",[]),
        firstPlanAdmitted=len(plans)==len(all_of("plan.admitted"))==1,
        queryArguments=[q["arguments"] for q in query],sourceExact=source_ok,
        files=len(files), exactWorkbooks=len(exact), failedActions=len(all_of("action.failed")),
        modelApproved=any(a.get("assessmentMethod")=="model" and a.get("approvalPolicy")=="assessed" for a in all_of("candidate.approved")),
        linkedDelivery=len(deliveries)==1 and sum(unquote(deliveries[0]["output"]).count("]("+d["path"]+")") for d in descriptors if d["name"] in exact)==1)
    result["fixturePass"]=returned is not False and published and claimed and all(result[k] for k in ("finalXlsx","plannedSkill","sourceExact","modelApproved","linkedDelivery")) and result["queryArguments"]==[{"period":"202609"}] and result["files"]==result["exactWorkbooks"]==1
    return result

if __name__ == "__main__":
    rows = [inspect(p) for p in sorted(root.glob("accounts-*")) if (p/"export.json").exists()]
    for row in rows:
        v = row["export"]
        print(row["case"], v["id"][:8], v["ms"], v["requests"], v["inputTokens"], v["outputTokens"], v["cacheReadInputTokens"],v.get("uncached"),v["rejected"],row["firstXlsx"],row["resolvedPeriod"],row["sourceExact"],row["linkedDelivery"],row["fixturePass"])
    probes = {p.parent.name:json.loads(p.read_text()) for p in sorted(root.glob("intent-*-formats/probes.json"))}
    (root/"intent-formats-results.json").write_text(json.dumps(probes,ensure_ascii=False,indent=2)+"\n")
    (root/"accounts-metrics.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2)+"\n")

