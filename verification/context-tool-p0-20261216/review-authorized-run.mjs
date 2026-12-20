import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const folder = process.argv[2] ?? 'live-capability-plan-authorized';
const root = new URL(`./${folder}/`, import.meta.url);
const summary = JSON.parse(await readFile(new URL('summary.json', root), 'utf8'));
const db = new DatabaseSync(new URL('runtime.sqlite', root).pathname, { readOnly: true });
try {
  const runId = db.prepare('SELECT run_id FROM run_events LIMIT 1').get().run_id;
  const steps = db.prepare(`SELECT s.step_id, s.required_capabilities_json, s.execution_binding_json
    FROM plan_steps s JOIN plans p ON p.id=s.plan_id WHERE p.run_id=? ORDER BY p.version, s.position`)
    .all(runId).map(row => {
      const binding = JSON.parse(row.execution_binding_json ?? '{}');
      return { stepId: row.step_id, capabilityIds: JSON.parse(row.required_capabilities_json),
        bindingSchema: binding.schema, resolvedToolCount: binding.resolvedToolNames?.length ?? 0 };
    });
  const observedToolNames = [...new Set(db.prepare("SELECT payload_json FROM run_events WHERE type='assistant.tool_call.committed'")
    .all().map(row => { const e=JSON.parse(row.payload_json), d=e.data ?? e; return d.name ?? d.toolName; }).filter(Boolean))].sort();
  const execution = summary.requestComposition.map((request, index) => ({ request, index }))
    .filter(({ request }) => request.phase === 'execution');
  // Sample projection from existing capability definitions; this is analysis only,
  // not the model-visible selector and not proof that other methods are unnecessary.
  const supported = new Set([
    'request_human_loop',
    'computer_list_directory', 'computer_find_files', 'computer_search_text', 'computer_read_file',
    'computer_compute_table', 'computer_write_file', 'computer_patch_file', 'computer_run_command',
    'convert_artifact', 'verify_artifact_acceptance', 'register_artifacts', 'submit_step_candidate',
  ]);
  const candidate = execution.map(({ request, index }) => {
    const tools = request.tools;
    const visible = tools.filter(tool => supported.has(tool.name));
    const chars = values => values.reduce((sum, tool) => sum + tool.descriptionCharacters + tool.schemaCharacters, 0);
    const allNames = tools.map(tool => tool.name);
    return {
      request: index + 1,
      currentToolCount: tools.length,
      currentDefinitionCharacters: chars(tools),
      sampleCapabilityToolCount: visible.length,
      sampleCapabilityDefinitionCharacters: chars(visible),
      omittedToolNames: allNames.filter(name => !supported.has(name)),
      observedCallsRemainVisible: observedToolNames.every(name => visible.some(tool => tool.name === name)),
    };
  });
  const report = {
    boundary: 'Isolated synthetic Run. Character counts include tool name, description, schema and encoding cost only approximately via description+schema; no prompt/tool bodies or arguments copied here.',
    run: { status: summary.status, completed: summary.status === 'completed', passed: summary.passed,
      firstDecisionPassed: summary.firstDecisionPassed, requestCount: summary.requests,
      rejectionCount: summary.rejections?.length ?? 0,
      registeredAndMatchedArtifact: summary.artifacts?.length === 1 && summary.artifacts[0].registered && summary.artifacts[0].matches },
    steps,
    observedToolNames,
    sampleCapabilityProjection: {
      applied: false,
      basis: 'workspace_file_read, workspace_command_computation, workspace_artifact_write, artifact_acceptance plus target publication and HIL controls',
      requests: candidate,
    },
  };
  await writeFile(new URL('capability-plan-authorized-review.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ run: report.run, steps, observedToolNames,
    requests: candidate.map(({request,currentToolCount,sampleCapabilityToolCount,currentDefinitionCharacters,sampleCapabilityDefinitionCharacters,observedCallsRemainVisible}) => ({request,currentToolCount,sampleCapabilityToolCount,characterDelta:currentDefinitionCharacters-sampleCapabilityDefinitionCharacters,observedCallsRemainVisible})) }));
} finally { db.close(); }
