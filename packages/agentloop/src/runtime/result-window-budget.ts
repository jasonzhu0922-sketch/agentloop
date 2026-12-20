/** Allocate one tier of already selected, authorized inputs. Costs are in
 * the caller's units. Only the allocation order changes, never source order.
 * Reserve minima, then prefer complete distinct content before another copy.
 * A content key only affects ordering. Each source pays for its own bytes. */
export function resultWindowBudgets(costs: readonly number[], budget: number, minimum?: readonly number[],
  contentKeys?: readonly (string | undefined)[]): number[] {
  const limit = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0;
  const out = costs.map((cost, i) => Math.min(cost, minimum?.[i] ?? 0));
  const reserved = out.reduce((sum, n) => sum + n, 0);
  if (reserved > limit) out.fill(0);
  let remaining = limit - (reserved > limit ? 0 : reserved);
  const seen = new Set<string>();
  const order = costs.map((cost, index) => {
    const key = contentKeys?.[index];
    const duplicate = key !== undefined && seen.has(key);
    if (key !== undefined) seen.add(key);
    return { index, need: cost - out[index], duplicate };
  }).sort((a, b) => Number(a.duplicate) - Number(b.duplicate) || a.need - b.need || a.index - b.index);
  const partial: number[] = [];
  for (const { index, need } of order) {
    if (need > remaining) { partial.push(index); continue; }
    out[index] += need;
    remaining -= need;
  }
  for (const [position, index] of partial.entries()) {
    const take = Math.ceil(remaining / (partial.length - position));
    out[index] += take;
    remaining -= take;
  }
  return out;
}

/** Never divide a surrogate pair or retain an unbounded backing string. */
export function resultPrefix(content: string, end: number): string {
  if (end >= content.length) return content;
  if (end > 0 && content.charCodeAt(end - 1) >= 0xd800 && content.charCodeAt(end - 1) <= 0xdbff
    && content.charCodeAt(end) >= 0xdc00 && content.charCodeAt(end) <= 0xdfff) end--;
  return structuredClone(content.slice(0, end));
}
