import sharp from 'sharp';
import type test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyExternalModule } from '@zhujun/agentloop-agent';
import { packageDesignAgent } from '../package.ts';
import type { DesignModule } from '../runtime/image-mcp.ts';

export async function fixture(t: test.TestContext) {
  const root = await mkdtemp(resolve('.design-test-'));
  t.after(async () => {
    execFileSync('/bin/chmod', ['-R', 'u+w', root]);
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, 'package');
  const pkg = await packageDesignAgent(dir);
  const path = await verifyExternalModule(pkg.inventoryPath, pkg.inventorySha256);
  const module: DesignModule = (await import(pathToFileURL(path).href)).default;
  const agentId = module.manifest.agentId;
  const release = { schema: 'agentloop.agentRelease/v1' as const, agentId, releaseId: 'test', module: { specifier: 'private', sha256: pkg.inventorySha256 },
    kernel: 'local', skills: pkg.inventorySha256, python: 'none', executionConfig: 'test', modelKeys: ['test'] };
  const deployment = { agentId, releaseId: 'test', storageDomainId: 'studio', runtimeId: 'studio-01', protocolVersion: 2 as const,
    endpoint: 'http://localhost', serviceTokenEnv: 'TEST_TOKEN', modelKeys: ['test'], capabilities: module.manifest.capabilities };
  const context = { release, deployment, workspaceRoot: root };
  return { module, root, dir, pkg, context };
}

export const bitmap = () => sharp({ create:{ width:15, height:9, channels:3, background:'blue' } }).png().toBuffer();
