import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { summarizeContextComposition } from '../../packages/agentloop/scripts/context-composition-summary.mjs';
const root = new URL('.', import.meta.url).pathname;
const samples = ['pdf-full-catalog', 'pdf-scoped-final', 'route-final', 'skill-final-boundary', 'Q1-demo-1-candidate', 'Q1-market-2-candidate', 'Q3-material-2-candidate', 'Q3-material-calendar-1-candidate', 'Q3-material-calendar-2-candidate'];
async function size(path) {
  try { const info = await stat(path); if (!info.isDirectory()) return { files: 1, bytes: info.size };
    const entries = await Promise.all((await readdir(path)).map(name => size(join(path, name))));
    return { files: entries.reduce((n, item) => n + item.files, 0), bytes: entries.reduce((n, item) => n + item.bytes, 0) };
  } catch (error) { if (error.code === 'ENOENT') return { files: 0, bytes: 0 }; throw error; }
}
const output = { boundary: 'Bounded typed phase measurements and actual SDK-encoded request composition, with raw provider usage. File sizes are local persisted bytes; remote storage and CPU are not inferred.', samples: [] };
for (const sample of samples) {
  const directory = join(root, 'private', sample), database = new DatabaseSync(join(directory, 'runtime.sqlite'), { readOnly: true });
  try {
    const events = database.prepare('SELECT run_id,seq,type,payload_json FROM run_events ORDER BY run_id,seq').all()
      .map(row => ({ runId: row.run_id, seq: row.seq, type: row.type, data: JSON.parse(row.payload_json) }));
    output.samples.push({ sample, ...summarizeContextComposition(events),
      storage: { database: await size(join(directory, 'runtime.sqlite')), workspace: await size(join(directory, 'workspace')), archives: await size(join(directory, 'archives')) },
      semanticFailures: events.filter(event => ['tool.failed', 'tool.rejected'].includes(event.type)).map(event => ({ type: event.type, code: event.data.code ?? event.data.policyCode })),
    });
  } finally { database.close(); }
}
await writeFile(join(root, 'actual-composition.json'), JSON.stringify(output, null, 2));
console.log(JSON.stringify(output.samples.map(sample => ({ sample: sample.sample, groups: sample.groups.length,
  completed: sample.groups.reduce((n, group) => n + group.completedEvents, 0),
  wireVerified: sample.groups.reduce((n, group) => n + group.wireVerifiedAttempts, 0),
  measured: sample.groups.reduce((n, group) => n + group.inputMeasurementAttempts, 0) }))));
