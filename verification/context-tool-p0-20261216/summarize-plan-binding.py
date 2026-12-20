"""Read only non-prose plan capability bindings from the isolated P0 Run."""
import json
import sqlite3
import sys
from pathlib import Path

live_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).parent / "live-binding-current"
if not live_dir.is_absolute():
    live_dir = Path(__file__).parent / live_dir
db_path = live_dir / "runtime.sqlite"
db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
run_id = db.execute("SELECT run_id FROM run_events LIMIT 1").fetchone()[0]
rows = db.execute(
    """SELECT s.step_id, s.required_capabilities_json, s.recommended_tool_names_json,
              s.execution_binding_json
       FROM plan_steps AS s JOIN plans AS p ON p.id=s.plan_id WHERE p.run_id=?
       ORDER BY p.version, s.position""",
    (run_id,),
).fetchall()
steps = []
for step_id, capabilities_raw, recommended_raw, binding_raw in rows:
    binding = json.loads(binding_raw) if binding_raw else {}
    steps.append({
        "stepId": step_id,
        "requiredCapabilityIds": json.loads(capabilities_raw),
        "recommendedToolCount": len(json.loads(recommended_raw)),
        "bindingSchema": binding.get("schema"),
        "resolvedToolNameCount": len(binding.get("resolvedToolNames", [])),
        "methodSelection": (binding.get("methodSelection") or {}).get("kind"),
        "eligibleEvidenceProducerCount": len(binding.get("eligibleEvidenceProducers", [])),
    })
observed_tool_names = sorted({
    (event.get("data", event).get("name") or event.get("data", event).get("toolName"))
    for (payload,) in db.execute(
        "SELECT payload_json FROM run_events WHERE type='assistant.tool_call.committed'"
    )
    if (event := json.loads(payload)) and (event.get("data", event).get("name") or event.get("data", event).get("toolName"))
})
output = {
    "boundary": "Isolated synthetic Run. Omits user goal, Plan prose, schema bodies and tool arguments.",
    "steps": steps,
    "observedToolNames": observed_tool_names,
}
(live_dir / "plan-binding-summary.json").write_text(json.dumps(output, indent=2) + "\n")
print(json.dumps(output))
