import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { AppDatabase, RunService, SkillService, FileRuntimeArchiveStore } from '../../src/index.ts';
import { createVerificationServer, authenticateVerificationPage } from '/Users/zhujun/coding/data-agent/scripts/support/verification-auth.ts';
import { reportBundle as hrBundle } from '/Users/zhujun/coding/hr-agent/src/bundle.ts';
import { reportBundle as reportBundle } from '/Users/zhujun/coding/report-agent/src/bundle.ts';
import { OWNER, type DataAgent } from '/Users/zhujun/coding/data-agent/src/agent.ts';
const require = createRequire('/Users/zhujun/coding/data-agent/package.json');
const JSZip = require('jszip');
const { chromium } = require('playwright-core');
const root = await mkdtemp(join(tmpdir(), 'registration-consumer-'));
const output = new URL('.', import.meta.url).pathname;
const database = new AppDatabase(join(root, 'state.db')); await database.ready();
const workspaceRoot = join(root, 'workspace'); await mkdir(workspaceRoot);
const zip = new JSZip();
zip.file('xl/workbook.xml', '<workbook><sheets><sheet name="各组织明细" sheetId="1" r:id="rId1"/></sheets></workbook>');
zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
zip.file('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row><c t="inlineStr"><is><t>组织</t></is></c><c t="inlineStr"><is><t>35岁以下人数</t></is></c></row><row><c t="inlineStr"><is><t>组织A</t></is></c><c><v>35</v></c></row></sheetData></worksheet>');
const content = await zip.generateAsync({ type: 'nodebuffer' });
let runId = '', calls = 0;
let sourcePath = '';
const runs = new RunService({ database, workspaceRoot, skills: new SkillService(database), artifactArchiveStore: new FileRuntimeArchiveStore(join(root, 'archive')),
  plannerFactory: () => ({ plan: async task => ({ goal: task.canonicalState.intent.userInput, selectedSkillIds: [], steps: [{ id: 'answer', objective: '给出各组织人数', dependencies: [], skillIds: [], requiredCapabilities: ['conversation_delivery'], successCriteria: [{ id: 'answer', description: '准确回答人数', source: 'task' }] }] }) }),
  modelFactory: () => ({ limits: { contextWindowTokens: 1000000, maxOutputTokens: 8192 }, complete: async request => {
    runId = request.runId;
    if (++calls === 1) {
      const run = await runs.get(OWNER, runId);
      sourcePath = join(workspaceRoot, 'conversations', run.conversationId!, 'result.xlsx');
      await writeFile(sourcePath, content);
      await writeFile(join(workspaceRoot, 'conversations', run.conversationId!, 'internal.json'), '{}');
      return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'register', name: 'register_artifacts', arguments: { files: [{ path: '@workspace/result.xlsx', title: '各组织35岁以下人数' }] } }] };
    }
    throw new Error('Controlled failure after file registration');
  } }), maxSteps: 4,
});
await runs.execute(OWNER, 'Give the organization counts').catch(error => { if (!runId) throw error; });
const run = await runs.get(OWNER, runId);
assert.equal(run.status, 'failed');
const artifacts = await runs.processArtifacts(OWNER, runId);
assert.equal(artifacts.length, 1);
assert.equal(artifacts[0].registration?.status, 'registered');
assert.equal(artifacts[0].role, 'process');
await writeFile(sourcePath, 'changed after registration');
await rm(sourcePath);
const server = await createVerificationServer({ runs } as unknown as DataAgent, { webRoot: '/Users/zhujun/coding/data-agent/web', models: [{ key: 'test', displayName: 'Test' }], defaultModelKey: 'test' });
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as any).port}`;
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await authenticateVerificationPage(page, server);
  const base = `${origin}/api/runs/${runId}`;
  const list = await page.request.get(`${base}/artifacts?scenario_id=group`);
  assert.equal(list.status(), 200);
  assert.equal((await list.json()).artifacts.length, 1);
  const download = await page.request.get(`${base}/artifacts/${artifacts[0].id}/download?scenario_id=group`);
  assert.equal(download.status(), 200); assert.deepEqual(await download.body(), content);
  const preview = await page.request.get(`${base}/artifacts/${artifacts[0].id}/preview?scenario_id=group`);
  assert.equal(preview.status(), 200); assert.equal((await preview.json()).kind, 'xlsx');
  const bundled = await page.request.get(`${base}/bundle?scenario_id=group`);
  assert.equal(bundled.status(), 200);
  const archive = await JSZip.loadAsync(await bundled.body());
  const manifest = JSON.parse(await archive.file('delivery.json').async('string'));
  assert.equal(manifest.files.length, 1); assert.deepEqual(await archive.file(manifest.files[0].name).async('nodebuffer'), content);
  for (const bundle of [hrBundle, reportBundle]) {
    const otherZip = await JSZip.loadAsync(await bundle({ runs } as any, runId, OWNER));
    const otherManifest = JSON.parse(await otherZip.file('delivery.json').async('string'));
    assert.equal(otherManifest.files.length, 1);
    assert.deepEqual(await otherZip.file(otherManifest.files[0].name).async('nodebuffer'), content);
  }
  const anonymous = await browser.newContext();
  const denied = await anonymous.request.get(`${base}/artifacts/${artifacts[0].id}/download?scenario_id=group`);
  assert.equal(denied.status(), 401); await anonymous.close();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Give the organization counts', exact: true }).click();
  await page.locator('.artifact-card').first().waitFor({ timeout: 15000 });
  assert.equal(await page.locator('.artifact-card').count(), 1);
  await page.locator('.artifact-card').first().click();
  await page.locator('#artifact-preview').getByText('组织A', { exact: true }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: join(output, 'data-agent-registered-xlsx.png') });
  await page.reload();
  await page.locator('.artifact-card').first().waitFor({ timeout: 15000 });
  assert.equal(await page.locator('.artifact-card').count(), 1);
  assert.deepEqual(errors, []);
  const evidence = { runId, runStatus: run.status, model: 'scripted fixture, not a real model', registrationCount: artifacts.length,
    preview: 'xlsx', downloadMatchesSnapshot: true, zipMatchesDownload: true, sourceDeleted: true, refreshCardCount: 1, anonymousDownloadStatus: 401, hrAndReportBundlesMatch: true, browserErrors: errors };
  await writeFile(join(output, 'consumer-flow-result.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await browser.close(); await new Promise<void>(resolve => server.close(() => resolve()));
  await database.close(); await rm(root, { recursive: true, force: true });
}
