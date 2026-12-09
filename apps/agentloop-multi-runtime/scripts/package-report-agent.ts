import { readFile, readdir, mkdir } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { materializeExternalModule } from '../src/platform/module-package.ts';

/** Package the repository-owned headless module; no external application source is required. */
export const reportAgentSourceRoot = fileURLToPath(new URL('../agents/report-agent/', import.meta.url));
export async function packageReportAgent(destination: string) {
  const sourceRoot = reportAgentSourceRoot;
  const skillRoot = join(sourceRoot, 'skills');
  const skills = [];
  for (const dir of await readdir(skillRoot, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    try { const declaration = JSON.parse(await readFile(join(skillRoot, dir.name, 'agentloop.skill.json'), 'utf8'));
      if (declaration.identity.name !== dir.name) throw new Error('report_skill_identity_mismatch');
      skills.push(dir.name);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  skills.sort();
  if (!skills.includes('ledger-directory')) throw new Error('report_directory_required');
  const files = ['src/report-planning-context.ts', 'src/skill-catalog.ts', 'src/report-system-prompt.mjs', 'requirements.txt',
    ...['__init__.py', 'connectors.py', 'directory.py', 'runner.py', 'mock_data.py'].map(name => 'python/report_agent_runtime/' + name)];
  async function collect(relative: string) {
    for (const item of await readdir(join(sourceRoot, relative), { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.name === '__pycache__' || item.name.endsWith('.pyc')) continue;
      const path = relative + '/' + item.name;
      if (item.isSymbolicLink()) throw new Error('report_package_symlink_denied');
      if (item.isDirectory()) await collect(path); else if (item.isFile()) files.push(path);
    }
  }
  for (const skill of skills) await collect('skills/' + skill);
  await mkdir(dirname(resolve(destination)), { recursive: true });
  const entry = await readFile(join(sourceRoot, 'module.mjs'), 'utf8');
  const result = await materializeExternalModule({ sourceRoot, destination: resolve(destination), files: files.sort(),
    entry: { path: 'module.mjs', content: entry } });
  return { ...result, skills, fileCount: files.length + 1 };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter(value => value !== '--local-release');
  if (args.length > 1) throw new Error('Usage: npm run package:report-agent [-- <new-package-directory>]');
  const destination = args[0] ?? join(reportAgentSourceRoot, '../../data/report-agent/releases', `report-agent-${new Date().toISOString().replace(/[-:.TZ]/g, '')}-${randomUUID().slice(0, 8)}`);
  const result = await packageReportAgent(destination);
  console.log(JSON.stringify({ ...result, packageDirectory: resolve(destination) }));
}
