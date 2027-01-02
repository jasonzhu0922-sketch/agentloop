import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ComputerExecutor, prepareRuntimeExecutor, runtimeExecutorOptions, buildCommandEnvironment } from '../../packages/agentloop/dist/index.js';
import reportModule from '../../apps/agentloop-multi-runtime/agents/report-agent/module.mjs';
import { localRuntimeHostEnvironment } from '../../packages/agentloop-agent/runtime-tools/local-runtime-tools.mjs';
const root = resolve('verification/runtime-executor-report-20261215');
const workspace = join(root, 'workspace'); await mkdir(workspace, { recursive: true });
const python = resolve('apps/agentloop-multi-runtime/data/report-runtime-python/bin/python');
const host = localRuntimeHostEnvironment(process.env, resolve('apps/agentloop-multi-runtime/data/local/runtime-tools/bin'));
const domain = (await reportModule.prepare({ moduleConfig: { python } })).runOptions;
const profile = await prepareRuntimeExecutor({ id: 'report-environment-reproduction',
  python, commands: ['markitdown'], executableAliases: domain.computerExecutableAliases,
  environment: { PATH: [dirname(python), host.PATH].join(':'), ...domain.computerCommandEnvironment },
  sandbox: domain.computerCommandSandbox });
const command = profile.executableAliases.markitdown;
const outside = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 15000, env: buildCommandEnvironment(profile.environment) });
const executor = new ComputerExecutor(workspace, runtimeExecutorOptions(profile));
const inside = await executor.runCommand({ command: 'markitdown', args: ['--version'], cwd: '.', timeoutMs: 15000 });
const report = { selectedPython: profile.executableAliases.python3, command, toolReadRoots: profile.readOnlyRoots,
  outside: { exitCode: outside.status, stdout: outside.stdout, stderr: outside.stderr },
  inside: { exitCode: inside.exitCode, stdout: inside.stdout, stderr: inside.stderr } };
await writeFile(join(root, process.argv.includes('--after') ? 'reproduction-after.json' : 'reproduction.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
