import type { UploadedSourceSummary } from "./contracts.ts";

/** Membership comes from run_sources, never timestamps, filename or catalog order. */
export function turnUploadCatalog(sources: readonly UploadedSourceSummary[], runSourceIds: readonly string[]) {
  const current = new Set(runSourceIds);
  return sources.map(source => ({ id: source.id, name: source.originalName, extension: source.extension,
    attachedToThisRun: current.has(source.id), status: source.status,
    chunkCount: source.chunkCount, truncated: source.truncated }));
}

export type TurnUploadCatalog = ReturnType<typeof turnUploadCatalog>;

export function uploadContextInputs(catalog: TurnUploadCatalog) {
  return [false, true].flatMap(current => {
    const value = catalog.filter(source => source.attachedToThisRun === current)
      .map(({ attachedToThisRun, ...file }) => file);
    const key = current ? "currentUserAttachments" : "earlierUploads";
    return value.length ? [{ key, sourceId: "run-uploads:" + key, role: current ? "input" as const : "candidate" as const, value }] : [];
  });
}

export function uploadChoices(catalog: TurnUploadCatalog) {
  return catalog.filter(source => source.status === "ready").map(source => source.id);
}

export function uploadChoiceSchema(ids: readonly string[], description: string) {
  return { type: "array", description, items: { type: "string", enum: ids }, maxItems: ids.length };
}

export function validUploadChoice(value: unknown, ids: readonly string[]): value is string[] {
  return Array.isArray(value) && new Set(value).size === value.length && value.every(id => ids.includes(id));
}

/** A submission is the default referent. Only overriding it with history
 * needs provenance. The resolver owns meaning; Runtime verifies the quote. */
export function resolveTurnUploads(catalog: TurnUploadCatalog, input: {
  uploadIds: unknown; priorInputQuote: unknown; userTexts: readonly string[];
  inputMode: string; usesSources: boolean;
  refreshSourceUploadIds?: readonly string[];
}) {
  const current = catalog.filter(file => file.attachedToThisRun && file.status === "ready").map(file => file.id);
  const priorWork = input.inputMode === "prior_result" || input.inputMode === "prior_artifact";
  // Refreshing the same source preserves its selected inputs. A replacement
  // selection or a new submission takes precedence over the inherited inputs.
  const selected = input.uploadIds;
  const refreshingBoundSources = input.inputMode === "refresh_sources" && input.usesSources
    && !catalog.some(file => file.attachedToThisRun) && input.refreshSourceUploadIds?.length
    && (selected == null || (Array.isArray(selected) && selected.length === 0));
  const ids = refreshingBoundSources ? input.refreshSourceUploadIds
    : selected ?? (input.usesSources && !priorWork ? current : []);
  if (!validUploadChoice(ids, uploadChoices(catalog))) {
    return { error: "Select distinct ready upload IDs from currentUserAttachments or earlierUploads.", field: "uploadIds" } as const;
  }
  const usesHistory = priorWork || ids.some(id => !current.includes(id));
  if (current.length ? !usesHistory : !priorWork || !ids.length) return { ids };
  const quote = typeof input.priorInputQuote === "string" ? input.priorInputQuote.trim() : "";
  if (!quote || !input.userTexts.some(text => text.includes(quote))) return {
    field: "priorInputQuote",
    error: "For uploads alone choose inputMode=none. To also use earlier work, quote the user's reference to that input.",
  } as const;
  return { ids, priorInputQuote: quote };
}
