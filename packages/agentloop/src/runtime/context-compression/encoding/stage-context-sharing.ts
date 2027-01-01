export interface StageContextCopy {
  readonly primary: readonly string[];
  readonly duplicate: readonly string[];
}

const safe = (path: readonly string[]) => path.length > 0 && path.every(key => !["__proto__", "prototype", "constructor"].includes(key));
const valueAt = (root: Readonly<Record<string, unknown>>, path: readonly string[]): unknown => path.reduce<unknown>((value, key) =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined, root);
const replaceAt = (root: any, path: readonly string[], value: unknown): any => {
  const [key, ...tail] = path;
  const copy = Array.isArray(root) ? [...root] : { ...root };
  copy[key] = tail.length ? replaceAt(root[key], tail, value) : value;
  return copy;
};

/** Phase-owned copy relationships, expressed before rendering. Byte equality
 * is checked, not semantic similarity. Local aliases never merge identity,
 * lineage, rights or versions and cannot target another alias or a descendant
 * of the duplicate. Callers keep primary roots directly visible. */
export function shareStageContextValues(input: Readonly<Record<string, unknown>>, copies: readonly StageContextCopy[]) {
  let view = input, references = 0;
  const primaryRoots = new Set<string>();
  const primaryPaths: string[][] = [];
  for (const copy of copies) {
    if (!safe(copy.primary) || !safe(copy.duplicate)) throw new TypeError("Invalid stage context copy path");
    if (copy.duplicate.every((key, i) => copy.primary[i] === key)) throw new TypeError("Stage context copy would contain its own primary");
    if (primaryPaths.some(path => copy.duplicate.every((key, i) => path[i] === key))) throw new TypeError("Stage context copy would replace a prior primary");
    const primary = valueAt(view, copy.primary), duplicate = valueAt(view, copy.duplicate);
    if (primary === undefined || duplicate === undefined) continue;
    if (primary && typeof primary === "object" && (primary as Record<string, unknown>).schema === "agentloop.assessmentEvidenceReference/v1") continue;
    const serialized = JSON.stringify(primary);
    const reference = { schema: "agentloop.assessmentEvidenceReference/v1", ref: "#/" + copy.primary.map(key => key.replaceAll("~", "~0").replaceAll("/", "~1")).join("/") };
    if (references >= 512 || reference.ref.length > 2048 || serialized.includes("agentloop.assessmentEvidenceReference/v1")) continue;
    if (serialized !== JSON.stringify(duplicate) || serialized.length <= JSON.stringify(reference).length) continue;
    view = replaceAt(view, copy.duplicate, reference);
    primaryPaths.push([...copy.primary]);
    primaryRoots.add(copy.primary[0]); references++;
  }
  return { view, references, primaryRoots: [...primaryRoots] };
}

export const USER_AUTHORITY_COPIES: readonly StageContextCopy[] = ["userAuthority", "currentGoal"].map(root => ({
  primary: [root, "currentUserInput"], duplicate: [root, "originalUserInput"],
}));
