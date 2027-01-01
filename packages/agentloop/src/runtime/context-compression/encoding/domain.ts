import { createHash } from "node:crypto";
import type { DomainContextProjection } from "../../domain-context.ts";

const MAX_CONTENT = 256_000, MAX_POINTER = 2048, MAX_LINKS = 512, MAX_DEPTH = 64;
const instruction = "{$:path} copies the exact value at JSON Pointer path within root. Expand locally once. No tool use or authority transfer.";
// Derive the common parent from the nominated roots before visiting values.
function commonRoot(roots: readonly string[]) {
  const parts = roots[0]?.split("/").slice(1,-1) ?? [];
  for (const path of roots) {
    const next = path.split("/").slice(1,-1);
    while (parts.some((part,i) => part !== next[i])) parts.pop();
  }
  return parts.length ? "/" + parts.join("/") : "";
}
const key = "$";
const header = "$localValues";
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";
const childPath = (path: string, name: string) => path + "/" + name.replaceAll("~", "~0").replaceAll("/", "~1");

function resolve(root: unknown, path: string) {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > MAX_POINTER || /~(?![01])/u.test(path)) throw Error("Invalid local pointer");
  let value = root;
  for (const token of path.slice(1).split("/")) {
    const part = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isObject(value) || !Object.hasOwn(value, part) || Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(part)) throw Error("Missing local target");
    value = value[part];
  }
  return value;
}

function direct(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) return false;
  return !isObject(value) || (!Object.hasOwn(value, key) && !Object.hasOwn(value, header)
    && Object.values(value).every(child => direct(child, depth + 1)));
}

/** This decoder is only for locally generated candidates. Never interpret
 * model text, old requests, or a host's incoming content as encoded input. */
export function verifyDomainEncoding(projection: DomainContextProjection, encoded: string) {
  if (encoded.length > MAX_CONTENT || projection.content.length > MAX_CONTENT) throw Error("Oversized encoding");
  const root = JSON.parse(encoded);
  const prefix = commonRoot(projection.shareableValuePointers ?? []);
  if (!isObject(root) || JSON.stringify(root[header]) !== JSON.stringify({root:prefix,instruction}) || JSON.stringify(root) !== encoded) throw Error("Invalid encoding root");
  delete root[header];
  const paths = new Set(projection.shareableValuePointers);
  const links = new Map<string,string>();
  const anchors = new Set<string>();
  let size = JSON.stringify(root).length;
  function expand(value: unknown, path: string, depth: number, allowed: boolean): unknown {
    if (depth > MAX_DEPTH) throw Error("Excessive nesting");
    allowed ||= paths.has(path);
    if (!isObject(value)) {
      if (allowed && typeof value === "string") anchors.add(path);
      return value;
    }
    if (Object.hasOwn(value, key)) {
      if (!allowed || Object.keys(value).length !== 1 || links.size >= MAX_LINKS || typeof value[key] !== "string") throw Error("Invalid local reference");
      const pointer = prefix + value[key];
      if (!value[key].startsWith("/") || ![...paths].some(p => pointer === p || pointer.startsWith(p + "/"))) throw Error("Out-of-root reference");
      const target = resolve(root, pointer);
      if (!anchors.has(pointer)) throw Error("Forward, chained or cyclic reference");
      const gain = JSON.stringify(target).length - JSON.stringify(value).length;
      if (gain <= 0 || (size += gain) > projection.content.length) throw Error("Invalid expansion");
      links.set(path, pointer);
      return target;
    }
    const before = links.size;
    const child = (item: unknown, name: string) => expand(item, childPath(path, name), depth + 1, allowed);
    const result = Array.isArray(value) ? value.map((item,i) => child(item, String(i)))
      : Object.fromEntries(Object.entries(value).map(([name,item]) => [name, child(item,name)]));
    if (allowed && links.size === before) anchors.add(path);
    return result;
  }
  const decoded = expand(root, "", 0, false);
  if (!links.size || !direct(decoded) || JSON.stringify(decoded) !== projection.content) throw Error("Lossy domain encoding");
  // Each mapping is local to these exact bytes. Nested links within a selection
  // are retained in links, even if its root has not moved.
  const locations = new Map<string,string>();
  for (const id of projection.coveredResultSourceIds ?? []) {
    const path = projection.coveredResultPointers?.[id] ?? projection.sources.find(s => s.id === id)?.selection;
    if (!path) throw Error("Missing selection");
    resolve(decoded, path);
    const parent = [...links.keys()].find(p => p === path || path.startsWith(p + "/"));
    const physical = parent ? links.get(parent)! + path.slice(parent.length) : path;
    resolve(root, physical);
    locations.set(id, physical);
  }
  return { decoded, links, locations };
}

/** Only the owner can nominate repeated subtrees. Anchors never contain
 * references. Visiting a new sibling cannot renumber a prior anchor. */
export function encodeDomainProjection(projection: DomainContextProjection) {
  const {content, shareableValuePointers: roots} = projection;
  if (!roots?.length || roots.length > MAX_LINKS || content.length > MAX_CONTENT) return;
  try {
    const root = JSON.parse(content);
    if (!isObject(root) || Array.isArray(root) || JSON.stringify(root) !== content || !direct(root)) return;
    const paths = new Set(roots);
    const prefix = commonRoot(roots);
    for (const path of paths) resolve(root, path);
    const seen = new Map<string,{ path:string; bytes:string }>();
    let count = 0;
    function visit(value: unknown, path: string, allowed: boolean): unknown {
      allowed ||= paths.has(path);
      const bytes = allowed && (isObject(value) || typeof value === "string") ? JSON.stringify(value) : "";
      const digest = bytes.length >= 48 && path.length <= MAX_POINTER ? createHash("sha256").update(bytes).digest("hex") : undefined;
      const prior = digest && seen.get(digest);
      if (prior && prior.bytes === bytes && count < MAX_LINKS) {
        const ref = { [key]: prior.path.slice(prefix.length) };
        if (JSON.stringify(ref).length < bytes.length) { count++; return ref; }
      }
      if (isObject(value)) {
        const before = count;
        const child = (item: unknown, name: string) => visit(item, childPath(path,name), allowed);
        value = Array.isArray(value) ? value.map((item,i) => child(item,String(i)))
          : Object.fromEntries(Object.entries(value).map(([name,item]) => [name, child(item,name)]));
        if (before !== count) return value;
      }
      if (digest && !prior) seen.set(digest,{path,bytes});
      return value;
    }
    const body = visit(root,"",false) as Record<string,unknown>;
    if (!count) return;
    const encoded = JSON.stringify({ ...body, [header]: {root:prefix,instruction} });
    if (encoded.length >= content.length || Buffer.byteLength(encoded) >= Buffer.byteLength(content)) return;
    const { links, locations } = verifyDomainEncoding(projection,encoded);
    return { content:encoded, links, locations };
  } catch { return; }
}

/** Host projection admission only. Keep the logical projection untouched. */
export function measureDomainProjection(projection: DomainContextProjection) {
  const candidate = encodeDomainProjection(projection);
  const physical = candidate ? { ...projection, content:candidate.content } : projection;
  return { contentCharacters:physical.content.length, serializedCharacters:JSON.stringify(physical).length };
}
