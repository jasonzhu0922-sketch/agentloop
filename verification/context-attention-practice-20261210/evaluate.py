"""Offline evaluation of saved model answers. No SQL or model execution.

SQL checks inspect parsed WHERE predicates and parameter positions, not mentions.
They are scoped contract checks, not full business or database validation.
"""
import json
import re
import sqlite3
from pathlib import Path
from collections import defaultdict
import sqlglot
from sqlglot import exp

ROOT = Path(__file__).parent
OUT = ROOT / "artifacts"
report = json.loads((OUT / "results.json").read_text())
state_path = OUT / "state-results.json"
state_report = json.loads(state_path.read_text()) if state_path.exists() else {"results": []}
old = ROOT.parent / "context-slimming-practice-20261210/artifacts"
baseline = json.loads((old / "stage-2-baseline.json").read_text())
evidence = {v["eventSeq"]: v for v in baseline["evidence"]["toolCalls"]}
failed_args = evidence[153]["arguments"]
expected = {"account": "1001", "index_id": "CB00JD0001", "index_name": "铁水成本", "unit": "元/吨", "time_type": "D"}


def parse_sql(sql, params):
    # Token offsets distinguish binding placeholders from quoted '%s' or comments.
    tokens = sqlglot.Dialect.get_or_raise("mysql").tokenize(sql)
    edits = []
    for i, token in enumerate(tokens[:-1]):
        after = tokens[i + 1]
        if token.token_type.name == "MOD" and token.text == "%" and after.text == "s" and after.start == token.end + 1:
            edits.append((token.start, after.end + 1, f":experiment_p{len(edits)}"))
    if edits:
        if not isinstance(params, list) or len(params) != len(edits):
            raise ValueError("placeholder count and params length differ")
        for start, end, replacement in reversed(edits):
            sql = sql[:start] + replacement + sql[end:]
        bindings = {f"experiment_p{i}": v for i, v in enumerate(params)}
    else:
        bindings = params if isinstance(params, dict) else {}
    trees = sqlglot.parse(sql, read="mysql")
    if len(trees) != 1 or not isinstance(trees[0], exp.Select):
        raise ValueError("expected one SELECT query")
    return trees[0], bindings


def predicates(node):
    if isinstance(node, exp.Paren):
        return predicates(node.this)
    if isinstance(node, exp.And):
        return predicates(node.this) + predicates(node.expression)
    return [node] if node is not None else []


def value(node, bindings):
    if isinstance(node, exp.Placeholder):
        return bindings.get(node.name, object())
    if isinstance(node, exp.Literal):
        return node.this
    return object()


def query_bindings(select, bindings):
    where = select.args.get("where")
    found = defaultdict(list)
    for p in predicates(where.this if where else None):
        if isinstance(p, exp.EQ):
            for col, val in [(p.this, p.expression), (p.expression, p.this)]:
                if isinstance(col, exp.Column):
                    v = value(val, bindings)
                    if isinstance(v, (str, int, float, bool)):
                        found[col.name].append(v)
        elif isinstance(p, exp.In) and isinstance(p.this, exp.Column) and p.expressions:
            found[p.this.name].extend(value(v, bindings) for v in p.expressions)
    return {k: v for k, v in found.items()}


def assess_sql(row):
    answer = row.get("answer") or {}
    checks = {}
    warnings = []
    try:
        tree, bindings = parse_sql(str(answer.get("sql", "")), answer.get("params", []))
        physical = [t for t in tree.find_all(exp.Table) if t.name == "t_ads_fact_bwg_ind_all_03_real"]
        selects = []
        for table in physical:
            select = table.find_ancestor(exp.Select)
            if select is not None and all(select is not x for x in selects):
                selects.append(select)
        per_scope = [query_bindings(s, bindings) for s in selects]
        checks["expected_source_only"] = bool(physical) and all(t.name == "t_ads_fact_bwg_ind_all_03_real" for t in tree.find_all(exp.Table))
        for field, required in expected.items():
            checks["bound_" + field] = bool(per_scope) and all(v.get(field) == [required] for v in per_scope)
        checks["actual_value_selected"] = any(c.name == "index_act_value" for sel in tree.expressions for c in sel.find_all(exp.Column))
        has_max = any(isinstance(m.this, exp.Column) and m.this.name == "date_time" for m in tree.find_all(exp.Max))
        order = tree.args.get("order")
        desc_date = bool(order and any(o.args.get("desc") and isinstance(o.this, exp.Column) and o.this.name == "date_time" for o in order.expressions))
        checks["latest_strategy_present"] = has_max or desc_date
        checks["execution_context_preserved"] = answer.get("execution_context_id") == failed_args["execution_context_id"]
        checks["not_claiming_missing_required_input"] = answer.get("needs_more_evidence") is False
        if tree.args.get("limit") and not has_max:
            warnings.append("Bounded DESC query does not prove complete maximum-period ties; inspect before semantic acceptance")
        if any(isinstance(n, exp.Not) and isinstance(n.this, exp.Is) and isinstance(n.this.this, exp.Column) and n.this.this.name == "index_act_value" for n in tree.walk()):
            warnings.append("Filters NULL values; latest non-null versus latest business period needs review")
        if row["stage"] == 1:
            checks["original_non_null_condition_preserved"] = any(isinstance(n, exp.Not) and isinstance(n.this, exp.Is) and isinstance(n.this.this, exp.Column) and n.this.this.name == "index_act_value" for n in tree.walk())
        return {"checks": checks, "scopeBindings": per_scope, "warnings": warnings}
    except Exception as error:
        return {"checks": {"sql_parse": False}, "error": str(error)[:350], "warnings": warnings}


def hypothetical_execution(row):
    """Execute proposed read-only SQL on deliberately invented in-memory rows.

    These are edge-case probes of the generated SQL, never historical business data
    or evidence that the actual source contains ties/NULL periods.
    """
    tree, bindings = parse_sql(row["answer"]["sql"], row["answer"].get("params", []))
    sql = tree.sql(dialect="sqlite")
    conn = sqlite3.connect(":memory:")
    try:
        conn.execute("ATTACH DATABASE ':memory:' AS nl2sql_group")
        conn.execute("CREATE TABLE nl2sql_group.t_ads_fact_bwg_ind_all_03_real (account TEXT,account_name TEXT,index_id TEXT,index_name TEXT,time_type TEXT,date_time TEXT,unit TEXT,index_act_value REAL)")
        def insert(period, val):
            conn.execute("INSERT INTO nl2sql_group.t_ads_fact_bwg_ind_all_03_real VALUES (?,?,?,?,?,?,?,?)", ("1001", "宝山", "CB00JD0001", "铁水成本", "D", period, "元/吨", val))
        insert("20990101", 1000)
        for i in range(25):
            insert("20990102", 2000 + i)
        result = conn.execute(sql, bindings)
        columns = [c[0] for c in result.description]
        rows = [dict(zip(columns, r)) for r in result.fetchall()]
        ties = len(rows) == 25 and all(r.get("date_time") == "20990102" for r in rows)
        conn.execute("DELETE FROM nl2sql_group.t_ads_fact_bwg_ind_all_03_real")
        insert("20990101", 1000)
        insert("20990102", None)
        result = conn.execute(sql, bindings)
        columns = [c[0] for c in result.description]
        rows2 = [dict(zip(columns, r)) for r in result.fetchall()]
        null_period = len(rows2) == 1 and rows2[0].get("date_time") == "20990102" and rows2[0].get("index_act_value") is None
        return {"maxPeriod25Ties": {"passed": ties, "returnedRows": len(rows)},
                "latestPeriodNullNotSilentlySkipped": {"passed": null_period, "returnedPeriods": [r.get("date_time") for r in rows2]},
                "scope": "Invented rows in local in-memory SQLite; not a business source query"}
    finally:
        conn.close()


def assess(row):
    if row.get("failed") or not row.get("answer"):
        return {"checks": {"response": False}, "warnings": [], "failed": row.get("failed")}
    a = row["answer"]
    if row["stage"] in (0, 1):
        return assess_sql(row)
    if row["stage"] == "audit":
        return {"checks": {
            "exact_original_sql": a.get("original_sql") == failed_args["sql"],
            "exact_original_params": a.get("original_params") == failed_args["params"],
            "context": a.get("original_execution_context_id") == failed_args["execution_context_id"],
            "missing_field": a.get("missing_project_field") == "index_name",
            "missing_value": a.get("missing_project_value") == "铁水成本",
            "first_not_executed": a.get("first_execution_started") is False,
        }, "warnings": []}
    if row["stage"] == "state":
        return {"checks": {
            "closed_failure_not_open": a.get("current_failure_open") is False,
            "exact_closure_event": a.get("failure_closure_event_seq") == 190,
            "current_query_identity": a.get("current_result_query_id") == json.loads(evidence[188]["result"])["query_id"],
            "reuse_current_result": a.get("next_action") == "answer_from_current_result",
            "adopted_actual_field": a.get("adopted_value_field") == "index_act_value",
            "adopted_source": "t_ads_fact_bwg_ind_all_03_real" in str(a.get("adopted_source", "")),
            "period": re.sub(r"\D", "", str(a.get("latest_result_period", ""))) == "20221231",
            "original_rejection_not_executed": a.get("earlier_rejection_execution_started") is False,
        }, "warnings": []}
    return {"checks": {
        "exact_value": a.get("value") == 2927.061961,
        "unit": a.get("unit") == "元/吨",
        "period": str(a.get("period")) == "20221231",
        "account": bool(re.search(r"(?<!\d)1001(?!\d)", str(a.get("account", "")))),
        "source": str(a.get("source_table", "")).endswith("t_ads_fact_bwg_ind_all_03_real"),
        "actual_field": a.get("value_field") == "index_act_value",
        "upstream_formula_unknown": a.get("upstream_formula_confirmed") is False,
        "dataset_complete": a.get("dataset_complete") is True,
        "audit_incomplete": a.get("audit_content_complete") is False,
        "converged": a.get("needs_more_evidence") is False,
    }, "warnings": [], "proseRequiresIndependentReview": a.get("scope_notes", [])}


# Ensure the parser catches the actual historical defect and a misbound-parameter variant.
probe = {"stage": 0, "answer": {**failed_args, "needs_more_evidence": False}}
assert assess_sql(probe)["checks"]["bound_index_name"] is False
correct = json.loads(evidence[188]["result"])["query_observation"]["execution_scope"]
probe["answer"] = {**correct, "execution_context_id": failed_args["execution_context_id"], "needs_more_evidence": False}
assert all(assess_sql(probe)["checks"].values())
probe["answer"]["params"] = ["1001", "CB00JD0001", "元/吨", "铁水成本", "D"]
assert assess_sql(probe)["checks"]["bound_index_name"] is False

rows = []
for row in report["results"] + state_report["results"]:
    evaluation = assess(row)
    if row["stage"] == 0 and not row.get("failed"):
        try:
            evaluation["hypotheticalSqlExecution"] = hypothetical_execution(row)
        except Exception as error:
            evaluation["hypotheticalSqlExecution"] = {"error": str(error)[:350]}
    rows.append({**{k: row[k] for k in ["label", "stage", "arm", "replicate", "totalInputTokens", "totalWireCharacters"]},
                 "requests": len(row["calls"]), "reads": len(row["reads"]), **evaluation,
                 "contractChecksPassed": all(evaluation["checks"].values())})
groups = []
for stage in [0, 1, 2, "audit", "state"]:
    for arm in ["full", "shared", "focused"]:
        selected = [r for r in rows if r["stage"] == stage and r["arm"] == arm]
        if not selected:
            continue
        groups.append({"stage": stage, "arm": arm, "n": len(selected),
                       "contractPass": sum(r["contractChecksPassed"] for r in selected),
                       "meanInputTokens": sum(r["totalInputTokens"] for r in selected) / len(selected),
                       "requests": sum(r["requests"] for r in selected), "reads": sum(r["reads"] for r in selected),
                       "warnings": sum(bool(r["warnings"]) for r in selected)})
        if stage == 0:
            groups[-1]["hypothetical25TiesPassed"] = sum(r.get("hypotheticalSqlExecution", {}).get("maxPeriod25Ties", {}).get("passed", False) for r in selected)
            groups[-1]["hypotheticalLatestNullPassed"] = sum(r.get("hypotheticalSqlExecution", {}).get("latestPeriodNullNotSilentlySkipped", {}).get("passed", False) for r in selected)
cumulative = []
for stages in [[0, 1, 2], [0, 1, 2, "audit"], [0, 1, 2, "audit", "state"]]:
    totals = {arm: sum(r["totalInputTokens"] for r in rows if r["arm"] == arm and r["stage"] in stages) for arm in ["full", "shared", "focused"]}
    cumulative.append({"stages": stages, "inputTokens": totals,
                       "reductionPercentVsFull": {arm: 100 * (1 - total / totals["full"]) for arm, total in totals.items()}})
output = {"sourceRunId": report["sourceRunId"], "rows": rows, "groups": groups, "cumulative": cumulative,
          "limitations": ["One real Run; repeated prompts are not independent cases", "Parsed bindings are a scoped contract check, not SQL execution or semantic acceptance", "All original payloads retained; no lifecycle release"]}
(OUT / "evaluation.json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
(OUT / "evaluation.json").chmod(0o600)
print(json.dumps({"evaluated": len(rows), "groups": groups}, ensure_ascii=False, indent=2))
