import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectSkillPackage } from '@zhujun/agentloop';
import { designSkills } from './module.mjs';
import { materializeExternalModule } from '@zhujun/agentloop-agent';

const root = fileURLToPath(new URL('./', import.meta.url));
const resources: Record<string, string[]> = {
  'ui-ux-pro-max': ['LICENSE.txt', 'LICENSE-MIT.txt', 'NOTICE.txt', 'references/colors.csv', 'references/app-interface.csv',
    'agentloop.executors.json', 'scripts/build.cjs', 'scripts/plan.cjs', 'scripts/ui.js'],
  'canvas-design': ['LICENSE.txt', 'LICENSE-MIT.txt', 'NOTICE.txt'],
  'vector-illustration': ['LICENSE.txt', 'NOTICE.txt'],
  'design-export': ['agentloop.executors.json', 'scripts/export.cjs'],
};

export async function packageDesignAgent(destination: string) {
  const files = ['image-tool.mjs', 'prototype-check.mjs'];
  for (const name of designSkills) {
    const dir = 'skills/' + name;
    const source = await inspectSkillPackage(join(root, dir), { normalize: false });
    if (source.name !== name) throw Error('design_skill_identity_mismatch');
    for (const path of ['SKILL.md', 'agentloop.skill.json', ...resources[name]]) files.push(dir + '/' + path);
  }
  await mkdir(dirname(resolve(destination)), { recursive: true });
  return materializeExternalModule({ sourceRoot: root, destination, files,
    entry: { path: 'module.mjs', content: await readFile(join(root, 'module.mjs'), 'utf8') } });
}

if (import.meta.main) {
  const destination = process.argv[2] ?? resolve('data/design-agent/releases', randomUUID());
  console.log(JSON.stringify(await packageDesignAgent(destination)));
}
