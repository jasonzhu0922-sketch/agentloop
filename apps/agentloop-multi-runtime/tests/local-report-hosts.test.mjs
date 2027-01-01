import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareLocalReportHosts } from '../scripts/local-report-hosts.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'report-host-launch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tempRoot = join(root, 'launch');
  await mkdir(tempRoot);
  const release = id => ({ agentId: 'report-agent', releaseId: id, module: { sha256: id }, skills: id });
  const host = (id, refresh) => ({ release: release(id), deployment: { agentId: 'report-agent', runtimeId: id, releaseId: id }, modulePath: `/releases/${id}/module-inventory.json`, ...(refresh === undefined ? {} : { localSourceRefresh: refresh }) });
  const hosts = [host('preserved', false), host('source'), host('pinned', false), { deployment: { agentId: 'other-agent' } }];
  for (const [i, value] of hosts.entries()) await writeFile(join(root, `host-${i}.json`), JSON.stringify({instances:[value]}));
  const platform = { releases: hosts.slice(0, 3).map(h => h.release), deployments: hosts.slice(0, 3).map(h => h.deployment) };
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  return { root, tempRoot, hosts, platform, options: { appRoot: root, tempRoot, hostPaths: hosts.map((_, i) => `host-${i}.json`), platformConfigPath: 'platform.json' } };
}

test('source refresh creates a new immutable deployment and preserves historical identities', async t => {
  const { root, options, hosts } = await fixture(t);
  let calls = 0;
  const result = await prepareLocalReportHosts({ ...options, packageReportAgent: async () => { calls++; return { inventorySha256: 'new-source', packagedAt: 1796904000000 }; } });
  assert.equal(calls, 1);
  assert.deepEqual(result.hostPaths.filter((_, i) => i !== 1), ['host-0.json', 'host-2.json', 'host-3.json']);
  const refreshed = JSON.parse(await readFile(result.hostPaths[1], 'utf8')).instances[0];
  assert.equal(refreshed.release.module.sha256, 'new-source');
  assert.notEqual(refreshed.deployment.runtimeId, 'source');
  assert.notEqual(refreshed.release.releaseId, 'source');
  assert.equal(refreshed.deployment.releaseId, refreshed.release.releaseId);
  assert.match(refreshed.deployment.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  const platform = JSON.parse(await readFile(result.platformConfigPath, 'utf8'));
  assert.equal(platform.releases.some(value => value.releaseId === hosts[1].release.releaseId), false, 'source template must not re-register a stale historical identity');
  const added = platform.releases.find(value => value.releaseId === refreshed.release.releaseId);
  assert.equal(added.module.sha256, 'new-source');
  assert.equal(added.packagedAt, 1796904000000);
  assert.equal(refreshed.release.packagedAt, added.packagedAt);
  assert.deepEqual(platform.currentReleases, [{ agentId: 'report-agent', releaseId: added.releaseId }]);
  assert.equal(platform.deployments.some(value => value.runtimeId === 'source'), false);
  for (const i of [0, 2]) {
    assert.deepEqual(platform.releases.find(value => value.releaseId === hosts[i].release.releaseId), hosts[i].release);
    assert.deepEqual(JSON.parse(await readFile(join(root, `host-${i}.json`), 'utf8')).instances[0], hosts[i]);
  }
});

test('fixed release startup validates its published platform without packaging source', async t => {
  const { options } = await fixture(t);
  options.hostPaths = ['host-0.json', 'host-2.json', 'host-3.json'];
  const result = await prepareLocalReportHosts({ ...options, packageReportAgent: async () => { throw Error('must not package'); } });
  assert.deepEqual(result, { hostPaths: options.hostPaths, platformConfigPath: options.platformConfigPath });
});

test('fixed Hosts reject a stale platform release before packaging or starting Router', async t => {
  const { root, options, platform } = await fixture(t);
  platform.releases[0].module.sha256 = 'stale-published-hash';
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  await assert.rejects(prepareLocalReportHosts({ ...options, packageReportAgent: async () => { throw Error('must not package'); } }),
    /Fixed Report Agent release mismatch \(preserved\).*AGENT_PLATFORM_CONFIG_PATH=/);
});

test('fixed Hosts require the platform to include every launched release', async t => {
  const { root, options, platform } = await fixture(t);
  options.hostPaths = ['host-0.json', 'host-2.json'];
  platform.releases = platform.releases.slice(0, 2);
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  await assert.rejects(prepareLocalReportHosts(options), /share an existing releaseId.*host-2.json/);
  await assert.rejects(prepareLocalReportHosts({ ...options, platformConfigPath: undefined }), /requires AGENT_PLATFORM_CONFIG_PATH/);
});

test('source refresh cannot mutate a release shared with a fixed Host', async t => {
  const { root, options, hosts, platform } = await fixture(t);
  hosts[1].release = hosts[0].release;
  hosts[1].deployment.releaseId = hosts[0].release.releaseId;
  platform.deployments[1] = hosts[1].deployment;
  await writeFile(join(root, 'host-1.json'), JSON.stringify({instances:[hosts[1]]}));
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  await assert.rejects(prepareLocalReportHosts({ ...options, packageReportAgent: async () => { throw Error('must not package'); } }), /must use different releaseIds/);
});

test('source refresh rejects a mismatched deployment release', async t => {
  const { root, options, platform } = await fixture(t);
  platform.deployments[1].releaseId = 'wrong-release';
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  await assert.rejects(prepareLocalReportHosts({ ...options, packageReportAgent: async () => ({ inventorySha256: 'unused' }) }), /share an existing releaseId/);
});

test('source bootstrap preserves divergent registered history and starts a new release without overwriting it', async t => {
  const { AppDatabase } = await import('@zhujun/agentloop');
  const { AgentRegistry } = await import('../src/platform/registry.ts');
  const { ControlPlaneStore } = await import('../src/router/persistence/control-plane-store.ts');
  const { registerPlatformConfig } = await import('../src/platform/deployment-config.ts');
  const root = await mkdtemp(join(tmpdir(), 'report-bootstrap-conflict-')), tempRoot = join(root, 'launch');
  const db = new AppDatabase(':memory:');
  t.after(async () => { await db.close(); await rm(root, { recursive: true, force: true }); });
  await mkdir(tempRoot);
  const registry = new AgentRegistry(db); await new ControlPlaneStore(db, registry).ready();
  const manifest = { schema: 'agentloop.agentManifest/v1', agentId: 'report-agent', displayName: 'Report Agent', description: 'Local source', capabilities: ['document'] };
  const seed = { schema: 'agentloop.agentRelease/v1', agentId: manifest.agentId, releaseId: 'report-headless-seed',
    module: { specifier: 'workspace:agents/report-agent', sha256: '1'.repeat(64) }, kernel: 'local',
    skills: '1'.repeat(64), python: 'local', executionConfig: 'local', modelKeys: ['fixture'] };
  // The prior local-refresh implementation could store a newer package under the seed ID.
  const registered = { ...seed, module: { ...seed.module, sha256: '2'.repeat(64) }, skills: '2'.repeat(64), packagedAt: 2 };
  const deployment = { agentId: seed.agentId, releaseId: seed.releaseId, runtimeId: 'report-original', storageDomainId: 'report-data',
    protocolVersion: 2, endpoint: 'http://127.0.0.1:8791', serviceTokenEnv: 'HOST_TOKEN', modelKeys: ['fixture'], capabilities: [], maxConcurrentRuns: 1 };
  await registry.registerAgent(manifest); await registry.registerRelease(registered); await registry.registerDeployment(deployment);
  await registry.activate(seed.agentId, seed.releaseId, 'fixture');
  const skills = [{ name: 'report', description: 'Historical package' }];
  await registry.registerRuntimeSkills({ agentId: deployment.agentId, releaseId: deployment.releaseId, storageDomainId: deployment.storageDomainId, runtimeId: deployment.runtimeId, protocolVersion: 2 }, skills);
  const historicalCatalog = await registry.list('skill-catalog');
  const platform = { schema: 'agentloop.platformConfig/v3', legacyGeneral: false, agents: [manifest], releases: [seed],
    runtimes:[deployment],deployments: [deployment], initialActive: [{ agentId: seed.agentId, releaseId: seed.releaseId }] };
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  await writeFile(join(root, 'host.json'), JSON.stringify({instances:[{ deployment, release: seed, localSourceRefresh: true }]}));
  const prepared = await prepareLocalReportHosts({ appRoot: root, tempRoot, hostPaths: ['host.json'], platformConfigPath: 'platform.json',
    packageReportAgent: async () => ({ inventorySha256: '3'.repeat(64), packagedAt: 3 }) });
  const generated = JSON.parse(await readFile(prepared.platformConfigPath, 'utf8'));
  assert.equal(generated.releases.length, 1); assert.equal(generated.deployments.length, 1);
  assert.notEqual(generated.releases[0].releaseId, seed.releaseId);
  assert.equal(generated.initialActive[0].releaseId, generated.releases[0].releaseId);
  await registerPlatformConfig(registry, generated, { localLatestReportAgent: true });
  await registerPlatformConfig(registry, generated, { localLatestReportAgent: true });
  assert.deepEqual(await registry.release(seed.agentId, seed.releaseId), registered);
  assert.deepEqual(await registry.get('deployment', (await import('../src/platform/registry.ts')).deploymentKey(deployment)), deployment);
  assert.deepEqual(await registry.list('skill-catalog'), historicalCatalog);
  assert.equal((await registry.get('active', seed.agentId)).releaseId, generated.releases[0].releaseId);
  assert.equal((await registry.agentSettings(seed.agentId)).revision, 0);
  await assert.rejects(registry.registerRelease(seed), /release_immutable/);
});

test('different source releases remain distinct when packaged in the same clock tick', async t => {
  const {root,options}=await fixture(t), path=join(root,'host-2.json'), second=JSON.parse(await readFile(path,'utf8'));
  second.instances[0].localSourceRefresh=true;await writeFile(path,JSON.stringify(second));
  const original=Date.now;Date.now=()=>1796904000000;
  try {
    const result=await prepareLocalReportHosts({...options,packageReportAgent:async()=>({inventorySha256:'a'.repeat(64),packagedAt:1796904000000})});
    const first=JSON.parse(await readFile(result.hostPaths[1],'utf8')).instances[0],next=JSON.parse(await readFile(result.hostPaths[2],'utf8')).instances[0];
    assert.notEqual(first.release.releaseId,next.release.releaseId);assert.notEqual(first.deployment.runtimeId,next.deployment.runtimeId);assert.notEqual(first.deployment.endpoint,next.deployment.endpoint);
  } finally {Date.now=original;}
});
