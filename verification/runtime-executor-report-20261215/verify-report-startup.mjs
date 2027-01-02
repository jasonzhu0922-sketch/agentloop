import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { AppDatabase, runtimePersistence } from '../../packages/agentloop/dist/index.js';
import { createAgentRuntime } from '../../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts';
import { createRuntimeHostHttpServer } from '../../apps/agentloop-multi-runtime/src/runtime-host/api/runtime-host-api.ts';
import reportModule from '../../apps/agentloop-multi-runtime/agents/report-agent/module.mjs';
import { localRuntimeHostEnvironment, requiredLocalRuntimePythonModules } from '../../packages/agentloop-agent/runtime-tools/local-runtime-tools.mjs';
const root = resolve('verification/runtime-executor-report-20261215/report-startup');
await mkdir(root, { recursive: true });
const configuration = JSON.parse(await readFile('apps/agentloop-multi-runtime/data/private/report-agent/host-report-06-20261213.json', 'utf8'));
const python = configuration.moduleConfig.python;
const host = localRuntimeHostEnvironment({ ...process.env, ...configuration.environment }, resolve('apps/agentloop-multi-runtime/data/local/runtime-tools/bin'));
const database = new AppDatabase(':memory:');
let runtime, server;
try {
  runtime = await createAgentRuntime({ runtimeId: 'isolated-report-startup', state: runtimePersistence(database), catalogue: database,
    namespace: 'isolated-report-startup', workspaceRoot: join(root, 'workspace'), archiveRoot: join(root, 'archives'),
    module: reportModule, moduleConfig: configuration.moduleConfig,
    skillOptions: { packageStoreRoot: join(root, 'skills') },
    runOptions: { planningDraftProtocol: 'v2', modelFactory() { throw Error('startup verification cannot call models'); },
      computerCommandEnvironment: { PATH: [dirname(python), host.PATH].join(':'), RUNTIME_PYTHON: python } },
    executorRequirements: { commands: host.RUNTIME_REQUIRED_COMMANDS.split(','), nodeModules: host.RUNTIME_REQUIRED_NODE_MODULES.split(','),
      pythonModules: requiredLocalRuntimePythonModules(host) }, maxConcurrentRuns: 1, attachmentToken: 'isolated-startup-unused',
  });
  server = createRuntimeHostHttpServer(runtime.host, { executorVerification: runtime.executorVerification });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const health = await (await fetch(`http://127.0.0.1:${server.address().port}/healthz`)).json();
  assert.equal(health.status, 'ok'); assert.ok(health.executor.checkedCommands.includes('markitdown'));
  const report = { boundary: 'Real Report module, full declared toolchain, isolated public Runtime/HTTP startup; no model call, source acquisition or live deployment.',
    verification: runtime.executorVerification, health };
  await writeFile(join(root, 'summary.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  if (server) await new Promise(done => server.close(done));
  await runtime?.close(); await database.close();
}
