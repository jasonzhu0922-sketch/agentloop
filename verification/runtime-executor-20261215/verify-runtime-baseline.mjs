import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { prepareRuntimeExecutor, verifyRuntimeExecutor } from '../../packages/agentloop/dist/index.js';
import { localRuntimeHostEnvironment, requiredLocalRuntimePythonModules } from '../../apps/agentloop-multi-runtime/scripts/local-runtime-tools.mjs';
import { runtimeCommandProbeArguments } from '../../apps/agentloop-multi-runtime/src/runtime-host/service/runtime-command-preflight.ts';
const root = resolve('verification/runtime-executor-20261215/full-baseline');
await mkdir(root, { recursive: true });
const tools = resolve('apps/agentloop-multi-runtime/data/local/runtime-tools');
const host = localRuntimeHostEnvironment(process.env, resolve(tools, 'bin'));
const commands = host.RUNTIME_REQUIRED_COMMANDS.split(',');
const nodeModules = host.RUNTIME_REQUIRED_NODE_MODULES.split(',');
const profile = await prepareRuntimeExecutor({ id: 'full-runtime-baseline', commands, nodeModules,
  environment: { PATH: host.PATH, RUNTIME_PYTHON: resolve(tools, 'bin/python3') },
  sandbox: { mode: 'required' } });
const result = await verifyRuntimeExecutor(profile, { workspaceRoot: root,
  pythonModules: requiredLocalRuntimePythonModules(host), nodeModules,
  commandProbes: commands.map(command => ({ command, args: runtimeCommandProbeArguments(command) })) });
await writeFile(resolve(root, 'summary.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
