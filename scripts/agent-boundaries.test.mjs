import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { verifyExternalModule } from '@zhujun/agentloop-agent';

const root = resolve(import.meta.dirname, '..');
const desktop = 'apps/agentloop-desktop';
const multi = 'apps/agentloop-multi-runtime';

test('production imports, types, builders and resource paths respect Agent and host ownership', () => {
  const violations = [];
  const check = (pattern, blocked) => {
    for (const file of globSync(pattern, { cwd: root })) {
      const path = resolve(root, file);
      const source = readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, '');
      // Includes type-only imports, dynamic imports, require, new URL and paths in CLI commands.
      for (const [, literal] of source.matchAll(/["'` ]((?:\.\.?\/|apps\/|agents\/|agentloop-(?:desktop|multi-runtime))[^"'\s`]*)/g)) {
        const ref = literal.startsWith('.') ? relative(root, resolve(dirname(path), literal)).split(sep).join('/') : literal;
        if (blocked.some(prefix => ref === prefix || ref.startsWith(prefix + '/'))) violations.push([file, literal]);
      }
    }
  };
  const code = '**/*.{ts,mts,js,cjs,mjs,py,sh}';
  for (const [host, other] of [[desktop, multi], [multi, desktop]]) {
    check(host + '/{src,scripts,distribution,web}/' + code, [other, other.slice(5)]);
    check(host + '/package.json', [other, other.slice(5)]);
  }
  const modules = globSync('agents/*/module.mjs', { cwd: root }).map(file => dirname(file).split(sep).join('/'));
  for (const domain of modules) {
    check(domain + '/' + code, ['apps', desktop.slice(5), multi.slice(5), ...modules.filter(path => path !== domain)]);
    assert.ok(existsSync(resolve(root, domain, 'package.ts')), domain);
  }
  check('packages/*/src/' + code, ['apps', 'agents', desktop.slice(5), multi.slice(5)]);
  check('scripts/{pack-agent-delivery,stage-agent-modules,verify-agent-delivery,package-data-agent}.*', ['apps']);
  assert.deepEqual(violations, []);
  for (const id of ['design-agent', 'report-agent']) {
    assert.ok(!existsSync(resolve(root, multi, 'agents', id, 'module.mjs')));
  }
});

test('one Skill edit reaches independent modules, Desktop development and package, and Multi Runtime', async t => {
  const temp = mkdtempSync(resolve(tmpdir(), 'agent-boundary-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const skill = 'skills/ui-ux-pro-max/SKILL.md';
  const marker = 'isolated Skill revision';
  const peers = ['@zhujun/agentloop', '@zhujun/agentloop-agent', 'sharp', 'playwright-core'];
  function environment(name, sources, dependencies = []) {
    const dir = resolve(temp, name);
    mkdirSync(dir);
    writeFileSync(resolve(dir, 'package.json'), '{"private":true,"type":"module"}');
    // Expose individual dependencies, never the monorepo node_modules or either app workspace.
    for (const dep of new Set([...peers, ...dependencies])) {
      const link = resolve(dir, 'node_modules', dep);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(resolve(root, 'node_modules', dep), link, 'junction');
    }
    for (const path of sources) cpSync(resolve(root, path), resolve(dir, path), {
      recursive: true,
      filter: file => !/(?:^|[\\/])(?:node_modules|__pycache__|\.env.*|\.DS_Store)$/.test(file),
    });
    if (sources.includes('agents/design-agent')) appendFileSync(resolve(dir, 'agents/design-agent', skill), '\n' + marker);
    return dir;
  }
  const load = path => import(pathToFileURL(path).href);
  const manifest = dir => readFileSync(resolve(dir, 'module-inventory.json'), 'utf8');
  const domains = ['agents/design-agent', 'agents/report-agent'];
  const isolated = environment('domains', domains);
  const inventories = new Map();
  for (const [id, fn] of [['design-agent', 'packageDesignAgent'], ['report-agent', 'packageReportAgent']]) {
    const dir = resolve(isolated, id);
    const builder = await load(resolve(isolated, 'agents', id, 'package.ts'));
    const pkg = await builder[fn](dir);
    const mod = (await load(await verifyExternalModule(pkg.inventoryPath, pkg.inventorySha256))).default;
    assert.equal(mod.manifest.agentId, id);
    assert.ok((await mod.prepare({})).skillSelection.length);
    assert.deepEqual((await mod.prepare({ preparedSkills: [] })).skillSelection, []);
    inventories.set(id, manifest(dir));
  }

  const local = environment('local', [domains[0], desktop + '/src/builtin-agents.ts',
    desktop + '/scripts/builtin-agents.ts', desktop + '/scripts/package-agents.mjs'], ['esbuild']);
  const installed = environment('installed', []);
  const pack = await load(resolve(local, desktop, 'scripts/package-agents.mjs'));
  await pack.packageDesktopAgents(installed);
  cpSync(resolve(local, desktop, 'src/builtin-agents.ts'), resolve(installed, 'dist/builtin-agents.ts'));
  assert.equal(manifest(resolve(installed, 'agents/design-agent')), inventories.get('design-agent'));
  for (const [mode, path] of [['development', resolve(local, desktop, 'src/builtin-agents.ts')],
    ['packaged', resolve(installed, 'dist/builtin-agents.ts')]]) {
    const { agents, mcpPresets } = await (await load(path)).desktopAgentOptions(mode);
    const selected = agents({ isDefault: true });
    assert.deepEqual(selected.map(d => d.module.manifest.agentId), ['design-agent']);
    assert.deepEqual(agents({ isDefault: false }), []);
    assert.equal(typeof selected[0].prepareMcp, 'function');
    assert.equal(mcpPresets[0].server.key, 'seektoken-image');
    assert.ok(readFileSync(resolve(selected[0].moduleRoot, skill), 'utf8').endsWith(marker));
    assert.ok((await selected[0].module.prepare({})).skillSelection.length);
  }

  const deps = JSON.parse(readFileSync(resolve(root, multi, 'package.json'))).dependencies;
  const cloud = environment('cloud', [...domains, multi + '/scripts/local-agents.mjs', multi + '/src'], Object.keys(deps));
  const { prepareLocalAgents } = await load(resolve(cloud, multi, 'scripts/local-agents.mjs'));
  const ids = [...inventories.keys()];
  const config = resolve(cloud, 'input.json');
  const env = { agents: ids.map(agentId => ({ agentId, storageDomainId: agentId, capabilities: [] })),
    runtimes: [{ runtimeId: 'isolated', endpoint: 'http://127.0.0.1:8877', serviceTokenEnv: 'FIXTURE_TOKEN',
      maxConcurrentRuns: 1, agents: ids }] };
  writeFileSync(config, JSON.stringify(env));
  const prepared = await prepareLocalAgents(cloud, cloud, config, '127.0.0.1');
  const { agents } = JSON.parse(readFileSync(prepared.path));
  assert.deepEqual(agents.map(a => a.agentId), ids);
  for (const agent of agents) {
    assert.equal(manifest(dirname(agent.inventoryPath)), inventories.get(agent.agentId));
    const entry = await verifyExternalModule(agent.inventoryPath, agent.inventorySha256);
    assert.ok((await (await load(entry)).default.prepare({})).skillSelection.length);
  }
  const { workspaceAgents } = await load(resolve(cloud, multi, 'src/runtime-host/workspace-agents.ts'));
  assert.equal(typeof (await workspaceAgents.get('design-agent').services()).loadServices, 'function');
  writeFileSync(config, JSON.stringify({ agents: [{ agentId: '../arbitrary.ts' }], runtimes: [] }));
  await assert.rejects(prepareLocalAgents(cloud, cloud, config, '127.0.0.1'), /invalid_workspace_agent/);
});
