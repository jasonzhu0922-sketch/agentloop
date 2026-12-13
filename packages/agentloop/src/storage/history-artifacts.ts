/** References are evidence about a file. Only an archived descriptor is a readable delivery. */
export interface HistoryArtifactRow {
  object_id: string;
  kind: string;
  run_id: string;
  plan_id: string;
  payload: Record<string, any>;
}
export interface HistoryArtifactConflict {
  code: 'invalid_archive' | 'archive_conflict' | 'reference_conflict' | 'ambiguous_id';
  path?: string;
  sha256?: string;
  fields: string[];
  objectIds: string[];
}

// Canonical JSON makes both deduplication and diagnostics independent of SQL/insertion order.
function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}
function differing(rows: HistoryArtifactRow[], fields: string[]): string[] {
  return fields.filter(field => new Set(rows.map(row => canonical(row.payload[field]))).size > 1);
}
function archived(payload: Record<string, any>, runId: string): boolean {
  return payload.runId === runId && ['id', 'path', 'name', 'mimeType', 'storageRef'].every(key => typeof payload[key] === 'string' && payload[key].length > 0)
    && typeof payload.sha256 === 'string' && /^[a-f0-9]{64}$/.test(payload.sha256) && Number.isSafeInteger(payload.bytes) && payload.bytes >= 0
    && ['final', 'process'].includes(payload.role) && typeof payload.previewable === 'boolean'
    && (payload.verification === undefined || (payload.verification !== null && typeof payload.verification === 'object' && (payload.role === 'final'
      ? payload.verification.delivery === 'committed' && payload.verification.result === 'accepted'
      : payload.verification.delivery === 'uncommitted')));
}

export function reconstructHistoryArtifacts(rows: readonly HistoryArtifactRow[], runId: string) {
  const isDescriptor = (row: HistoryArtifactRow) => row.kind === 'artifacts' && row.run_id === runId && row.plan_id === '' && row.payload.storageKind === 'archive';
  const groups = new Map<string, HistoryArtifactRow[]>();
  const references = new Map<string, Record<string, any>>();
  const artifacts: Record<string, any>[] = [], conflicts: HistoryArtifactConflict[] = [];
  const report = (code: HistoryArtifactConflict['code'], items: HistoryArtifactRow[], fields: string[]) => {
    const first = [...items].sort((a,b) => canonical(a.payload).localeCompare(canonical(b.payload)))[0];
    conflicts.push({ code, path: first.payload.path, sha256: first.payload.sha256, fields: [...fields].sort(),
      objectIds: [...new Set(items.map(row => row.object_id))].sort() });
  };
  // Run and Plan queries can return the same SQL entity. Count exact copies
  // once, without letting a same-ID row of another kind/payload win by order.
  const uniqueRows = [...new Map(rows.map(row => [canonical([row.kind, row.object_id, row.run_id, row.plan_id, row.payload]), row])).values()];
  for (const row of uniqueRows) {
    const payload = row.payload;
    if (!isDescriptor(row)) references.set(canonical(payload), payload);
    else if (!archived(payload, runId)) { report('invalid_archive', [row], ['descriptor']); continue; }
    const key = isDescriptor(row) && payload.registration?.status === 'registered'
      ? canonical(['registered', payload.registration.sourceRunId, payload.id, payload.path, payload.sha256])
      : canonical([payload.path ?? payload.storageRef, payload.sha256]);
    const group = groups.get(key) ?? []; group.push(row); groups.set(key, group);
  }
  for (const [, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const descriptors = group.filter(row => isDescriptor(row));
    if (!descriptors.length) continue;
    // Never construct a synthetic descriptor by spreading records. Any disagreement
    // between archive descriptions is explicit and blocks this ambiguous delivery.
    const fields = [...new Set(descriptors.flatMap(row => Object.keys(row.payload)))].sort();
    const disagreement = differing(descriptors, fields);
    if (disagreement.length) { report('archive_conflict', descriptors, disagreement); continue; }
    const descriptor = descriptors[0].payload;
    const refs = group.filter(row => !isDescriptor(row));
    for (const ref of refs) {
      // A receipt's storageRef is a workspace path, never an archive locator.
      const claims = ['runId', 'id', 'bytes', 'role', 'verification'].filter(field => ref.payload[field] !== undefined);
      const mismatch = differing([descriptors[0], ref], claims);
      if (mismatch.length) report('reference_conflict', [descriptors[0], ref], mismatch);
    }
    artifacts.push(descriptor);
  }
  for (const ref of uniqueRows.filter(row => !isDescriptor(row) && row.payload.id)) {
    const matches = uniqueRows.filter(row => isDescriptor(row) && row.payload.id === ref.payload.id);
    for (const match of matches) {
      const mismatch = differing([match, ref], ['path', 'sha256'].filter(field => ref.payload[field] !== undefined));
      if (mismatch.length) report('reference_conflict', [match, ref], mismatch);
    }
  }
  const ids = new Map<string, Record<string, any>[]>();
  for (const artifact of artifacts) { const items = ids.get(artifact.id) ?? []; items.push(artifact); ids.set(artifact.id, items); }
  for (const [id, items] of ids) if (items.length > 1) report('ambiguous_id', uniqueRows.filter(row => isDescriptor(row) && row.payload.id === id), ['id', 'path', 'sha256']);
  return { artifacts, artifactReferences: [...references].sort(([a], [b]) => a.localeCompare(b)).map(([, payload]) => payload),
    artifactConflicts: conflicts.sort((a, b) => canonical(a).localeCompare(canonical(b))) };
}
