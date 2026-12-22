import { AppError } from "../shared/errors.ts";
import type { RuntimeDeliveryCandidate } from "./contracts.ts";
import { observationHash } from "./observation-identity.ts";
import { artifactMatchesExpectedTarget } from "./tool-progress-policy.ts";
import { deliveryTargetSelectionIds, resolveDeliveryTargetFileSet } from "./delivery-target-selection.ts";
import type { WorkProductObservationState } from "./work-product-observations.ts";
import type { WorkProductDeliveryBinding, WorkProductDeliveryTarget } from "./work-product-semantics.ts";

export interface CandidateDelivery {
  readonly targetId: string;
  readonly artifactRefs: readonly string[];
}

/** Resolve model intent only against committed registration receipts in this leaf.
 * The model selects opaque handles; it never supplies physical identities. */
export function resolveCandidateDeliveries(facts: WorkProductObservationState, targets: readonly WorkProductDeliveryTarget[],
  value: unknown): WorkProductDeliveryBinding[] {
  const reject = (field: string, reason: string): never => { throw new AppError("BAD_REQUEST", `Invalid candidate deliveries at ${field}: ${reason}`, 422,
    { field, reason, candidateDeliveryError: true }); };
  if (!Array.isArray(value) || value.length > 64) return reject("/deliveries", "expected an array of at most 64 target selections");
  const bindings: WorkProductDeliveryBinding[] = [];
  const seenTargets = new Set<string>(), seenRefs = new Set<string>(), seenVersions = new Set<string>();
  for (const [i, entry] of value.entries()) {
    const field = `/deliveries/${i}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).some(key => !["targetId", "artifactRefs"].includes(key))
      || typeof entry.targetId !== "string" || !entry.targetId.length || entry.targetId.length > 128
      || !Array.isArray(entry.artifactRefs) || !entry.artifactRefs.length || entry.artifactRefs.length > 64) return reject(field, "expected {targetId, artifactRefs:[registered handle,...]}");
    if (seenTargets.has(entry.targetId)) return reject(`${field}/targetId`, "duplicate target");
    seenTargets.add(entry.targetId);
    const members = entry.artifactRefs.map((ref: unknown, index: number) => {
      if (typeof ref !== "string" || !ref.length || ref.length > 256 || seenRefs.has(ref)) return reject(`${field}/artifactRefs/${index}`, "invalid or repeated registration handle");
      seenRefs.add(ref);
      // Registration receipts carry both the public artifactRef and a scoped
      // artifact id. Models sometimes echo the latter when filling the
      // artifactRefs field. Resolve either value only against this Run's
      // successful registration receipt, then carry the canonical binding
      // forward so Assessment and publication see one identity.
      const observations = facts.observations.filter(observation => (observation.artifactRef === ref || observation.artifactId === ref)
        && observation.source.toolName === "register_artifacts" && observation.operationStatus === "succeeded");
      const identities = new Set(observations.map(item => JSON.stringify([item.source.runId, item.source.workspaceId,
        item.artifactRef, item.path, item.sha256, item.bytes])));
      if (identities.size > 1) return reject(`${field}/artifactRefs/${index}`, "ambiguous registration id; copy the artifactRef from the matching receipt");
      const observation = observations.at(-1);
      if (!observation || !observation.sha256 || !(observation.bytes! > 0)) return reject(`${field}/artifactRefs/${index}`, "unknown or unavailable registered artifactRef; reuse a registration receipt, do not regenerate files");
      const object = facts.objects.find(object => object.path === observation.path);
      const version = object?.versions.find(version => version.observationIds.includes(observation.id));
      if (!version || version.sha256 !== observation.sha256 || version.bytes !== observation.bytes) return reject(`${field}/artifactRefs/${index}`, "registration identity is incomplete");
      const identity = `${observation.path}\u0000${version.id}`;
      if (seenVersions.has(identity)) return reject(`${field}/artifactRefs/${index}`, "the same artifact version cannot fulfill different delivery instances");
      seenVersions.add(identity);
      return { observation, version };
    });
    if (new Set(members.map(member => member.observation.path)).size !== members.length) return reject(field, "select only one registered version per path for this target");
    const selected = resolveDeliveryTargetFileSet(targets, entry.targetId, members.map(member => member.observation.path));
    if (!selected.length) return reject(`${field}/targetId`, `target is not admitted for this step; select a file target from ${JSON.stringify(deliveryTargetSelectionIds(targets))}`);
    if (selected.some(selection => !selection.paths.length)) return reject(field, "incomplete file collection for the admitted instance count");
    for (const { target, paths } of selected) {
      if (bindings.some(binding => binding.targetId === target.targetId)) return reject(field, "overlapping logical target and instance selections");
      for (const path of paths) {
        if (!artifactMatchesExpectedTarget({ path }, target.kind, target.format)) return reject(field, "file format does not match admitted target");
        const { observation, version } = members.find(member => member.observation.path === path)!;
        const origin = facts.observations.find(item => item.id === version.observationIds[0])!;
        bindings.push({ targetId: target.targetId, deliveryTargetId: target.deliveryTargetId ?? target.targetId, path,
          versionId: version.id, sha256: observation.sha256!, bytes: observation.bytes!, observedByToolCallId: origin.source.toolCallId,
          registrationToolCallId: observation.source.toolCallId, bindingAuthority: "model",
          declarationId: `candidate:${target.targetId}:${observation.id}` });
      }
    }
  }
  return bindings;
}

const version = (file: { path: string; sha256?: string; bytes?: number }) => JSON.stringify([file.path, file.sha256, file.bytes]);

const deliveryActions = {
  register_selected_versions: "File delivery requires immutable registration. Register the selected versions with register_artifacts.",
  select_registered_versions: "Select the intended registered artifactRefs in deliveries. If these do not cover the requested files, register only the missing versions.",
  check_and_register_existing_file: "Check the existing files and register the intended version with register_artifacts.",
  locate_or_produce_file: "No unused compatible registration is available. Locate or produce the missing file and register it before submitting.",
} as const;

/** One classification for the next execution decision and candidate repair.
 * A matching path is an option, never a binding or a completed claim. */
export function remainingFileWork(pending: readonly WorkProductDeliveryTarget[],
  bindings: readonly WorkProductDeliveryBinding[], facts: WorkProductObservationState) {
  if (!pending.length) return [];
  const registered = new Map(facts.observations.filter(o => o.source.toolName === "register_artifacts"
    && o.operationStatus === "succeeded" && o.artifactRef && o.sha256 && o.bytes && o.bytes > 0).map(o => [version(o), o]));
  const used = new Set(bindings.map(version));
  const available = [...registered].filter(([key]) => !used.has(key));
  const current = facts.objects.flatMap(object => {
    const v = object.versions.find(v => v.id === object.currentVersionId);
    if (object.presence !== "present" || !v?.sha256 || !v.bytes) return [];
    const key = version({ path: object.path, sha256: v.sha256, bytes: v.bytes });
    return !registered.has(key) && !used.has(key) ? [{ key, path: object.path }] : [];
  });
  return pending.flatMap(target => {
    const selected = bindings.filter(binding => binding.targetId === target.targetId);
    const unregistered = selected.filter(binding => !registered.has(version(binding)));
    if (selected.length && !unregistered.length) return [];
    const matches = (file: { path: string }) => artifactMatchesExpectedTarget(file, target.kind, target.format);
    const choices = available.filter(([, file]) => matches(file)).map(([key]) => key).sort();
    const files = current.filter(matches).map(file => file.key).sort();
    const action: keyof typeof deliveryActions = unregistered.length ? "register_selected_versions"
      : choices.length ? "select_registered_versions"
      : files.length ? "check_and_register_existing_file" : "locate_or_produce_file";
    return [{ targetId: target.targetId, kind: target.kind, format: target.format, action, choices, files,
      unregistered: unregistered.map(version).sort() }];
  });
}

/** Only a complete claim proves coverage. Compatible files below are choices
 * for repair, never evidence of intent or authority to publish a version. */
export function candidateDeliveryGap(targets: readonly WorkProductDeliveryTarget[], candidate: RuntimeDeliveryCandidate,
  bindings: readonly WorkProductDeliveryBinding[], facts: WorkProductObservationState, requireSelection: boolean) {
  const complete = new Set(candidate.deliveryClaims.flatMap(claim => {
    const members = claim.artifacts ?? (claim.artifact ? [claim.artifact] : []);
    return members.length && members.every(member => member.registrationToolCallId) ? [claim.targetId] : [];
  }));
  const pending = targets.filter(t => !complete.has(t.deliveryTargetId ?? t.targetId));
  if (!pending.length) return;

  const gaps = remainingFileWork(pending, bindings, facts);
  const basis = observationHash({ pending: pending.map(t => t.targetId),
    gaps: gaps.map(({ action, ...facts }) => facts), selections: bindings.map(b => JSON.stringify([b.targetId, version(b)])).sort() });
  const feedback = [
    "Incomplete file delivery.",
    gaps.length ? JSON.stringify(gaps.map(({ targetId, kind, format, action }) => ({ targetId, kind, format, action: deliveryActions[action] })))
      : "Check the selected versions against the committed registration receipts for " + pending.map(t => t.targetId).join(", "),
    ...(requireSelection ? ["A conversational answer cannot replace a required file. Submit the complete selection for all targets together. Reuse successful registrations."] : []),
  ].join("\n");
  return { basis, feedback };
}
