import type { UploadedSourceSummary } from "./contracts.ts";

/** Membership comes from run_sources, never timestamps, filename or catalog order. */
export function turnUploadCatalog(sources: readonly UploadedSourceSummary[], runSourceIds: readonly string[]) {
  const current = new Set(runSourceIds);
  return sources.map(source => ({ id: source.id, name: source.originalName, extension: source.extension,
    attachedToThisRun: current.has(source.id), ...(source.sha256 && { sha256: source.sha256 }), status: source.status,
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
