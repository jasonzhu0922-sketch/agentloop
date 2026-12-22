import { promises as fs } from 'node:fs';
import { join, resolve, dirname, relative, basename, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
async function* files(root) {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.name.endsWith('.json') && basename(dirname(path)) === 'snapshots') yield path;
  }
}
/** Export exact user inputs and source bytes; old assistant outputs are not an oracle. */
export async function prepareFixture({ archiveRoot, runPrefix, output }) {
  if (!/^[a-f0-9-]{8,36}$/i.test(runPrefix)) throw new Error('run prefix must contain at least eight UUID characters');
  const latest = new Map();
  for await (const path of files(archiveRoot)) {
    const x = JSON.parse(await fs.readFile(path, 'utf8'));
    if (x.schema !== 'agentloop.runtimeArchiveSnapshot/v1' && !x.summary?.run) continue;
    const run = x.summary.run, old = latest.get(run.id);
    if (!old || x.summary.lastEventSeq > old.summary.lastEventSeq) latest.set(run.id, x);
  }
  const matches = [...latest.values()].filter(x => x.summary.run.id.startsWith(runPrefix));
  if (matches.length !== 1) throw new Error(`Expected one original Run for ${runPrefix}; found ${matches.length}`);
  const target = matches[0].summary.run;
  const ordered = [...latest.values()].filter(x => x.summary.run.conversation_id === target.conversation_id && x.summary.run.owner_user_id === target.owner_user_id)
    .sort((a, b) => a.summary.run.created_at - b.summary.run.created_at || a.summary.run.id.localeCompare(b.summary.run.id));
  if (!target.id.startsWith('f1065c4e') || ordered.length !== 19 || ordered.at(-1).summary.run.id !== target.id) throw new Error('This acceptance scenario requires the exact 19-turn conversation ending with f1065c4e');
  const root = resolve(output);
  await fs.mkdir(join(root, 'attachments'), { recursive: true, mode: 0o700 });
  const turns = [];
  for (const [i, x] of ordered.entries()) {
    const attachments = [];
    for (const source of x.tables.sources ?? []) {
      const bytes = await fs.readFile(source.storage_path);
      if (sha256(bytes) !== source.sha256 || bytes.length !== source.byte_size) throw new Error(`Original attachment integrity mismatch: ${source.id}`);
      const file = join('attachments', `${source.id}-${basename(source.original_name)}`);
      await fs.writeFile(join(root, file), bytes, { mode: 0o600 });
      attachments.push({ file, originalName: source.original_name, mediaType: source.mime_type, sha256: source.sha256, bytes: bytes.length });
    }
    turns.push({ turn: i + 1, originalRunId: x.summary.run.id, input: x.summary.run.input, attachments });
  }
  const fixture = { schema: 'agentloop.conversationReplayFixture/v1', scenario: 'f1065c4e-19-turns', originalConversationId: target.conversation_id,
    requestedModelKey: target.model_key, turns };
  await fs.writeFile(join(root, 'fixture.json'), JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600 });
  return join(root, 'fixture.json');
}
export async function loadFixture(path) {
  const fixturePath = resolve(path), fixture = JSON.parse(await fs.readFile(fixturePath, 'utf8'));
  if (fixture.schema !== 'agentloop.conversationReplayFixture/v1' || fixture.scenario !== 'f1065c4e-19-turns' || fixture.turns?.length !== 19) throw new Error('Invalid 19-turn fixture');
  for (const [i, turn] of fixture.turns.entries()) {
    if (turn.turn !== i + 1 || typeof turn.input !== 'string' || !turn.input || !Array.isArray(turn.attachments)) throw new Error(`Invalid fixture turn ${i + 1}`);
    for (const attachment of turn.attachments) {
      if (isAbsolute(attachment.file) || relative(dirname(fixturePath), resolve(dirname(fixturePath), attachment.file)).startsWith('..')) throw new Error('Attachment must remain inside exported fixture');
      const bytes = await fs.readFile(resolve(dirname(fixturePath), attachment.file));
      if (sha256(bytes) !== attachment.sha256 || bytes.length !== attachment.bytes) throw new Error(`Fixture attachment changed: ${attachment.originalName}`);
    }
  }
  return { fixture, fixturePath, fingerprint: sha256(JSON.stringify(fixture)) };
}
