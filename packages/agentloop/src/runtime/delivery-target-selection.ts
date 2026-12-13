import type { WorkProductDeliveryTarget } from "./work-product-semantics.ts";

/** Both IDs are Runtime-owned: a logical delivery and its admitted instances. */
export function deliveryTargetSelectionIds(targets: readonly { readonly targetId: string; readonly deliveryTargetId?: string }[]): string[] {
  return [...new Set(targets.flatMap(target => [target.targetId, target.deliveryTargetId ?? target.targetId]))];
}

/** Resolve an atomic file set, never infer a target from a filename or create instances. */
export function resolveDeliveryTargetFileSet(targets: readonly WorkProductDeliveryTarget[], targetId: string,
  paths: readonly string[]): { target: WorkProductDeliveryTarget; paths: readonly string[] }[] {
  const exact = targets.find(target => target.targetId === targetId);
  if (exact !== undefined) return [{ target: exact, paths }];
  const instances = targets.filter(target => target.deliveryTargetId === targetId);
  if (instances.length === 0) return [];
  // Instance order comes from the admitted Plan; path order is canonical so
  // duplicate receipts and harmless reordering cannot exchange instance IDs.
  const uniquePaths = [...new Set(paths)].sort();
  const complete = uniquePaths.length === paths.length && paths.length === instances.length;
  return instances.map((target, index) => ({ target, paths: complete ? [uniquePaths[index]!] : [] }));
}
