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
  for (const [i, value] of hosts.entries()) await writeFile(join(root, `host-${i}.json`), JSON.stringify(value));
  const platform = { releases: hosts.slice(0, 3).map(h => h.release), deployments: hosts.slice(0, 3).map(h => h.deployment) };
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  return { root, tempRoot, hosts, platform, options: { appRoot: root, tempRoot, hostPaths: hosts.map((_, i) => `host-${i}.json`), platformConfigPath: 'platform.json' } };
}

test('mixed source and immutable Hosts preserve deployment identity and remain launchable JSON', async t => {
  const { root, options, hosts } = await fixture(t);
  let calls = 0;
  const result = await prepareLocalReportHosts({ ...options, packageReportAgent: async () => { calls++; return { inventorySha256: 'new-source', packagedAt: 1796904000000 }; } });
  assert.equal(calls, 1);
  assert.deepEqual(result.hostPaths.filter((_, i) => i !== 1), ['host-0.json', 'host-2.json', 'host-3.json']);
  const refreshed = JSON.parse(await readFile(result.hostPaths[1], 'utf8'));
  assert.equal(refreshed.release.module.sha256, 'new-source');
  assert.equal(refreshed.deployment.runtimeId, 'source');
  const platform = JSON.parse(await readFile(result.platformConfigPath, 'utf8'));
  assert.equal(platform.releases[1].module.sha256, 'new-source');
  assert.equal(platform.releases[1].packagedAt, 1796904000000);
  assert.equal(refreshed.release.packagedAt, platform.releases[1].packagedAt);
  for (const i of [0, 2]) {
    assert.deepEqual(platform.releases[i], hosts[i].release);
    assert.deepEqual(JSON.parse(await readFile(join(root, `host-${i}.json`), 'utf8')), hosts[i]);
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
  await writeFile(join(root, 'host-1.json'), JSON.stringify(hosts[1]));
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  await assert.rejects(prepareLocalReportHosts({ ...options, packageReportAgent: async () => { throw Error('must not package'); } }), /must use different releaseIds/);
});

test('source refresh rejects a mismatched deployment release', async t => {
  const { root, options, platform } = await fixture(t);
  platform.deployments[1].releaseId = 'wrong-release';
  await writeFile(join(root, 'platform.json'), JSON.stringify(platform));
  await assert.rejects(prepareLocalReportHosts({ ...options, packageReportAgent: async () => ({ inventorySha256: 'unused' }) }), /share an existing releaseId/);
});
