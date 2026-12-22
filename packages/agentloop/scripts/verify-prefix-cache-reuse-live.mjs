import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
// Isolated source candidates and real-model acceptance. Never resume archived Runs.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir, cp, stat, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { parseEnv, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { RouterIntegrations, loadHostIntegrationTools } from '../../../apps/agentloop-multi-runtime/src/runtime-host/service/router-integrations.ts';

const option = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined;
const output = resolve(option('--output') ?? 'verification/prefix-cache-reuse-20261217');
const archiveRoot = resolve(option('--archives') ?? 'apps/agentloop-multi-runtime/data/runtime-archives');
const sourceRoot = resolve(option('--source-root') ?? 'packages/agentloop/src');
const groups = Number(option('--groups') ?? 5);
assert.ok(Number.isSafeInteger(groups) && groups >= 1 && groups <= 10);
const sha = value => createHash('sha256').update(value).digest('hex');
await mkdir(output, { recursive: true });
const exists = path => stat(path).then(() => true, () => false);
async function files(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...await files(path)); else result.push(path);
  }
  return result.sort();
}
const snapshots = [];
for (const path of (await files(archiveRoot)).filter(path => path.includes('/snapshots/'))) {
  const value = JSON.parse(await readFile(path, 'utf8'));
  const run = value.summary?.run;
  if (run && (run.id.startsWith('e77decdf') || run.conversation_id === 'b7867b3d-7fd4-450f-8bf1-dc7e0750d04c')) snapshots.push({ path, value });
}
const sourcePdf = snapshots.find(item => item.value.summary.run.id.startsWith('e77decdf'));
const sourceRoute = snapshots.find(item => item.value.summary.run.id.startsWith('7ca89b63'));
assert.ok(sourcePdf && sourceRoute, 'Original Multi Runtime archives required');
const priorRuns = [...new Map(snapshots.filter(item => item.value.summary.run.conversation_id === sourceRoute.value.summary.run.conversation_id
  && item.value.summary.run.created_at < sourceRoute.value.summary.run.created_at).map(item => [item.value.summary.run.id, item])).values()];
const env = { ...parseEnv(await readFile('apps/agentloop-multi-runtime/.env', 'utf8')), ...process.env };
const routerUrl = 'http://127.0.0.1:8788';
const token = env.RUNTIME_DISPATCH_TOKEN ?? 'development-dispatch-token-123';
async function catalog() {
  const response = await fetch(`${routerUrl}/v1/internal/model-configuration`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runtimeId: 'general-01' }), signal: AbortSignal.timeout(10000) });
  assert.ok(response.ok, `Model catalog unavailable (${response.status})`);
  return response.json();
}
const models = await catalog();
const strategyConfig = JSON.parse(await readFile('apps/agentloop-multi-runtime/config/step-execution-strategy.json', 'utf8'));
const modelKey = option('--model') ?? sourcePdf.value.summary.run.model_key;
assert.ok(models.configuration.models[modelKey]);
const orderFunction = `function orderDefinitionsByPreference(definitions, preferredToolNames) {
  const preferredOrder = new Map(preferredToolNames.map((name, index) => [name, index]));
  return definitions.map((definition, index) => ({ definition, index, preference: preferredOrder.get(definition.name) }))
    .sort((left, right) => left.preference === undefined && right.preference === undefined ? left.index - right.index
      : left.preference === undefined ? 1 : right.preference === undefined ? -1 : left.preference - right.preference)
    .map(({ definition }) => definition);
}
`;
if (!await exists(join(output, 'source-manifest.json'))) {
  const identities = {};
  for (const variant of ['baseline', 'c1', 'c2']) {
    const root = join(output, 'frozen', variant);
    await cp(sourceRoot, root, { recursive: true });
    if (variant !== 'c2') {
      const transport = join(root, 'runtime/decision-context-transport.ts');
      let text = await readFile(transport, 'utf8');
      assert.ok(text.includes('decisionContextToolDefinitions(tools: readonly ModelToolDefinition[])'), 'C2 source recipe changed; re-audit before freezing');
      text = text.replace('decisionContextToolDefinitions(tools: readonly ModelToolDefinition[])', 'decisionContextToolDefinitions(tools: readonly ModelToolDefinition[], hasObservations: boolean)')
        .replace('updates: { type: "array", items: { type: "object" } },', '...(hasObservations ? { updates: { type: "array", items: { type: "object" } } } : {}),')
        .replace('schema: decisionContextSchema(),', 'schema: decisionContextSchema(hasObservations),')
        .replace('decisionContextSchema()', 'decisionContextSchema(hasObservations: boolean)')
        .replace('updates: { type: "array", items: {\n', '...(hasObservations ? { updates: { type: "array", items: {\n')
        .replace('      } },\n      },', '      } } } : {}),\n      },');
      await writeFile(transport, text);
      const loop = join(root, 'runtime/agent-loop.ts');
      text = await readFile(loop, 'utf8');
      assert.ok(text.includes('const executionDefinitions = grantedMaterialized.definitions;') && text.includes('const definitions = current.definitions;'),
        'C1 assembly recipe changed; re-audit before freezing');
      for (const variable of ['executionDefinitions', 'definitions']) text = text.replace(`decisionContextToolDefinitions(${variable})`,
        `decisionContextToolDefinitions(${variable}, toolEvidence.length > 0 || messages.some(message => message.role === "tool") || committedDecisionEvents.some(event => ["tool.completed", "tool.failed", "tool.rejected"].includes(event.type)))`);
      if (variant === 'baseline') text = text.replace('const executionDefinitions = grantedMaterialized.definitions;',
        'const executionDefinitions = orderDefinitionsByPreference(grantedMaterialized.definitions, stepExecutionDecision.toolCatalog.preferredToolNames);')
        .replace('const definitions = current.definitions;', 'const definitions = orderDefinitionsByPreference(current.definitions, stepExecutionDecision.toolCatalog.preferredToolNames);') + '\n' + orderFunction;
      await writeFile(loop, text);
    }
    const entries = await Promise.all((await files(root)).map(async path => [path.slice(root.length + 1), sha(await readFile(path))]));
    identities[variant] = { sourceSha256: sha(JSON.stringify(entries)), files: Object.fromEntries(entries) };
  }
  const sources = [];
  for (const row of sourcePdf.value.tables.sources) {
    const content = await readFile(row.storage_path);
    assert.equal(sha(content), row.sha256, 'Source PDF changed');
    sources.push({ originalName: row.original_name, sha256: row.sha256, bytes: content.length });
  }
  await writeFile(join(output, 'source-manifest.json'), JSON.stringify({ modelKey, catalogRevision: models.revision,
    providerModel: models.configuration.models[modelKey].providerModel,
    inputs: { pdf: { archive: sourcePdf.path, runId: sourcePdf.value.summary.run.id, sources },
      route: { archive: sourceRoute.path, runId: sourceRoute.value.summary.run.id, priorRunIds: priorRuns.map(item => item.value.summary.run.id) } },
    identities, baseline: 'Current pre-change request behavior reconstructed by reversing only C1/C2; C0 diagnostics shared by all variants.',
    limits: 'Source overlays, not installed packages; archived terminal facts imported read-only into isolated SQLite, never executed.' }, null, 2));
}
// Explicit second C1 candidate. It differs only in ordering current candidates;
// it never carries tools forward from an earlier request.
await mkdir(join(output, 'frozen'), { recursive: true });
if (!await exists(join(output, 'frozen', 'identifier'))) {
  const root = join(output, 'frozen', 'identifier');
  await cp(join(output, 'frozen', 'c1'), root, { recursive: true });
  const path = join(root, 'runtime/agent-loop.ts');
  const sort = '.slice().sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)';
  const text = (await readFile(path, 'utf8')).replace('const executionDefinitions = grantedMaterialized.definitions;', `const executionDefinitions = grantedMaterialized.definitions${sort};`)
    .replace('const definitions = current.definitions;', `const definitions = current.definitions${sort};`);
  await writeFile(path, text);
  const entries = await Promise.all((await files(root)).map(async path => [path.slice(root.length + 1), sha(await readFile(path))]));
  const manifestPath = join(output, 'source-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.identities.identifier = { sourceSha256: sha(JSON.stringify(entries)), files: Object.fromEntries(entries) };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
}
if (process.argv.includes('--prepare-only')) { console.log(JSON.stringify({ prepared: true, output })); process.exit(0); }
const integrations = await loadHostIntegrationTools({ client: new RouterIntegrations({ routerUrl, runtimeId: 'general-01', token }),
  mcpConfigPath: resolve('apps/agentloop-multi-runtime/config/mcp-servers.json'), webDisabled: false, webOptions: {}, warn: () => {} });
const variants = option('--variants')?.split(',') ?? ['baseline', 'c1', 'c2'];
const scenarios = option('--scenarios')?.split(',') ?? ['pdf', 'route'];
assert.ok(variants.every(variant => ['baseline', 'c1', 'c2', 'identifier'].includes(variant)));
assert.ok(scenarios.every(scenario => ['pdf', 'route'].includes(scenario)));
async function importPrior(database) {
  const tableNames = new Set((await database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).map(row => row.name));
  for (const archived of priorRuns) {
    assert.equal(archived.value.summary.run.status, 'completed');
    const tables = archived.value.tables;
    await database.exec('BEGIN');
    try {
      await database.exec('PRAGMA defer_foreign_keys=ON');
      for (const name of ['conversations', ...Object.keys(tables).filter(key => key !== 'conversations')]) {
        if (!tableNames.has(name)) continue; // host/control tables are outside Kernel history
        assert.match(name, /^[a-z_][a-z0-9_]*$/);
        for (const row of tables[name] ?? []) {
          const keys = Object.keys(row); keys.forEach(key => assert.match(key, /^[a-z_][a-z0-9_]*$/));
          await database.prepare(`INSERT OR IGNORE INTO ${name} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row));
        }
      }
      for (const path of (await files(join(archived.path, '../../events'))).filter(path => path.endsWith('.json'))) {
        for (const row of JSON.parse(await readFile(path, 'utf8'))) await database.prepare('INSERT OR IGNORE INTO run_events(run_id,seq,type,payload_json,created_at) VALUES(?,?,?,?,?)')
          .run(row.run_id, row.seq, row.type, row.payload_json, row.created_at);
      }
      await database.exec('COMMIT');
    } catch (error) { await database.exec('ROLLBACK'); throw error; }
  }
}
try {
  for (let group = 0; group < groups; group++) for (const scenario of scenarios) for (const variant of (group % 2 ? [...variants].reverse() : variants)) {
    const directory = join(output, 'live', `${scenario}-${group + 1}-${variant}`);
    if (await exists(join(directory, 'summary.json'))) {
      const previous = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8'));
      if (previous.runId) continue;
      await writeFile(join(directory, 'summary.setup-failure.json'), JSON.stringify(previous, null, 2));
    }
    await mkdir(directory, { recursive: true });
    const load = name => import(pathToFileURL(join(output, 'frozen', variant, name)).href);
    const [{ RunService }, { AppDatabase }, { SkillService }, { LlmProviderRegistry }, executor, strategy] = await Promise.all([
      load('runtime/run-service.ts'), load('storage/database.ts'), load('skills/skill-service.ts'), load('runtime/provider-registry.ts'), load('computer/runtime-executor.ts'), load('runtime/step-execution-strategy.ts')]);
    const root = join(directory, 'workspace'); await mkdir(root, { recursive: true });
    const database = new AppDatabase(join(directory, 'runtime.sqlite'));
    const report = { group: group + 1, scenario, variant, modelKey, catalogRevision: models.revision, startedAt: new Date().toISOString(),
      boundary: 'Isolated source RunService + current Multi Router integrations; real resolver/execution/model Assessment/publication; not a running Host or installed-app acceptance.' };
    let runs, started;
    const startedAt = performance.now();
    try {
      if (scenario === 'route') await importPrior(database);
      const python = resolve('apps/agentloop-multi-runtime/data/local/runtime-tools/bin/python3');
      const runtimeExecutor = await executor.prepareRuntimeExecutor({ id: `prefix-cache-${variant}`, python,
        environment: { PYTHONDONTWRITEBYTECODE: '1', RUNTIME_PYTHON: python },
        sandbox: { mode: 'required' } });
      report.executor = await executor.verifyRuntimeExecutor(runtimeExecutor, { workspaceRoot: root, pythonModules: ['pypdf'] });
      const registry = LlmProviderRegistry.fromConfigObject(models.configuration, models.credentials);
      runs = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY }, database, skills: new SkillService(database), workspaceRoot: root, runtimeExecutor,
        tools: integrations.tools, modelFactory: () => registry.create(modelKey), defaultModelKey: modelKey,
        assessmentMode: 'advisory', stepExecutionStrategy: strategy.createStepExecutionStrategyProfile(strategyConfig.profile, strategyConfig.projection),
        stepCandidateControl: true, promptLayout: 'history-prefix-v1', maxSteps: 12, timeZone: 'Asia/Shanghai' });
      const original = (scenario === 'pdf' ? sourcePdf : sourceRoute).value.summary.run;
      const owner = original.owner_user_id;
      const sourceIds = [];
      if (scenario === 'pdf') for (const source of sourcePdf.value.tables.sources) sourceIds.push((await runs.uploadSource(owner,
        { originalName: source.original_name, mimeType: 'application/pdf', content: await readFile(source.storage_path) })).id);
      started = await runs.startConversation(owner, original.input, { allowDangerousTools: true, modelKey,
        ...(scenario === 'pdf' ? { sourceIds } : { conversationId: original.conversation_id }) });
      report.runId = started.id;
      const deadline = Date.now() + 300000;
      for (;;) {
        const run = await runs.get(owner, started.id);
        const events = await runs.events(owner, started.id);
        if (scenario === 'route' && !report.correctionSubmitted && run.status === 'running' && !run.assessment
          && events.some(event => event.type === 'tool.completed')) {
          await runs.submitInput(owner, started.id, { requestId: `correction-${group + 1}-${variant}`, text: '哥们，是上海到乌鲁木齐' });
          report.correctionSubmitted = true;
        }
        const human = await runs.currentHumanLoop(owner, started.id);
        if (human && scenario === 'pdf' && !report.pdfMergeConfirmation && human.responseSchema.type === 'select'
          && human.responseSchema.minSelections === 1 && human.responseSchema.maxSelections === 1) {
          const choices = human.responseSchema.options.filter(choice => /pdf/i.test(choice.label + (choice.description ?? ''))
            && /拼接/.test(choice.label + (choice.description ?? '')) && !/word|docx/i.test(choice.label));
          if (choices.length === 1) {
            // Declared experiment answer: concatenate the two original PDFs,
            // preserving page content/layout in original upload order. This is
            // part of the fixture, not an automatic product HIL policy.
            await runs.respondHumanLoop(owner, started.id, human.id, [choices[0].id], human.revision);
            report.pdfMergeConfirmation = { requestId: human.id, selectedId: choices[0].id };
            continue;
          }
        }
        if (human) report.unansweredHumanLoop = { kind: human.kind, title: human.title, responseType: human.responseSchema.type };
        if (run.status !== 'running' || run.assessment || human) break;
        if (Date.now() > deadline) { report.timedOut = true; await runs.cancel(owner, started.id); break; }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      await runs.whenRunIdle(started.id);
      const run = await runs.get(owner, started.id);
      const events = await runs.events(owner, started.id);
      await writeFile(join(directory, 'events.json'), JSON.stringify(events));
      await writeFile(join(directory, 'run.json'), JSON.stringify(run, null, 2));
      const completed = events.filter(event => event.type === 'model.request.completed');
      const known = completed.filter(event => event.data.cacheUsageReporting === 'reported' && typeof event.data.usage?.cacheReadInputTokens === 'number');
      Object.assign(report, { status: run.status, assessmentPending: Boolean(run.assessment),
        modelRequests: events.filter(event => event.type === 'model.request.started').length,
        failedRequests: events.filter(event => event.type === 'model.request.failed').length,
        cacheUsageCovered: known.length, completedRequests: completed.length,
        inputTokens: completed.reduce((sum, event) => sum + (event.data.usage?.inputTokens ?? 0), 0),
        cacheReadTokens: known.reduce((sum, event) => sum + event.data.usage.cacheReadInputTokens, 0),
        coveredInputTokens: known.reduce((sum, event) => sum + (event.data.usage.inputTokens ?? 0), 0),
        corrections: events.filter(event => /tool.rejected|candidate.rejected|assessment.validation.rejected|candidate.control_rejected/.test(event.type)).length,
        outputSha256: sha(run.output ?? ''), outputCharacters: (run.output ?? '').length,
        routeTargetCorrect: scenario === 'route' ? /乌鲁木齐/.test(run.output ?? '') : undefined,
        tools: events.filter(event => event.type === 'tool.completed').map(event => event.data.toolName),
      });
      if (scenario === 'pdf') {
        const artifacts = await runs.processArtifacts(owner, started.id);
        report.pdfChecks = [];
        for (const artifact of artifacts.filter(artifact => /\.pdf$/i.test(artifact.name ?? artifact.path ?? ''))) {
          const read = await runs.readProcessArtifact(owner, started.id, artifact.id);
          const file = join(directory, `delivery-${report.pdfChecks.length + 1}.pdf`);
          await writeFile(file, read.content);
          const script = `import sys,json,hashlib\nfrom pypdf import PdfReader\ndef signatures(path):\n r=PdfReader(path)\n return [(hashlib.sha256(p.get_contents().get_data() if p.get_contents() is not None else b'').hexdigest(),str(p.mediabox),str(p.cropbox),p.rotation,hashlib.sha256((p.extract_text() or '').encode()).hexdigest()) for p in r.pages]\na=signatures(sys.argv[1]);b=signatures(sys.argv[2]);c=signatures(sys.argv[3]);print(json.dumps({'sourcePages':[len(a),len(b)],'mergedPages':len(c),'orderedPageContentAndGeometryMatch':a+b==c}))`;
          const { stdout } = await promisify(execFile)(python, ['-I', '-B', '-c', script, ...sourcePdf.value.tables.sources.map(source => source.storage_path), file], { maxBuffer: 65536 });
          report.pdfChecks.push(JSON.parse(stdout));
        }
        report.businessPassed = run.status === 'completed' && report.pdfChecks.some(check => check.mergedPages === 20 && check.orderedPageContentAndGeometryMatch);
      } else {
        report.businessPassed = run.status === 'completed' && report.routeTargetCorrect === true && report.correctionSubmitted === true;
      }
    } catch (error) { report.failure = { code: error.code ?? error.name, message: String(error.message).slice(0, 300) }; }
    finally { if (runs && started && runs.isRunExecuting(started.id)) { await runs.cancel((scenario === 'pdf' ? sourcePdf : sourceRoute).value.summary.run.owner_user_id, started.id); await runs.whenRunIdle(started.id); } await database.close(); }
    report.durationMs = performance.now() - startedAt;
    await writeFile(join(directory, 'summary.json'), JSON.stringify(report, null, 2));
    await appendFile(join(output, 'requests-summary.jsonl'), JSON.stringify(report) + '\n');
    console.log(JSON.stringify({ scenario, group: group + 1, variant, status: report.status, requests: report.modelRequests, failure: report.failure,
      cacheRead: report.cacheReadTokens, uncachedInput: report.coveredInputTokens === undefined ? undefined : report.coveredInputTokens - report.cacheReadTokens }));
  }
} finally { await integrations.mcp.close?.(); }
