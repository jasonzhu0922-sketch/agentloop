import { RouterModelCatalog } from "../src/runtime-host/service/router-model-catalog.ts";
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { AppDatabase, ComputerExecutor, prepareRuntimeExecutor, runtimeExecutorOptions, runtimePersistence } from '@zhujun/agentloop';
import { bundledSkillDirectories } from '@zhujun/agentloop-skills';
import { packageDesignAgent } from '../scripts/package-design-agent.ts';
import { verifyExternalModule } from '../src/platform/module-package.ts';
import { createAgentRuntime } from '../src/platform/runtime-factory.ts';
import type { AgentModule } from '../src/platform/agent-module.ts';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(resolve('.design-test-'));
  t.after(async () => {
    execFileSync('/bin/chmod', ['-R', 'u+w', root]);
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, 'package');
  const pkg = await packageDesignAgent(dir);
  const path = await verifyExternalModule(pkg.inventoryPath, pkg.inventorySha256);
  const module: AgentModule = (await import(pathToFileURL(path).href)).default;
  const agentId = module.manifest.agentId;
  const release = { schema: 'agentloop.agentRelease/v1' as const, agentId, releaseId: 'test', module: { specifier: 'private', sha256: pkg.inventorySha256 },
    kernel: 'local', skills: pkg.inventorySha256, python: 'none', executionConfig: 'test', modelKeys: ['test'] };
  const deployment = { agentId, releaseId: 'test', storageDomainId: 'studio', runtimeId: 'studio-01', protocolVersion: 2 as const,
    endpoint: 'http://localhost', serviceTokenEnv: 'TEST_TOKEN', modelKeys: ['test'], capabilities: module.manifest.capabilities };
  const context = { release, deployment, workspaceRoot: root };
  return { module, root, dir, pkg, context };
}

test('isolated packaged Host loads only its selected skills and applies current access', async t => {
  const { module, root, dir, pkg, context } = await fixture(t);
  await assert.rejects(packageDesignAgent(dir), /EEXIST/);
  assert.equal((await module.prepare(context)).tools, undefined);
  let enabled = true;
  const prepared = await module.prepare({ ...context, imageGeneration: { enabled: () => enabled, request: async () => { throw Error('unexpected'); } } });
  const image = prepared.tools!.find(tool => tool.name === 'design_generate_image')!;
  assert.equal(image.isAvailableInGrant!({} as any), true);
  enabled = false;
  assert.equal(image.isAvailableInGrant!({} as any), false);
  for (const name of ['canvas-design', 'ui-ux-pro-max', 'vector-illustration']) {
    const { workflow } = JSON.parse(await readFile(join(dir, 'skills', name, 'agentloop.skill.json'), 'utf8'));
    assert.ok(!workflow.optionalToolCapabilities?.includes('design.generate_image'));
  }
  const managed = await module.prepare({ ...context, preparedSkills: [] });
  assert.equal(managed.skillOptions, undefined);
  assert.deepEqual(managed.skillSelection, []);
  let skillNames = ['*'];
  const db = new AppDatabase(':memory:');
  const host = await createAgentRuntime({ ...context, module, runtimeId: context.deployment.runtimeId, state: runtimePersistence(db), catalogue: db,
    namespace: 'design', workspaceRoot: join(root, 'work'), archiveRoot: join(root, 'archive'),
    skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, 'store') },
    runOptions: { modelFactory: () => { throw Error('unexpected_model'); }, modelKeys: ['test'] },
    executorRequirements: { nodeModules: ['sharp'] }, maxConcurrentRuns: 1, attachmentToken: 'test',
    moduleAccess: async () => ({ skillNames }), authorize: async () => {} });
  t.after(async () => { await host.close(); await db.close(); });
  const actor = await host.ledger.actorFor({ schema: 'agentloop.runtimeDispatch/v2', subject: { tenantId: 't', userId: 'designer' }, binding: context.deployment } as any);
  const visible = async () => (await host.skills.resolveForConversation(actor)).map(s => s.name).sort();
  assert.deepEqual(await visible(), ['canvas-design', 'design-export', 'frontend-design', 'ui-ux-pro-max', 'vector-illustration']);
  assert.ok((await host.skills.discoveredActions()).some(a => a.skillName === 'design-export' && a.actionId === 'png'));
  skillNames = ['vector-illustration'];
  assert.deepEqual(await visible(), skillNames);
  skillNames = [];
  assert.deepEqual(await visible(), []);
  await writeFile(join(dir, 'image-tool.mjs'), '// changed');
  await assert.rejects(verifyExternalModule(pkg.inventoryPath, pkg.inventorySha256), /integrity_mismatch/);
});

test('standard sandbox renders an editable graphic and refuses overwrite and traversal', async t => {
  const { root, dir } = await fixture(t);
  const script = join(dir, 'skills/design-export/scripts/export.cjs');
  const config = await prepareRuntimeExecutor({ id: 'design-check', commands: ['node'], nodeModules: ['sharp'], sandbox: { mode: 'required' } });
  const executor = new ComputerExecutor(root, runtimeExecutorOptions(config));
  await writeFile(join(root, 'art.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="260"><circle cx="90" cy="130" r="54" fill="#ff5533"/></svg>');
  const exportTo = (out: string) => executor.runCommand({ command: 'node', args: [script, 'art.svg', out], cwd: '.', timeoutMs: 15000 });
  const result = await exportTo('art.png');
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).transparent, true);
  const image = await sharp(join(root, 'art.png')).metadata();
  assert.deepEqual([image.width, image.height], [180, 260]);
  assert.notEqual((await exportTo('art.png')).exitCode, 0);
  await assert.rejects(exportTo('../outside.png'), { code: 'FORBIDDEN' });
});

test('packaged export uses the Run workspace from a read-only Skill cwd, including Runtime-expanded file paths', async t => {
  const { root, dir } = await fixture(t);
  const workspace = join(root, 'conversation');
  const skill = join(dir, 'skills/design-export');
  await mkdir(join(workspace, '图稿'), { recursive: true });
  const config = await prepareRuntimeExecutor({ id: 'design-export-check', commands: ['node'], nodeModules: ['sharp'], sandbox: { mode: 'required' } });
  const cwd = '@skills/design-export';
  const executor = new ComputerExecutor(workspace, { ...runtimeExecutorOptions(config), commandRoots: [{ id: cwd, path: skill }] });
  const render = (source: string, output: string) => executor.runCommand({ command: 'node', args: ['scripts/export.cjs', source, output], cwd, timeoutMs: 15000 });
  const source = '图稿/插画 1.svg';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="80"><path d="M1 1L50 60" stroke="red" fill="none"/></svg>';
  await writeFile(join(workspace, source), svg.replace('fill=', 'stroke='));
  const invalid = await render('@workspace/' + source, '@workspace/图稿/成品.png');
  assert.notEqual(invalid.exitCode, 0);
  assert.match(invalid.stderr, /stroke|XML parse/i);
  await writeFile(join(workspace, source), svg);
  for (const [prefix, target] of [['@workspace/', '图稿/成品.png'], ['', '预览.png']]) {
    const result = await render(prefix + source, prefix + target);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).path, target);
    assert.equal((await sharp(join(workspace, target)).metadata()).height, 80);
    await assert.rejects(readFile(join(skill, target)), { code: 'ENOENT' });
  }
  await symlink(join(workspace, '图稿'), join(workspace, 'alias'));
  assert.notEqual((await render('alias/插画 1.svg', 'forbidden.png')).exitCode, 0);
  assert.notEqual((await render(source, join(skill, 'outside.png'))).exitCode, 0);
});

test('image generation accepts only final pixels, respects the grant and never returns provider bytes or secrets', async t => {
  const { module, root, context } = await fixture(t);
  const catalog = new RouterModelCatalog({ routerUrl: "https://router.invalid", runtimeId: "test", token: "token",
    state: {} as any, fetchImpl: async () => Response.json({ baseUrl: 'https://fixture.invalid/v1', model: 'test', apiKey: 'test-key' }) });
  const imageGeneration = catalog.imageGeneration(async () => ({} as any));
  const tool = (await module.prepare({ ...context, imageGeneration })).tools![0]!;
  const grant = { workspaceRoot: root, allowedToolNames: new Set<string>() } as any;
  const input = tool.parse({ prompt: 'ocean' });
  assert.throws(() => tool.parse({ prompt: 'x', path: '../something' }));
  await assert.rejects(tool.execute({ grant }, input), /grant_required/);
  grant.allowedToolNames.add(tool.name);
  const png = await sharp({ create: { width: 45, height: 12, channels: 3, background: 'blue' } }).png().toBuffer();
  const events: unknown[] = [{ type: 'response.image_generation_call.completed' }];
  const mock = t.mock.method(globalThis, 'fetch', async (_url: URL, opts: RequestInit) => {
    assert.equal(JSON.parse(opts.body as string).stream, true);
    const text = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('');
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < text.length; i += 9) controller.enqueue(Buffer.from(text.slice(i, i + 9)));
      controller.close();
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await assert.rejects(tool.execute({ grant }, input), /no_image/);
  events.push({ type: 'response.output_item.done', item: { type: 'image_generation_call', status: 'completed', result: png.toString('base64') } });
  const receipt = await tool.execute({ grant }, input) as any;
  assert.equal(mock.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(receipt), /test-key|iVBOR/);
  assert.equal((await sharp(await readFile(join(root, receipt.artifact.path))).metadata()).width, 45);
});

test('formal PNG delivery through packaged design-export action, registration and Host artifacts', async t => {
  const { conversationDecisionArguments } = await import('../../../packages/agentloop/tests/fixtures/conversation-decision.ts');
  const { module, root, context } = await fixture(t);
  const db = new AppDatabase(':memory:');
  const goal = '用纯矢量路径绘制图标，导出一张 PNG。';
  const path = '图标.png', source = '图稿.svg';
  let turn = 0;
  const call = (name: string, args: unknown) => ({ content: '', finishReason: 'tool_calls' as const,
    toolCalls: [{ id: 'call-' + ++turn, name, arguments: args }] });
  const selection = { skillIds: ['discovered:vector-illustration', 'discovered:design-export'],
    capabilityIds: ['skill_operation:discovered%3Adesign-export:artboard:png'] };
  const knowledge = (await module.prepare(context)).planningKnowledge!;
  const policy = (knowledge.forSkills([]).content as { creativeMethods: string }).creativeMethods;
  assert.ok(knowledge.resolverGuidance?.includes(policy));
  assert.match(policy, /design\.generate_image/);
  let openingPolicySeen = false, generationOffered = false;
  const model: import('@zhujun/agentloop').ModelAdapter = {
    limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
    async complete(request) {
      const available = (name: string) => request.tools.some(tool => tool.name === name);
      if (available('submit_first_decision')) {
        const input = JSON.stringify(request);
        openingPolicySeen = policy.split('\n').every(line => input.includes(line));
      } else if (available('design_generate_image')) generationOffered = true;
      if (available('submit_first_decision')) return call('submit_first_decision', conversationDecisionArguments(request, {
        ...selection,
        mode: 'execute', taskIntent: { fileRequests: [{ targetId: 'art', purpose: goal, requestQuote: goal, kind: 'image', format: 'png' }] },
        evidenceStrategy: 'none', userConstraints: [], memoryIntents: [], requiredCapabilityReferences: [],
      }));
      const used = (name: string) => request.messages.some(m => m.role === 'tool' && m.name === name);
      if (!used('computer_write_file')) return call('computer_write_file', { path: source,
        content: '<svg xmlns="http://www.w3.org/2000/svg" width="150" height="90"><path d="M10 70L75 20L140 70Z" fill="#c44030"/></svg>' });
      const render = request.tools.find(tool => tool.name.startsWith('skill_') && JSON.stringify(tool.inputSchema).includes('"source"'));
      if (render && !used(render.name) && !used('computer_run_command') && !used('register_artifacts'))
        return call(render.name, { source: '@workspace/' + source, output: '@workspace/' + path });
      if (!used('register_artifacts')) return call('register_artifacts', { files: [{ path }] });
      if (available('submit_step_candidate')) return call('submit_step_candidate', { output: '已交付图标。' });
      return { content: '已交付图标。', finishReason: 'stop', toolCalls: [] };
    },
  };
  const runtime = await createAgentRuntime({ ...context, module, runtimeId: context.deployment.runtimeId, state: runtimePersistence(db), catalogue: db,
    imageGeneration: { enabled: () => true, request: async () => { throw Error('unselected_generation'); } },
    namespace: 'design-delivery', workspaceRoot: join(root, 'work'), archiveRoot: join(root, 'archive'),
    skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, 'store') },
    runOptions: { modelFactory: () => model, modelKeys: ['test'], stepCandidateControl: true, assessmentMode: 'auto_approve', maxSteps: 8 },
    executorRequirements: { nodeModules: ['sharp'] }, maxConcurrentRuns: 1, attachmentToken: 'test',
    moduleAccess: async () => ({ skillNames: ['*'] }), authorize: async () => {},
    resourceImporter: () => ({ importForRun: async () => [] }) });
  t.after(async () => { await runtime.close(); await db.close(); });
  const { agentId, runtimeId, storageDomainId, releaseId, protocolVersion } = context.deployment;
  const envelope = { schema: 'agentloop.runtimeDispatch/v2' as const, binding: { agentId, runtimeId, storageDomainId, releaseId, protocolVersion }, subject: { tenantId: 't', userId: 'designer' },
    assignmentId: 'art', dispatchKey: 'art', conversationId: 'art', input: goal, requestedModelKey: 'test', allowDangerousTools: true, resourceRefs: [] };
  const { remoteRunId } = await runtime.host.dispatch(envelope);
  await runtime.runs.whenRunIdle(remoteRunId);
  const events = await runtime.runs.events(await runtime.ledger.actorFor(envelope), remoteRunId);
  assert.equal((await runtime.host.getRun(remoteRunId)).status, 'completed', JSON.stringify(events.filter(e =>
    /failed|rejected|tool.completed/.test(e.type)).map(e => [e.type, e.data.toolName, e.data.code, String(e.data.message ?? e.data.result ?? e.data.reason).slice(0, 185)])));
  assert.ok(events.some(e => e.type === 'tool.completed' && e.data.toolName === 'register_artifacts' && !e.data.isError));
  assert.ok(openingPolicySeen);
  assert.equal(generationOffered, false);
  const plan = events.find(e => e.type === 'plan.admitted')!.data;
  assert.doesNotMatch(JSON.stringify(plan), /design_generate_image/);
  const files = await runtime.host.artifacts(remoteRunId);
  assert.ok(files.some(file => file.path === path && file.bytes > 0));
});
