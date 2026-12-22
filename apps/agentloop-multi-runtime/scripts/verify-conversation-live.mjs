#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { prepareFixture, loadFixture } from './conversation-replay/fixture.mjs';
import { RouterClient, runReplay } from './conversation-replay/runner.mjs';
import { createScenarioChecks, inspectArtifact } from './conversation-replay/checks.mjs';
const appRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const { values } = parseArgs({ options: {
  help: { type: 'boolean' }, prepare: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, resume: { type: 'boolean' }, 'list-models': { type: 'boolean' },
  'from-run': { type: 'string', default: 'f1065c4e' }, 'archive-root': { type: 'string', default: join(appRoot, 'data/runtime-archives') },
  'fixture-dir': { type: 'string', default: join(repoRoot, 'verification/conversation-replay/f1065c4e-fixture') }, fixture: { type: 'string' },
  output: { type: 'string' }, router: { type: 'string', default: 'http://127.0.0.1:8788' }, model: { type: 'string' }, runtime: { type: 'string' },
  'turn-timeout-ms': { type: 'string', default: '600000' }, 'poll-ms': { type: 'string', default: '1000' }, 'max-resolver-repairs': { type: 'string', default: '0' },
  python: { type: 'string', default: 'python3' }, 'tool-bin': { type: 'string', default: join(appRoot, 'data/local/runtime-tools/bin') },
} });
async function authenticatedClient() {
  const client = new RouterClient({ baseUrl: values.router, token: process.env.AGENTLOOP_TEST_TOKEN });
  if (!client.token) {
    if (!process.env.AGENTLOOP_TEST_EMAIL || !process.env.AGENTLOOP_TEST_PASSWORD) throw new Error('Set AGENTLOOP_TEST_TOKEN or AGENTLOOP_TEST_EMAIL + AGENTLOOP_TEST_PASSWORD for an authorized test account; no admin/dispatch token is accepted');
    await client.login(process.env.AGENTLOOP_TEST_EMAIL, process.env.AGENTLOOP_TEST_PASSWORD);
  }
  return client;
}
if (values.help) {
  console.log(`Replay the exact 19-turn conversation ending at f1065c4e through public user APIs.\n\n` +
    `Prepare local private inputs (no server or model call):\n  node ${fileURLToPath(import.meta.url)} --prepare\n\n` +
    `Validate fixture + artifact inspection tools without submitting tasks:\n  npm run test:conversation:live --workspace agentloop-multi-runtime -- --dry-run\n\n` +
    `Set AGENTLOOP_TEST_TOKEN, or AGENTLOOP_TEST_EMAIL + AGENTLOOP_TEST_PASSWORD.\n` +
    `List current authorized models (no task submission or fixture required):\n  npm run test:conversation:live --workspace agentloop-multi-runtime -- --list-models\n\n` +
    `Run with a current model key (the fixture model may have been retired):\n  npm run test:conversation:live --workspace agentloop-multi-runtime -- --model KEY --output /absolute/results/path\n\n` +
    `Resume the same assignments, without replaying unknown effects:\n  npm run test:conversation:live --workspace agentloop-multi-runtime -- --resume --output /absolute/results/path\n\n` +
    `Options: --fixture FILE --fixture-dir DIR --archive-root DIR --from-run PREFIX\n` +
    `         --router URL --model KEY --runtime ID --turn-timeout-ms MS --poll-ms MS\n` +
    `         --python PATH --tool-bin DIR --max-resolver-repairs N\n\n` +
    `Exit codes: 0 = all 19 business checks and smoothness checks pass; 1 = acceptance failure;\n` +
    `2 = incomplete/blocked. HIL and timeouts preserve the current Run; resume observes it.\n` +
    `A terminal failed dispatch without a Run requires fixing its cause and starting a new test output.\n` +
    `Fixture/report/artifacts contain private source material. Session tokens/passwords are never saved.`);
} else {
  try {
    const fixturePath = values.fixture ? resolve(values.fixture) : join(resolve(values['fixture-dir']), 'fixture.json');
    if (values.prepare) {
      if (values.resume || values['dry-run']) throw new Error('--prepare cannot be combined with --resume or --dry-run');
      console.log(JSON.stringify({ event: 'fixture.prepared', fixture: await prepareFixture({ archiveRoot: resolve(values['archive-root']), runPrefix: values['from-run'], output: resolve(values['fixture-dir']) }) }));
    } else if (values['list-models']) {
      if (values.resume || values['dry-run']) throw new Error('--list-models cannot be combined with --resume or --dry-run');
      const client = await authenticatedClient();
      const { models } = await client.request('/v1/models?agentId=general-agent');
      if (!Array.isArray(models)) throw new Error('Invalid current model catalog');
      console.log(JSON.stringify({ event: 'models.available', models: models.map(({ key, displayName, isDefault }) => ({ key, displayName, isDefault })) }));
    } else {
      const loaded = await loadFixture(fixturePath);
      const inspectorOptions = { python: values.python, toolBin: resolve(values['tool-bin']) };
      await inspectArtifact({ kind: 'preflight' }, inspectorOptions);
      const checks = await createScenarioChecks({ ...loaded, inspectorOptions });
      if (values['dry-run']) {
        console.log(JSON.stringify({ event: 'fixture.validated', fingerprint: loaded.fingerprint, turns: loaded.fixture.turns.length,
          attachments: loaded.fixture.turns.reduce((n, t) => n + t.attachments.length, 0), independentPerformanceStats: checks.stats, model: values.model ?? loaded.fixture.requestedModelKey }));
      } else {
        const integer = (key, min) => { const v = Number(values[key]); if (!Number.isSafeInteger(v) || v < min) throw new Error(`--${key} must be an integer >= ${min}`); return v; };
        const client = await authenticatedClient();
        const output = resolve(values.output ?? join(repoRoot, 'verification/conversation-replay', new Date().toISOString().replace(/[:.]/g, '-')));
        if (values.resume && !values.output) throw new Error('--resume requires the existing --output directory');
        const report = await runReplay({ ...loaded, client, output, modelKey: values.model ?? loaded.fixture.requestedModelKey, runtimeId: values.runtime,
          resume: values.resume, timeoutMs: integer('turn-timeout-ms', 1), pollMs: integer('poll-ms', 1), maxResolverRepairs: integer('max-resolver-repairs', 0), ...checks });
        console.log(JSON.stringify({ event: 'replay.finished', output, conversationId: report.conversationId, complete: report.complete, passed: report.passed, smooth: report.smooth }));
        process.exitCode = report.passed && report.smooth ? 0 : 1;
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'replay.blocked', code: error.code ?? 'runner_error', message: error.message })); process.exitCode = 2;
  }
}
