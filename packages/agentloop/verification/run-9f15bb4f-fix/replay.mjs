import { readFile, writeFile, mkdtemp, mkdir, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deriveWorkProductObservations as repaired } from '../../dist/runtime/work-product-observations.js';
import { ComputerExecutor } from '../../dist/computer/computer-executor.js';
const fixture = JSON.parse(await readFile(new URL('../../tests/fixtures/run-9f15bb4f/events.json', import.meta.url)));
const priorSource = new URL('./reference-reducers/prior.mjs', import.meta.url);
const brokenSource = new URL('./reference-reducers/broken.mjs', import.meta.url);
const temporary = await mkdtemp(join(tmpdir(), '9f-replay-'));
const root = new URL('../../dist/runtime/tool-result-evidence.js', import.meta.url).href;
for (const [name, source] of [['prior',priorSource],['broken',brokenSource]]) {
  let code = await readFile(source,'utf8');
  code = code.replace(/from "[^"]*tool-result-evidence\.js"/, `from ${JSON.stringify(root)}`);
  await writeFile(join(temporary, `${name}.mjs`),code);
}
const prior = (await import(pathToFileURL(join(temporary,'prior.mjs')))).deriveWorkProductObservations;
const broken = (await import(pathToFileURL(join(temporary,'broken.mjs')))).deriveWorkProductObservations;
const path = 'artifacts/warehouse_finished_goods_inventory_pie.png';
const events = fixture.events.map(e=>({runId:fixture.runId,workspaceId:'fixture',seq:e.seq,evidence:{...e.data,isError:false}}));
const summarize = (reducer, selected) => {
  const state=reducer({runId:fixture.runId,workspaceId:'fixture',events:events.filter(e=>selected.includes(e.seq))});
  const object=state.objects.find(o=>o.path===path), version=object?.versions.find(v=>v.id===object.currentVersionId);
  return {presence:object?.presence??null,sha256:version?.sha256??null,bytes:version?.bytes??null};
};
await mkdir(join(temporary,'artifacts'));
await copyFile(new URL('../../tests/fixtures/run-9f15bb4f/chart.png',import.meta.url),join(temporary,path));
const executor=new ComputerExecutor(temporary), read=await executor.readContentReference(path,0,1);
const actual=await readFile(join(temporary,path));
const report={schema:'agentloop.incidentReplay/v1',runId:fixture.runId,mode:'controlled persisted-event replay; no model or installed service',
  physical:{sha256:createHash('sha256').update(actual).digest('hex'),bytes:actual.length},
  commandThenLegacyRead:{prior:summarize(prior,[461,697]),broken:summarize(broken,[461,697]),repaired:summarize(repaired,[461,697])},
  legacyReadOnly:summarize(repaired,[697]),newCharacterRead:{sha256:read.sha256,bytes:read.bytes,encoding:read.contentEncoding,diagnostic:read.diagnostic},
  sourceDigests:Object.fromEntries(await Promise.all([priorSource,brokenSource].map(async path=>[path,createHash('sha256').update(await readFile(path)).digest('hex')])))};
assert.equal(report.commandThenLegacyRead.broken.bytes,null);
assert.equal(report.commandThenLegacyRead.repaired.sha256,report.physical.sha256);
assert.equal(report.commandThenLegacyRead.repaired.bytes,91587);
assert.equal(report.legacyReadOnly.presence,null);
assert.equal(report.newCharacterRead.sha256,report.physical.sha256);
await writeFile(new URL('./replay-result.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
await rm(temporary,{recursive:true,force:true});
console.log(JSON.stringify(report,null,2));
