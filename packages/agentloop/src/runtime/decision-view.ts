export function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) freeze(item);
  }
  return value;
}

/** Detach the module's read-only projection from live Runtime objects. */
export function decisionView<T>(value: T): T {
  return freeze(structuredClone(value));
}
