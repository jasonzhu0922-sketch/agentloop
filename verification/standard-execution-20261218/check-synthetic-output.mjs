import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const results=[];
for(const name of ['live-synthetic','live-repeat-recovery-final']){
  const summary=JSON.parse(await readFile(resolve(import.meta.dirname,name,'summary.json'),'utf8'));
  assert.equal(summary.status,'completed');
  assert.equal(summary.publicationCount,1);
  assert.equal(summary.artifactContents.length,1);
  const sheets=Object.values(summary.artifactContents[0].sheets);
  const table=sheets.find(rows=>rows.some(row=>row[0]==='A')&&rows.some(row=>row[0]==='B'));
  assert.ok(table);
  for(const group of ['A','B']){
    const row=table.find(row=>row[0]===group),expected=summary.expected[group];
    assert.deepEqual(row.slice(1,5),[expected.records,expected.valid,expected.missing,expected.mean]);
  }
  assert.ok(sheets.flat(2).some(value=>typeof value==='string'&&/缺失/.test(value)));
  results.push({scenario:name,runId:summary.runId,workbookValuesVerified:true,publicationCount:1,
    providerRequests:summary.providerRequests??summary.modelRequests,injectedDecisions:summary.injectedDecisions??0,
    boundary:name==='live-synthetic'?'Initial candidate, unsteered synthetic fixture.':
      'Current-method candidate, induced repetition followed by real-model Recovery. Generation re-reads the source and recomputes rows; direct numeric Result reuse is not established.'});
}
await writeFile(resolve(import.meta.dirname,'synthetic-output-check.json'),JSON.stringify({results,
  boundary:'Independent comparison of openpyxl-read workbook values with public fixture constants. No personnel-data or installed-runtime acceptance.'},null,2));
console.log(JSON.stringify(results));
