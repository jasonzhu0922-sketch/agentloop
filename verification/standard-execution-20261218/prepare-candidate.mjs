import { readFile, writeFile, mkdir, readdir, cp } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
const base = resolve(import.meta.dirname);
const root = resolve(process.env.STANDARD_EXECUTION_VERIFICATION_ROOT ?? base);
const repo = resolve(base, '../..');
const source = join(repo, 'packages/agentloop/src');
const candidate = join(root, 'candidate-package');
async function inventory(directory) {
  const files = [];
  for (const entry of await readdir(directory, {withFileTypes:true})) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await inventory(path));
    else files.push([relative(source, path), createHash('sha256').update(await readFile(path)).digest('hex')]);
  }
  return files.sort(([a],[b]) => a.localeCompare(b));
}
await mkdir(candidate, {recursive:true});
await cp(join(repo, 'packages/agentloop/src/assets'), join(candidate, 'dist/assets'), {recursive:true});
await cp(join(repo, 'packages/agentloop/package.json'), join(candidate, 'package.json'));
const files = await inventory(source);
await writeFile(join(root, 'source-manifest.json'), JSON.stringify({
  recordedAt: new Date().toISOString(), sourceSha256:createHash('sha256').update(JSON.stringify(files)).digest('hex'),
  files:Object.fromEntries(files), boundary:'Compiled isolated candidate; no installation, Runtime restart or historical Run replay.',
}, null, 2));
console.log('Candidate assets and source identity recorded.');
