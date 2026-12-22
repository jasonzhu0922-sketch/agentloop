export interface RequiredCapabilityReference {
  readonly kind: "skill" | "tool_source" | "tool";
  /** User-requested identity, retained even when absent from the catalog. */
  readonly reference: string;
}

/** Keep proposal indices intact until the resolver has checked each claim. */
export function parseCapabilityReferenceEntries(value: unknown, userInput?: string): RequiredCapabilityReference[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  const references: RequiredCapabilityReference[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined;
    const { kind, reference } = item as Record<string, unknown>;
    if (kind !== "skill" && kind !== "tool_source" && kind !== "tool") return undefined;
    if (typeof reference !== "string" || !reference.trim() || reference.length > 200) return undefined;
    // A model may recognize an unavailable name, but cannot invent a new
    // mandatory resource that the user never named.
    const normalized = reference.trim();
    if (userInput !== undefined && !userInput.includes(normalized)) return undefined;
    references.push({ kind, reference: normalized });
  }
  return references;
}

export function uniqueCapabilityReferences(entries: readonly RequiredCapabilityReference[]): RequiredCapabilityReference[] {
  return [...new Map(entries.map(entry => [`${entry.kind}:${entry.reference}`, entry])).values()];
}

export function parseRequiredCapabilityReferences(value: unknown, userInput?: string): RequiredCapabilityReference[] | undefined {
  const entries = parseCapabilityReferenceEntries(value, userInput);
  return entries && uniqueCapabilityReferences(entries);
}
