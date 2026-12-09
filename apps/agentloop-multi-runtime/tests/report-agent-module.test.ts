import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppDatabase, assertModelPromptSections } from '@zhujun/agentloop';
import { packageReportAgent, reportAgentSourceRoot } from '../scripts/package-report-agent.ts';
import { verifyExternalModule } from '../src/platform/module-package.ts';
import { sandboxCommand } from '../../../packages/agentloop/dist/computer/command-sandbox.js';
import { OpenAICompatibleModel, ResponsesModel } from '../../../packages/agentloop/dist/runtime/models.js';
import { renderPromptBlocks } from '../../../packages/agentloop/dist/runtime/prompt-sections.js';
import { createAgentRuntime } from '../src/platform/runtime-factory.ts';
import { buildReportPlanSeed, preservePlanningCandidateScope, reportPlanningExtensionContext } from '../agents/report-agent/src/report-planning-context.ts';
import { bindRequiredSkillCompanions } from '../../../packages/agentloop/src/planning/admission.ts';
const exec = promisify(execFile);
const source = reportAgentSourceRoot;

test('Report planning contract binds unresolved directory prerequisites to a leaf grant', () => {
  const context: any = reportPlanningExtensionContext([
    { id: 'discovered:ledger-directory', name: 'ledger-directory', description: 'Period-bound company catalog.', instructions: '',
      agentLoop: { roles: ['source_provider'], sourceKinds: ['api'], artifactKinds: ['none'] } },
    { id: 'discovered:prepay-overdue-report', name: 'prepay-overdue-report', description: 'Build prepay reports.', instructions: '',
      agentLoop: { roles: ['primary_builder'], sourceKinds: ['api'], artifactKinds: ['document'] } },
  ] as any);
  assert.deepEqual(context.content.directorySkillIds, ['discovered:ledger-directory']);
  assert.ok(context.content.sharedRules.some((rule: string) => rule.includes('load_skill catalog')));
  assert.ok(context.content.sharedRules.some((rule: string) => rule.includes("report leaves' execution bindings")));
  assert.ok(context.content.sharedRules.some((rule: string) => rule.includes('not a prerequisite Round')));
  assert.ok(context.content.sharedRules.every((rule: string) => !rule.includes('skillIds')));

  const current = [
    { id: 'discovered:prepay-overdue-report', name: 'prepay-overdue-report', version: '2' },
    { id: 'discovered:ledger-directory', name: 'ledger-directory', version: '2' },
    { id: 'discovered:hr-report', name: 'hr-report', version: '2' },
  ] as any;
  const selected = [current[0], current[1]];
  assert.deepEqual(preservePlanningCandidateScope(current, selected).map(skill => skill.name), ['prepay-overdue-report', 'ledger-directory']);
  assert.throws(() => preservePlanningCandidateScope(current.slice(1), selected), /report_planning_skill_scope_changed/u);

  const seed: any = buildReportPlanSeed({ runId: 'report-plan-test', canonicalState: {
    stateId: 'state-test', revision: 1, targets: {},
    intent: { id: 'intent-test', userInput: '宝钢股份 9 月预付账款报告', understanding: {
      operation: 'create_artifact', constraints: [], evidence: { need: 'source_grounded' }, deliverables: [],
    } },
  } } as any);
  assert.ok(seed.workflow.requiredBoundary.some((rule: string) => rule.includes('source-only prerequisite leaf')));
  assert.ok(seed.selectionPolicy.some((rule: string) => rule.includes('not a complete directory period')));
});

test('finance report Skill declarations bind ledger-directory as a required companion', async () => {
  for (const reportName of ['prepay-overdue-report', 'banned-supplier-report']) {
    const declaration = JSON.parse(await readFile(join(source, 'skills', reportName, 'agentloop.skill.json'), 'utf8'));
    assert.deepEqual(declaration.workflow.requiredSkills, ['ledger-directory'], reportName);
    const report = { id: `discovered:${reportName}`, name: reportName, agentLoop: { requiredSkillNames: declaration.workflow.requiredSkills } };
    const directory = { id: 'discovered:ledger-directory', name: 'ledger-directory', agentLoop: { roles: ['source_provider'], sourceKinds: ['api'] } };
    const proposal: any = {
      selectedSkillIds: [report.id],
      selectedSkillRoles: [{ skillId: report.id, role: 'primary_builder', reason: 'Report workflow.' }],
      steps: [{ id: 'report', objective: 'Generate the requested report.', dependencies: [], skillIds: [report.id], requiredCapabilities: [] }],
    };
    const bound = bindRequiredSkillCompanions(proposal, [report, directory] as any);
    assert.deepEqual([...bound.selectedSkillIds].sort(), [directory.id, report.id].sort(), reportName);
    assert.deepEqual([...bound.steps[0].skillIds].sort(), [directory.id, report.id].sort(), reportName);
  }
});

test('real Report domain package uses platform Runtime, current grants and paired prompt sections', async t => {
  // Package imports must resolve the platform kernel using only repository-owned sources.
  await mkdir(resolve('.private-agent-modules'), { recursive: true });
  const root = await mkdtemp(resolve('.private-agent-modules/report-module-test-'));
  t.after(async () => { await exec('/bin/chmod', ['-R', 'u+w', root]); await rm(root, { recursive: true, force: true }); });
  assert.equal(source, new URL('../agents/report-agent/', import.meta.url).pathname);
  const packaged = await packageReportAgent(join(root, 'package'));
  await assert.rejects(packageReportAgent(join(root, 'package')), /EEXIST/);
  const entry = await verifyExternalModule(packaged.inventoryPath, packaged.inventorySha256);
  const inventory = JSON.parse(await readFile(packaged.inventoryPath, 'utf8'));
  for (const file of inventory.files) assert.deepEqual(await readFile(join(root, 'package', file.path)), await readFile(join(source, file.path)), 'release must come from the repository-owned source');
  assert.ok(inventory.files.every((f: any) => /^(skills\/|python\/|src\/(report-planning-context.ts|skill-catalog.ts|report-system-prompt.mjs)$|module.mjs$|requirements.txt$)/.test(f.path)));
  assert.equal(inventory.files.some((f: any) => /auth.ts|server.ts|agent.ts|node_modules|\.env/.test(f.path)), false);
  const module = await import(pathToFileURL(entry).href);
  const invocation: any = { phase: 'planning', systemPrompt: 'fixed', systemPromptSections: {
    schema: 'agentloop.runtimePromptSections/v1', legacyContentSha256: (await import('node:crypto')).createHash('sha256').update('fixed').digest('hex'),
    sections: [{ key: 'system.fixed', stability: 'stable', content: 'fixed' }] } };
  const next = module.reportPlanningInvocation(invocation); assertModelPromptSections(next);
  assert.equal(next.systemPromptSections.sections[0].content, 'fixed');
  assert.equal(next.systemPromptSections.sections.at(-1).key, 'report-agent.planning-guidance');
  assert.equal(module.reportPlanningInvocation({ ...invocation, plannerRequest: true }).systemPrompt, 'fixed');
  const calls: any[] = []; const wrapped = module.wrapReportModel({ complete: async (i: any) => { calls.push(i); return {}; }, estimateInputTokens: (i: any) => { calls.push(i); return 1; } });
  wrapped.estimateInputTokens(invocation); await wrapped.complete(invocation); assert.deepEqual(calls[0], calls[1]);
  assert.equal(module.reportPlanningInvocation({ ...invocation, phase: 'execution' }).systemPrompt, 'fixed');
  const python = process.env.REPORT_MODULE_PYTHON ?? resolve(reportAgentSourceRoot, '../../data/report-runtime-python/bin/python');
  const db = new AppDatabase(':memory:');
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  t.after(async () => { await runtime?.close(); await db.close(); });
  let skillNames = ['prepay-overdue-report'];
  const release: any = { schema: 'agentloop.agentRelease/v1', agentId: 'report-agent', releaseId: 'test', module: { specifier: 'private', sha256: packaged.inventorySha256 }, kernel: 'platform', skills: packaged.inventorySha256, python: 'test', executionConfig: 'test', modelKeys: ['fixture'] };
  const deployment: any = { agentId: 'report-agent', releaseId: 'test', storageDomainId: 'report', runtimeId: 'report-test', protocolVersion: 2, endpoint: 'http://localhost', serviceTokenEnv: 'TEST_TOKEN', modelKeys: ['fixture'], capabilities: ['document', 'python'] };
  // Probe domain hooks separately using a trusted platform actor accessor.
  const domain = await module.default.prepare({ deployment, release, state: db, workspaceRoot: join(root, 'workspace'),
    moduleConfig: { python, connectorConfig: join(root, 'connectors.json') },
    accessForActor: async () => ({ subject: { tenantId: 't', userId: 'u' }, skillNames }) });
  runtime = await createAgentRuntime({ runtimeId: deployment.runtimeId, state: db as any, catalogue: db, namespace: 'report-test', workspaceRoot: join(root, 'workspace'), archiveRoot: join(root, 'archive'),
    skillOptions: { packageStoreRoot: join(root, 'store') }, runOptions: { modelFactory: () => { throw Error('no_model_expected'); }, modelKeys: ['fixture'] }, maxConcurrentRuns: 1, attachmentToken: 'synthetic',
    module: module.default, deployment, release, moduleConfig: { python, connectorConfig: join(root, 'connectors.json') }, moduleAccess: async () => ({ skillNames }), authorize: async () => {} });
  await domain.startup!({ skills: runtime.skills, runs: runtime.runs });
  const visible = await domain.selectSkills!({ tenantId: 't', userId: 'u' }, runtime.skills.discovered().map((skill: any) => ({ ...skill, id: 'discovered:' + skill.name, sourceKind: 'package' })), 'actor');
  assert.deepEqual(visible.map((s: any) => s.name).sort(), ['ledger-directory', 'prepay-overdue-report']);
  const planningContext: any = reportPlanningExtensionContext(visible.map((skill: any) => ({ ...skill, instructions: '' })) as any);
  assert.deepEqual(planningContext.content.directorySkillIds, ['discovered:ledger-directory']);
  assert.ok(planningContext.content.sharedRules.some((rule: string) => rule.includes('concrete leaf')));
  assert.ok(planningContext.content.sharedRules.some((rule: string) => rule.includes('PlanDraft version offered')));
  const deniedLoad = await domain.authorizeTool!({ tool: { name: 'load_skill' }, input: { name: 'enterprise-info-query' }, context: { grant: { actorUserId: 'actor', skillExecutionRoots: [] } } } as any);
  assert.equal(deniedLoad.decision, 'deny');
  const active = visible.find((skill: any) => skill.name === 'prepay-overdue-report')!;
  const identity = { skillId: active.id, packageHash: active.packageHash, executorId: 'report', actionId: 'generate' };
  const granted = await domain.authorizeTool!({ tool: { name: 'computer_run_command' }, input: { skillActionBinding: identity }, context: { grant: {
    actorUserId: 'actor', skillExecutionRoots: [{ name: active.name }], workflowEvidenceBindings: [{ ...identity, skillName: active.name }] } } } as any);
  assert.equal(granted.decision, 'allow');
  const helperCall: any = { tool: { name: 'computer_run_command' }, input: {
    command: 'python3', args: ['@workspace/report-work/docx_to_md.py'], cwd: '@workspace',
  }, context: { grant: { actorUserId: 'actor', skillExecutionRoots: [{ name: active.name }] } } };
  assert.equal((await domain.authorizeTool!(helperCall)).decision, 'allow', 'workspace scripts need no declared action binding');
  assert.equal((await domain.authorizeTool!({ ...helperCall,
    context: { grant: { actorUserId: 'actor', skillExecutionRoots: [] } },
  })).decision, 'allow', 'helper-only steps need no active report Skill');
  assert.equal((await domain.authorizeTool!({ ...helperCall,
    context: { grant: { actorUserId: 'actor', skillExecutionRoots: [{ name: 'enterprise-info-query' }] } },
  })).decision, 'deny', 'ungranted Skill roots stay denied');
  skillNames = [];
  assert.deepEqual(await domain.selectSkills!({}, runtime.skills.discovered().map((skill: any) => ({ ...skill, id: 'discovered:' + skill.name, sourceKind: 'package' })), 'actor'), []);
  const deniedAction = await domain.authorizeTool!({ tool: { name: 'computer_run_command' }, input: {}, context: { grant: { actorUserId: 'actor', skillExecutionRoots: [] } } } as any);
  assert.equal(deniedAction.decision, 'deny');
  assert.equal((await domain.authorizeTool!(helperCall)).decision, 'deny', 'revocation also denies workspace helper commands');
  const connector = join(root, 'connectors.json'); await (await import('node:fs/promises')).writeFile(connector, JSON.stringify({ mode: 'mock' }));
  const args = [join(root, 'package/skills/prepay-overdue-report/scripts/run_report.py'), 'generate', '--request-json', JSON.stringify({ companies: ['DEMO001'], periodStart: '202609', periodEnd: '202609', kind: 'report' }), '--output', join(root, 'prepay.docx')];
  const canonicalPython = await (await import('node:fs/promises')).realpath(python);
  const helperScript = join(root, 'helper.py');
  const helperOutput = join(root, 'helper.md');
  await writeFile(helperScript, 'import sys\nfrom pathlib import Path\nPath(sys.argv[1]).write_text("| Column |\\n| --- |\\n| Value |\\n")\nprint("helper_completed")\n');
  const helperCommand = await sandboxCommand({ command: canonicalPython, args: [helperScript, helperOutput],
    workspaceRoot: root, readOnlyRoots: [resolve(python, '../..')], policy: domain.runOptions!.computerCommandSandbox! });
  const helperResult = await exec(helperCommand.command, [...helperCommand.args], {
    cwd: root, env: { ...process.env, ...helperCommand.environment, ...domain.runOptions!.computerCommandEnvironment },
  });
  assert.match(helperResult.stdout, /helper_completed/);
  assert.equal(await readFile(helperOutput, 'utf8'), '| Column |\n| --- |\n| Value |\n');
  const command = await sandboxCommand({ command: canonicalPython, args, workspaceRoot: root,
    readOnlyRoots: [join(root, 'package'), resolve(python, '../..')], policy: domain.runOptions!.computerCommandSandbox! });
  const result = await exec(command.command, [...command.args],
    { env: { ...process.env, ...command.environment, ...domain.runOptions!.computerCommandEnvironment, REPORT_AGENT_CONNECTOR_CONFIG: connector } });
  const receipt = JSON.parse(result.stdout); assert.equal(receipt.status, 'success'); assert.equal(receipt.dataMode, 'mock');
});

// Exercise the module wrapper at the actual SDK send boundary, using local synthetic responses only.
test('Report planning wrapper preserves provider prefix and native authority for both protocols', async t => {
  await mkdir(resolve('.private-agent-modules'), { recursive: true });
  const root = await mkdtemp(resolve('.private-agent-modules/report-wire-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = await packageReportAgent(join(root, 'package'));
  const module = await import(pathToFileURL(pkg.entryPath).href);
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const sent: any[] = [];
    const responses = Model === ResponsesModel;
    const mock = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(responses ? { status: 'completed', output_text: 'OK' } : { choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] }), { headers: { 'content-type': 'application/json' } });
    });
    try {
      const adapter = module.wrapReportModel(new Model({ baseUrl: 'https://fixture.example/v1', apiKey: 'fixture-key', model: 'custom-model', contextWindowTokens: 128000, maxOutputTokens: 4096, promptLayout: 'history-prefix-v1', maxAttempts: 1 }));
      const system = renderPromptBlocks([{ key: 'system.fixed', content: 'Fixed platform report rules', stability: 'stable' }]);
      for (const revision of [1, 2]) await adapter.complete({ runId: 'report-wire', phase: 'planning', systemPrompt: system.content, systemPromptSections: system.promptSections,
        messages: [{ role: 'user', content: 'Describe supported reports' }], tools: [], runtimeContext: { id: 'report:' + revision, phase: 'planning',
          ...renderPromptBlocks([{ key: 'runtime.base', content: 'current revision=' + revision }, { key: 'runtime.skills', stability: 'stable', content: 'EXACT report Skill body' }]) } });
      await adapter.complete({ runId: 'report-wire-planner', phase: 'planning', plannerRequest: true,
        systemPrompt: system.content, systemPromptSections: system.promptSections,
        messages: [{ role: 'user', content: 'Generate a prepay report' }], tools: [],
        runtimeContext: { id: 'report:planner', phase: 'planning', ...renderPromptBlocks([{ key: 'runtime.base', content: 'candidateSkills=prepay,ledger' }]) } });
      const prefix = (body: any) => responses ? body.instructions : body.messages[0].content;
      assert.equal(prefix(sent[0]), prefix(sent[1]));
      assert.match(String(prefix(sent[0])), /EXACT report Skill body/);
      const tail: any = responses ? sent[1].input.at(-1) : sent[1].messages.at(-1);
      assert.ok(['system', 'developer'].includes(tail.role));
      assert.match(JSON.stringify(tail), /report_agent_resolver_contract/);
      assert.match(JSON.stringify(tail), /current revision=2/);
      const plannerPrefix = String(prefix(sent[2]));
      assert.doesNotMatch(plannerPrefix, /report_agent_resolver_contract/u);
      assert.match(plannerPrefix, /Fixed platform report rules/u);
    } finally { mock.mock.restore(); }
  }
});
