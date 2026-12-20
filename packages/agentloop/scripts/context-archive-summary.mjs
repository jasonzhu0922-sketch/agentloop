import { readFile, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { summarizeContextComposition } from './context-composition-summary.mjs';

/** Read-only, checksum/sequence-verified analysis. Never restores or replays a
 * Run, and never writes its body, credentials or reasoning to the report. */
export async function summarizeContextArchive({ root, key, sha256 }) {
  const archiveRoot = await realpath(root);
  let archiveBytesRead = 0, eventCount = 0;
  const load = async (key, expected) => {
    if (!/^[a-f0-9]{64}$/u.test(expected)) throw new Error('Invalid archive checksum');
    const path = await realpath(resolve(archiveRoot, key));
    if (!path.startsWith(archiveRoot + sep)) throw new Error('Archive key escapes its root');
    const bytes = await readFile(path);
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Archive checksum mismatch');
    archiveBytesRead += bytes.length;
    return JSON.parse(bytes.toString('utf8'));
  };
  const manifest = await load(key, sha256);
  if (manifest.schema !== 'agentloop.runtimeArchive/v1' || !Array.isArray(manifest.segments)
    || typeof manifest.summary?.run?.id !== 'string' || !Number.isSafeInteger(manifest.summary?.lastEventSeq)) {
    throw new Error('Unsupported or incomplete Runtime archive');
  }
  const runId = manifest.summary.run.id, events = [];
  for (const segment of manifest.segments) {
    if (segment.firstSeq !== eventCount + 1) throw new Error('Archive sequence gap');
    const rows = await load(segment.key, segment.sha256);
    if (!Array.isArray(rows) || rows.length !== segment.lastSeq - eventCount) throw new Error('Archive segment count mismatch');
    for (const row of rows) {
      if (row.seq !== ++eventCount || row.run_id !== undefined && row.run_id !== runId) throw new Error('Archive event identity/sequence mismatch');
      if (!['model.request.started', 'model.request.completed', 'model.request.failed'].includes(row.type)) continue;
      events.push({ runId, seq: row.seq, type: row.type, data: JSON.parse(row.payload_json) });
    }
  }
  if (eventCount !== manifest.summary.lastEventSeq) throw new Error('Incomplete Runtime archive');
  return { schema: 'agentloop.contextArchiveSummary/v1', runId, archive: { sha256, eventCount, archiveBytesRead,
    validation: 'manifest_and_all_event_segments_checksum_identity_sequence_verified' },
    composition: summarizeContextComposition(events),
    boundaries: ['Read-only historical observation; no Run restoration, model request, effect replay or business acceptance.',
      'Archive read bytes are analysis I/O, not Runtime storage/CPU overhead. Missing field measurements remain unknown.'] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [root, key, sha256] = process.argv.slice(2);
  if (!root || !key || !sha256) throw new Error('Usage: node context-archive-summary.mjs ARCHIVE_ROOT MANIFEST_KEY SHA256');
  console.log(JSON.stringify(await summarizeContextArchive({ root, key, sha256 }), null, 2));
}
