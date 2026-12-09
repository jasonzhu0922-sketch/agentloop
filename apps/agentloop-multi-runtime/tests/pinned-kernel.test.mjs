import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, realpath } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const preload = fileURLToPath(new URL('../scripts/pinned-kernel.mjs', import.meta.url));
const releases = fileURLToPath(new URL('../../../.releases/kernel/', import.meta.url));
function run(releaseId, source = '') {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.AGENTLOOP_PINNED_KERNEL_RELEASE_ID;
  if (releaseId !== undefined) env.AGENTLOOP_PINNED_KERNEL_RELEASE_ID = releaseId;
  return spawnSync(process.execPath, ['--import', preload, '--input-type=module', '-e', source], { env, encoding: 'utf8' });
}

test('kernel preload rejects absent or escaping release identities before loading application code', () => {
  for (const id of [undefined, '../current', '/tmp/release']) {
    const result = run(id, 'console.log("application-started")');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /pinned_kernel_release_required/);
    assert.doesNotMatch(result.stdout, /application-started/);
  }
});

test('published kernel supplies the real public module and package metadata instead of workspace source', async t => {
  let root;
  try { root = await realpath(join(releases, 'current')); }
  catch (error) { if (error.code === 'ENOENT') return t.skip('local kernel release not built'); throw error; }
  const manifest = JSON.parse(await readFile(join(root, 'agentloop-release.json'), 'utf8'));
  const result = run(manifest.releaseId, `import {createRequire} from 'node:module';
    import * as kernel from '@zhujun/agentloop';
    const require = createRequire(import.meta.url);
    console.log(JSON.stringify({entry:import.meta.resolve('@zhujun/agentloop'), metadata:require.resolve('@zhujun/agentloop/package.json'), runService:typeof kernel.RunService}));`);
  assert.equal(result.status, 0, result.stderr);
  const loaded = JSON.parse(result.stdout);
  assert.equal(loaded.entry, new URL('file://' + join(root, manifest.packagePath, 'dist/index.js')).href);
  assert.equal(loaded.metadata, join(root, manifest.packagePath, 'package.json'));
  assert.equal(loaded.runService, 'function');
  assert.match(result.stderr, new RegExp(manifest.artifactSha256));
});
