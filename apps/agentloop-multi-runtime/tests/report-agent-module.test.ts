import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prepareRuntimeExecutor, AppDatabase, RunService, SkillService, inspectSkillPackage, copySkillPackage } from '@zhujun/agentloop';
import { RESOLVER_ONLY_TEST_POLICY } from "../../../packages/agentloop/tests/fixtures/resolver-only-policy.ts";
import { packageReportAgent, reportAgentSourceRoot } from '../scripts/package-report-agent.ts';
import { verifyExternalModule } from '../src/platform/module-package.ts';
import { sandboxCommand } from '../../../packages/agentloop/dist/computer/command-sandbox.js';
import { OpenAICompatibleModel, ResponsesModel } from '../../../packages/agentloop/dist/runtime/models.js';
import { createAgentRuntime } from '../src/platform/runtime-factory.ts';
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import { resolverKnowledge } from "@zhujun/agentloop-agent";
import { bundledSkillDirectories } from '@zhujun/agentloop-skills';
import { preservePlanningCandidateScope, reportPlanningExtensionContext, REPORT_RESOLVER_PLANNING_GUIDANCE } from '../agents/report-agent/src/report-planning-context.ts';
const exec = promisify(execFile);
const source = reportAgentSourceRoot;
const knowledge = { name: 'report-agent', forSkills: reportPlanningExtensionContext, resolverGuidance: REPORT_RESOLVER_PLANNING_GUIDANCE };


test('Report planning selects Skills without copying their internal acquisition workflow', () => {
  const context: any = reportPlanningExtensionContext([
    { id: 'discovered:prepay-overdue-report', name: 'prepay-overdue-report', description: 'Build prepay reports.', instructions: '<!-- report-agent:planning-contract:start -->INTERNAL-WORKFLOW-ONLY<!-- report-agent:planning-contract:end -->',
      agentLoop: { roles: ['primary_builder'], sourceKinds: ['api'], artifactKinds: ['document'] } },
  ] as any);
  assert.equal(context.content.directorySkillIds, undefined);
  assert.equal(context.content.workflows, undefined);
  assert.ok(!JSON.stringify(context).includes('INTERNAL-WORKFLOW-ONLY'));
  assert.ok(context.content.sharedRules.some((rule: string) => rule.includes('workflow at execution time')));
  assert.ok(context.content.sharedRules.every((rule: string) => !rule.includes('skillIds')));

  const current = [
    { id: 'discovered:prepay-overdue-report', name: 'prepay-overdue-report', version: '2' },
    { id: 'discovered:hr-report', name: 'hr-report', version: '2' },
  ] as any;
  const selected = [current[0]];
  assert.deepEqual(preservePlanningCandidateScope(current, selected).map(skill => skill.name), ['prepay-overdue-report']);
  assert.throws(() => preservePlanningCandidateScope(current.slice(1), selected), /report_planning_skill_scope_changed/u);

  assert.doesNotMatch(REPORT_RESOLVER_PLANNING_GUIDANCE, /ArtifactCount|recommendedFormat|docx|html|single_leaf/i);
  assert.doesNotMatch(JSON.stringify(context), /planSeed|Build prepay reports|single_leaf|PlanDraft/);
});

test('finance report Skill declarations use MCP for unresolved company identity', async () => {
  for (const reportName of ['prepay-overdue-report', 'banned-supplier-report']) {
    const declaration = JSON.parse(await readFile(join(source, 'skills', reportName, 'agentloop.skill.json'), 'utf8'));
    assert.deepEqual(declaration.workflow.requiredSkills, [], reportName);
    const skill = await readFile(join(source, 'skills', reportName, 'SKILL.md'), 'utf8');
    assert.match(skill, /Runtime MCP 公司\/账套目录/u, reportName);
    assert.match(skill, /MCP.{0,20}(?:未配置|不可用|调用失败)/u, reportName);
  }
});

test('Report Skills declare no platform Connectors or upstream credential configuration', async () => {
  for (const name of ['prepay-overdue-report', 'banned-supplier-report', 'enterprise-info-query', 'hr-report']) {
    const root = join(source, 'skills', name);
    assert.doesNotMatch(await readFile(join(root, 'skill.yaml'), 'utf8'), /^connectors:|connector_id:|HR_REPORT_ENV_FILE|EPLAT_CLIENT_SECRET/mu);
    assert.doesNotMatch(await readFile(join(root, 'SKILL.md'), 'utf8'), /connector\.invoke|REPORT_AGENT_ENTERPRISE_CLIENT_SECRET|声明的固定 Connector/u);
  }
});

test('report-agent package no longer includes the legacy ledger-directory Skill or executor', async t => {
  await mkdir(resolve('.private-agent-modules'), { recursive:true });
  const root = await mkdtemp(resolve('.private-agent-modules/report-mcp-directory-test-'));
  t.after(async () => { await exec('/bin/chmod', ['-R', 'u+w', root]); await rm(root, { recursive: true, force: true }); });
  const packaged = await packageReportAgent(join(root, 'package'));
  const inventory = JSON.parse(await readFile(packaged.inventoryPath, 'utf8'));
  const files = inventory.files.map((file: any) => file.path as string);
  assert.equal(packaged.skills.includes('ledger-directory'), false);
  assert.equal(files.some((file: string) => file.startsWith('skills/ledger-directory/')), false);
  assert.equal(files.includes('python/report_agent_runtime/directory.py'), false);
  assert.equal(files.includes('python/report_agent_runtime/connectors.py'), false);
  assert.equal(files.includes('python/report_agent_runtime/mcp_client.py'), true);
  assert.equal(files.includes('python/report_agent_runtime/source_inputs.py'), true);
  assert.equal(files.includes('skills/hr-report/references/org-hierarchy.json'), false);
  for (const file of files) {
    const contents = await readFile(join(root, 'package', file), 'utf8').catch(() => '');
    assert.doesNotMatch(contents, /ledger-directory|directory\/catalog|company-catalog/u, file);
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
  assert.ok(inventory.files.every((f: any) => /^(skills\/|python\/|src\/(report-planning-context.ts|skill-catalog.ts|report-system-prompt.mjs|report-continuation.mjs)$|module.mjs$|requirements.txt$)/.test(f.path)));
  assert.equal(inventory.files.some((f: any) => /auth.ts|server.ts|agent.ts|node_modules|\.env/.test(f.path)), false);
  const module = await import(pathToFileURL(entry).href);
  assert.deepEqual(resolverKnowledge(knowledge), { source: knowledge.name, content: knowledge.resolverGuidance });
  assert.equal(resolverKnowledge({ ...knowledge, resolverGuidance: undefined }), undefined);
  const python = process.env.REPORT_MODULE_PYTHON ?? resolve(reportAgentSourceRoot, '../../data/report-runtime-python/bin/python');
  const db = new AppDatabase(':memory:');
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  t.after(async () => { await runtime?.close(); await db.close(); });
  let skillNames = ['prepay-overdue-report'];
  const release: any = { schema: 'agentloop.agentRelease/v1', agentId: 'report-agent', releaseId: 'test', module: { specifier: 'private', sha256: packaged.inventorySha256 }, kernel: 'platform', skills: packaged.inventorySha256, python: 'test', executionConfig: 'test', modelKeys: ['fixture'] };
  const deployment: any = { agentId: 'report-agent', releaseId: 'test', storageDomainId: 'report', runtimeId: 'report-test', protocolVersion: 2, endpoint: 'http://localhost', serviceTokenEnv: 'TEST_TOKEN', modelKeys: ['fixture'], capabilities: ['document', 'python'] };
  // The module receives deployment/configuration only; authorization stays in the Host.
  const domain = await module.default.prepare({ deployment, release, workspaceRoot: join(root, 'workspace'),
    moduleConfig: { python, kernelSkillNames: ['docx'] } });
  const managedCopy = await copySkillPackage(await inspectSkillPackage(join(root, 'package/skills/company-accounts-export')), join(root, 'managed-company-accounts'));
  const managed = await module.default.prepare({ deployment, release: { ...release, schema: 'agentloop.agentRelease/v2', skillBindings: [{versionId: managedCopy.packageHash}] }, workspaceRoot: join(root, 'workspace'), moduleConfig: {python},
    preparedSkills: [{ versionId: managedCopy.packageHash, skillId: 'synthetic-company-accounts', name: managedCopy.name, packageHash: managedCopy.packageHash, packageRoot: managedCopy.root, declaration: managedCopy.declaration, origin: 'agent' }] });
  assert.equal(managed.skillOptions, undefined, 'managed modules never rediscover authoring directories');
  assert.deepEqual(managed.skillSelection, [{name: 'company-accounts-export', origin: 'agent', invocationMode: 'named-actions'}]);
  const inputSha256 = 'a'.repeat(64);
  const preparedInput = managed.runOptions.skillActionContinuation.requiredInput({skillName:'company-accounts-export',actionId:'prepare-inputs',parameters:{request:{period:'2026-12',region:'synthetic'}},stdout:JSON.stringify({schema:'report-agent.sourceInputs/v1',status:'calls_required',remainingCallCount:0,sourceErrors:[],inputSha256,calls:[{tool:'baowu_list_company_accounts',arguments:{period:'2026-12',region:'synthetic'}}]})});
  assert.deepEqual(preparedInput,{parameter:'input-file',packageRoot:managedCopy.root,inputSha256});
  runtime = await createAgentRuntime({ runtimeId: deployment.runtimeId, state: db as any, catalogue: db, namespace: 'report-test', workspaceRoot: join(root, 'workspace'), archiveRoot: join(root, 'archive'),
    skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, 'store') }, runOptions: { modelFactory: () => { throw Error('no_model_expected'); }, modelKeys: ['fixture'] }, maxConcurrentRuns: 1, attachmentToken: 'synthetic',
    platformTools: ["company_accounts.get","report_data.call"].map((id,i)=>({
      name:"fixture_"+i, description:id, capabilities:[{ id, category:"fixture", label:id, description:id }],
      inputSchema:{type:"object"},executionMode:"parallel",replaySafe:true,parse:value=>value,execute:async()=>{throw Error("unexpected_call")}
    })),
    moduleRoot: join(root,"package"), module: module.default, deployment, release, moduleConfig: { python, kernelSkillNames: ['docx'] }, moduleAccess: async () => ({ skillNames }), authorize: async () => {} });
  assert.equal(domain.runOptions.plannerFactory, undefined);
  assert.equal(domain.runOptions.modelFactory, undefined);
  assert.equal(domain.wrapModel, undefined);
  assert.equal(domain.authorizeTool, undefined);
  assert.equal(domain.startup, undefined);
  assert.equal(domain.planningKnowledge.name, 'report-agent');
  const actor = await runtime.ledger.actorFor({ schema: 'agentloop.runtimeDispatch/v2', subject: { tenantId: 't', userId: 'u' }, binding: deployment } as any);
  const visible = await runtime.skills.resolveForConversation(actor);
  assert.deepEqual(visible.map(skill => skill.name), ['prepay-overdue-report']);
  skillNames = ['prepay-overdue-report', 'docx'];
  assert.deepEqual((await runtime.skills.resolveForConversation(actor)).map(skill => skill.name).sort(), ['docx', 'prepay-overdue-report']);
  const planningContext: any = domain.planningKnowledge.forSkills(visible);
  assert.deepEqual(planningContext.content.sourceProviderSkillIds, []);
  skillNames = [];
  assert.deepEqual(await runtime.skills.resolveForConversation(actor), []);
  const mockConfig = join(root, 'mock.json'); await (await import('node:fs/promises')).writeFile(mockConfig, JSON.stringify({ mode: 'mock' }));
  const args = [join(root, 'package/skills/prepay-overdue-report/scripts/run_report.py'), 'generate', '--request-json', JSON.stringify({ companies: ['DEMO001'], periodStart: '202609', periodEnd: '202609', kind: 'report' }), '--output', join(root, 'prepay.docx')];
  const probe = await prepareRuntimeExecutor({id:"fixture",python,sandbox:{mode:"required"}});
  const canonicalPython = probe.executableAliases.python3!;
  const helperScript = join(root, 'helper.py');
  const helperOutput = join(root, 'helper.md');
  await writeFile(helperScript, 'import sys\nfrom pathlib import Path\nPath(sys.argv[1]).write_text("| Column |\\n| --- |\\n| Value |\\n")\nprint("helper_completed")\n');
  const helperCommand = await sandboxCommand({ command: canonicalPython, args: [helperScript, helperOutput],
    workspaceRoot: root, readOnlyRoots: [resolve(python, '../..')], policy: {mode:"required",readOnlyRoots: [...probe.readOnlyRoots,join(root,"package","python")]} });
  const helperResult = await exec(helperCommand.command, [...helperCommand.args], {
    cwd: root, env: { ...process.env, ...helperCommand.environment, PYTHONPATH: join(root,"package","python") },
  });
  assert.match(helperResult.stdout, /helper_completed/);
  assert.equal(await readFile(helperOutput, 'utf8'), '| Column |\n| --- |\n| Value |\n');
  const command = await sandboxCommand({ command: canonicalPython, args, workspaceRoot: root,
    readOnlyRoots: [join(root, 'package'), resolve(python, '../..')], policy: {mode:"required",readOnlyRoots: [...probe.readOnlyRoots,join(root,"package","python")]} });
  const result = await exec(command.command, [...command.args],
    { env: { ...process.env, ...command.environment, PYTHONPATH: join(root,"package","python"), REPORT_AGENT_MOCK_CONFIG: mockConfig } });
  const receipt = JSON.parse(result.stdout); assert.equal(receipt.status, 'success'); assert.equal(receipt.dataMode, 'mock');
});

// Exercise the actual Resolver request through the host-selected adapter.
test('Host knowledge stays in Resolver facts on both protocols', async t => {
  for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
    const sent: any[] = [];
    const responses = Model === ResponsesModel;
    const mock = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      const name = 'clarify_goal', args = JSON.stringify({ subject: 'scope', question: 'Which scope?', rationale: 'Scope is ambiguous.' });
      return Response.json(responses ? { id: 'r', status: 'completed', output: [{ type: 'function_call', call_id: 'q', name, arguments: args }] }
        : { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [
          { id: 'q', type: 'function', function: { name, arguments: args } }] } }] });
    });
    const db = new AppDatabase(':memory:');
    const adapter = new Model({ baseUrl: 'https://fixture.example/v1', apiKey: 'fixture-key', model: 'custom-model',
      contextWindowTokens: 128000, maxOutputTokens: 4096, promptLayout: 'history-prefix-v1', maxAttempts: 1 });
    const service = new RunService({ database: db, skills: new SkillService(db), promptLayout: 'history-prefix-v1',
      decisions: { workPolicy: RESOLVER_ONLY_TEST_POLICY, planner: createDefaultPlanner(), resolver: createDefaultResolver(), resolverKnowledge: resolverKnowledge(knowledge) },
      modelFactory: () => adapter });
    try {
      for (const revision of [1, 2]) {
        const run = await service.executeConversation('owner', 'Describe scope ' + revision);
        assert.equal((await service.currentHumanLoop('owner', run.id))?.status, 'open');
      }
      const prefix = (body: any) => responses ? body.instructions : body.messages[0].content;
      assert.equal(sent.length, 2);
      assert.equal(prefix(sent[0]), prefix(sent[1]));
      assert.ok(prefix(sent[0]).length > 8000);
      assert.equal(prefix(sent[0]).includes(REPORT_RESOLVER_PLANNING_GUIDANCE), false);
      const tail = (sent[1].input ?? sent[1].messages).at(-1);
      assert.ok(['system', 'developer'].includes(tail.role));
      assert.ok(JSON.stringify(tail).includes(REPORT_RESOLVER_PLANNING_GUIDANCE));
      assert.doesNotMatch(JSON.stringify(tail), /expectedArtifactCount=3|recommendedFormat=docx|planSeed/);
      await adapter.complete({ runId: 'planner', phase: 'planning', plannerRequest: true, systemPrompt: 'Fixed',
        messages: [{ role: 'user', content: 'Choose methods' }], tools: [] });
      assert.equal(JSON.stringify(sent[2]).includes(REPORT_RESOLVER_PLANNING_GUIDANCE), false);
    } finally { mock.mock.restore(); await service.closeRunEvents(); await db.close(); }
  }
});
