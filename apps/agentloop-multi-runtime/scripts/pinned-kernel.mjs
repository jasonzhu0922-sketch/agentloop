import { registerHooks } from 'node:module';
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Trusted local deployment preload. Node resolves every consumer of the public
// kernel entry to the same immutable release, including external Agent modules.
const releaseId = process.env.AGENTLOOP_PINNED_KERNEL_RELEASE_ID;
if (!releaseId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(releaseId)) throw new Error('pinned_kernel_release_required');
const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)), '.releases/kernel/releases', releaseId);
const manifest = JSON.parse(await readFile(resolve(root, 'agentloop-release.json'), 'utf8'));
if (manifest.schema !== 'agentloop.kernelRelease/v1' || manifest.releaseId !== releaseId
  || manifest.packagePath !== 'node_modules/@zhujun/agentloop') throw new Error('pinned_kernel_manifest_mismatch');
const packageRoot = await realpath(resolve(root, manifest.packagePath));
if (!packageRoot.startsWith(root + '/')) throw new Error('pinned_kernel_package_escaped');
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === '@zhujun/agentloop' || specifier === '@zhujun/agentloop/package.json') {
    return nextResolve(resolve(packageRoot, specifier.endsWith('/package.json') ? 'package.json' : 'dist/index.js'), context);
  }
  return nextResolve(specifier, context);
} });
process.stderr.write(`Pinned AgentLoop kernel ${releaseId} (${manifest.artifactSha256}).\n`);
