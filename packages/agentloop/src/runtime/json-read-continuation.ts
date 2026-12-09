/** JSON source navigation is transport metadata, never an extra read grant.
 * A resume stack contains selectors for the same pinned file only. */
export interface JsonSourceQuery {
  readonly pointer: string;
  readonly itemOffset?: number;
  readonly itemCount?: number;
  readonly propertyOffset?: number;
  readonly propertyCount?: number;
  readonly characterOffset?: number;
  readonly characterCount?: number;
}

export function jsonSourceRead(path: string, sha256: string, query: JsonSourceQuery, resume: readonly JsonSourceQuery[] = []) {
  return { name: "computer_read_file", arguments: { path, expectedSha256: sha256,
    select: { kind: "json", queries: [query], ...(resume.length ? { resume } : {}) } } };
}

/** Choose the first unread value, then return to its siblings and source page.
 * The reader materializes only that selection; no tool is executed here. */
export function omittedJsonSourceRead(file: Record<string, any>, query: Record<string, any>) {
  if (typeof file.path !== "string" || typeof file.sha256 !== "string") return undefined;
  const pointer = query.sourcePointer ?? query.pointer;
  if (typeof pointer !== "string" || !Object.hasOwn(query, "value")) return undefined;
  const value = query.value;
  const resume: JsonSourceQuery[] = [...(query.resumeQueries ?? [])];
  const child = (part: string) => pointer + "/" + part.replace(/~/gu, "~0").replace(/\//gu, "~1");
  const select = (pointer: string, value: unknown): JsonSourceQuery => typeof value === "string"
    ? { pointer, characterOffset: query.characterOffset ?? 0, characterCount: 1024 }
    : value !== null && typeof value === "object" && !Array.isArray(value)
      ? { pointer, propertyOffset: 0, propertyCount: 16 }
      : { pointer, ...(Array.isArray(value) ? { itemOffset: 0, itemCount: 1 } : {}) };
  if (Array.isArray(value) && value.length) {
    const offset = query.offset ?? 0;
    if (offset + 1 < query.totalItems) resume.unshift({ pointer, itemOffset: offset + 1, itemCount: query.limit ?? 50 });
    return jsonSourceRead(file.path, file.sha256, select(child(String(offset)), value[0]), resume);
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (!keys.length) return undefined;
    const offset = query.selectionKind === "properties" ? query.offset ?? 0 : 0;
    const total = query.selectionKind === "properties" ? query.totalItems : keys.length;
    if (offset + 1 < total) resume.unshift({ pointer, propertyOffset: offset + 1, propertyCount: 16 });
    return jsonSourceRead(file.path, file.sha256, select(child(keys[0]!), value[keys[0]!]), resume);
  }
  return jsonSourceRead(file.path, file.sha256, select(pointer, value), resume);
}

/** Shared by immediate and historical model projections. Source pagination
 * remains explicit; the primary nextRead must first repair omitted content. */
export function projectJsonQueryNavigation(file: Record<string, any>, query: Record<string, any>, omitted: boolean) {
  const next = omitted ? omittedJsonSourceRead(file, query) : undefined;
  return { ...query, ...(next === undefined ? {} : { nextRead: next,
    sourceNextRead: query.sourceNextRead ?? query.nextRead ?? null,
    continuation: { ...query.continuation, source: { ...query.continuation?.source,
      toolName: "computer_read_file", exactVersion: file.sha256,
      nextRead: next, paginationNextRead: query.sourceNextRead ?? query.nextRead ?? null, calls: [next] } } }),
    complete: omitted ? false : query.complete,
    sourceComplete: query.sourceComplete ?? query.complete === true,
    valueOmitted: omitted || query.valueOmitted === true,
  };
}
