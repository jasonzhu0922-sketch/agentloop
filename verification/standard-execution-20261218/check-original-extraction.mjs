// Local-only acceptance: no model, network, original Run mutation or command replay.
import assert from 'node:assert/strict';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const root = import.meta.dirname;
const candidateRoot = process.env.STANDARD_EXECUTION_VERIFICATION_ROOT;
const modulePath = candidateRoot ? resolve(candidateRoot, 'candidate-package/dist/computer/spreadsheet-inspector.js')
  : resolve(root, '../../packages/agentloop/src/computer/spreadsheet-inspector.ts');
const { extractSpreadsheetTables, profileSpreadsheets } = await import(pathToFileURL(modulePath).href);
const archive = resolve('apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/03da26722e5dceabdc80b220add49447869944ba5fb9c86fb4dd3a936d3355ed');
const snapshot = JSON.parse(await readFile(join(archive, 'snapshots/921-9e094a9561292f0d2043308424ec737dc3443bcf693b2aae66f386379bb15511.json'), 'utf8'));
const source = snapshot.tables.sources[0];
const expected = JSON.parse(await readFile(join(root, 'original-independent-aggregates.json'), 'utf8'));
const content = await readFile(source.storage_path);
const sha256 = createHash('sha256').update(content).digest('hex');
assert.equal(sha256, expected.sourceSha256);
const files = [{ path: source.original_name, readPath: source.storage_path, bytes: (await stat(source.storage_path)).size }];
const payload = await extractSpreadsheetTables(dirname(source.storage_path), files);
assert.equal(payload.truncated, false);
assert.equal(payload.files[0].sheets.length, 1);
assert.equal(payload.totalRows, 176);
assert.equal(payload.totalRecords, expected.recordCount);
const sheet = payload.files[0].sheets[0];
assert.deepEqual(sheet.columns.map(c => c.name), ['姓名', '工号', '所属小组', '绩效月份', '自评总分', '考评结果（最终得分）', '绩效等级']);
const records = sheet.records.map(r => r.values);
assert.equal(new Set(records.map(r => r['工号'])).size, expected.uniqueEmployees);
const groups = {};
for (const [group, reference] of Object.entries(expected.groups)) {
  const rows = records.filter(r => r['所属小组'] === group);
  const scores = rows.map(r => r['考评结果（最终得分）']).filter(v => typeof v === 'number' && Number.isFinite(v));
  const actual = { records: rows.length, uniqueEmployees: new Set(rows.map(r => r['工号'])).size,
    validScores: scores.length, missingScores: rows.length - scores.length, mean: scores.reduce((a,b) => a+b, 0)/scores.length };
  for (const key of ['records', 'uniqueEmployees', 'validScores', 'missingScores']) assert.equal(actual[key], reference[key]);
  assert.ok(Math.abs(actual.mean-reference.mean)<1e-10);
  groups[group] = actual;
}
const profile = (await profileSpreadsheets(dirname(source.storage_path), files)).files[0].sheets[0];
const report = { status: 'passed', sourceSha256: sha256, worksheets: 1, populatedRows: payload.totalRows,
  records: payload.totalRecords, uniqueEmployees: expected.uniqueEmployees, validScores: Object.values(groups).reduce((n,g)=>n+g.validScores,0),
  declaredRange: profile.declaredRange, observedRange: profile.observedRange, groups,
  implementation: candidateRoot ? JSON.parse(await readFile(resolve(candidateRoot, 'source-manifest.json'), 'utf8')).sourceSha256 : 'current_source',
  boundary: 'Local structured extraction checked against independent openpyxl aggregates. No names or employee IDs retained. Does not prove model adoption or business acceptance.' };
await writeFile(resolve(candidateRoot ?? root, 'original-extraction-check.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({status: report.status, records: report.records, validScores: report.validScores, populatedRows: report.populatedRows}));
