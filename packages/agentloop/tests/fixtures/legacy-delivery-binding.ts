// Constructs historical receipts for replay regressions. This tool is retired in production.
import { ComputerExecutor } from "../../src/computer/computer-executor.ts";
import type { CapabilityGrant } from "../../src/runtime/contracts.ts";
import type { WorkProductContext } from "../../src/runtime/work-product-context.ts";
import { artifactMatchesExpectedTarget } from "../../src/runtime/tool-progress-policy.ts";
import { resolveDeliveryTargetFileSet } from "../../src/runtime/delivery-target-selection.ts";
import { validateSkillInput } from "../../src/skills/skill-input-schema.ts";
import { badRequest, forbidden } from "../../src/shared/errors.ts";
import type { RuntimeTool } from "../../src/tools/tool-registry.ts";

export const DELIVERY_BINDING_CAPABILITY = Object.freeze({
  name: "bind_delivery_target", dangerous: false, effect: "read" as const,
  scope: "step" as const, availability: "admitted_artifact_targets" as const,
  description: "Legacy assessment selection only; use register_artifacts to publish user files without target binding. Select the complete file set for an admitted delivery target from current observed path/versionId values. Replaces that target's whole prior set atomically. Does not regenerate files, approve acceptance, or finish the task.",
});

/** Selection of committed identities only: no file creation, new targets, or acceptance. */
export function createDeliveryBindingTool(products: WorkProductContext, scope: CapabilityGrant): RuntimeTool<unknown> {
  const inputSchema = { type: "object" as const, additionalProperties: false, required: ["targetId", "artifacts"], properties: {
    targetId: { type: "string" as const },
    artifacts: { type: "array" as const, minItems: 1, maxItems: 64, items: {
      type: "object" as const, additionalProperties: false, required: ["path", "versionId"], properties: {
        path: { type: "string" as const }, versionId: { type: "string" as const },
      },
    } },
  } };
  const bound = (grant: CapabilityGrant) => grant.actorUserId === scope.actorUserId && grant.runId === scope.runId
    && grant.planId === scope.planId && grant.stepId === scope.stepId;
  return {
    name: DELIVERY_BINDING_CAPABILITY.name, scopeRole: "delivery", effect: DELIVERY_BINDING_CAPABILITY.effect, executionMode: "exclusive", replaySafe: true,
    description: DELIVERY_BINDING_CAPABILITY.description,
    inputSchema, isAvailableInGrant: bound,
    parse: value => { validateSkillInput(value, inputSchema); return value; },
    execute: async ({ grant }, value) => {
      if (!bound(grant)) throw forbidden("Delivery selection is outside the current execution scope");
      const selection = value as { targetId: string; artifacts: { path: string; versionId: string }[] };
      const facts = products.derive();
      const targets = resolveDeliveryTargetFileSet(facts.admittedDeliveryTargets ?? [], selection.targetId, selection.artifacts.map(member => member.path));
      if (!(grant.artifactTargetIds?.includes(selection.targetId) || targets.length > 0 && targets.every(item => grant.artifactTargetIds?.includes(item.target.targetId)))
        || targets.length === 0) throw forbidden("Delivery target is not admitted");
      if (targets.some(target => target.paths.length === 0)) throw badRequest("Select the complete admitted delivery file set");
      if (new Set(selection.artifacts.map(member => member.path)).size !== selection.artifacts.length) throw badRequest("Delivery file set contains duplicate paths");
      const selectedPaths = new Set(selection.artifacts.map(member => member.path));
      const latestSets = new Map<string, readonly string[]>();
      for (const operation of facts.observations.operations) if (operation.status === "succeeded") {
        for (const paths of operation.formalOutputSets ?? []) for (const path of paths) latestSets.set(path, paths);
      }
      for (const path of selectedPaths) if (latestSets.get(path)?.some(member => !selectedPaths.has(member))) {
        throw badRequest("Select every member of the declared formal output slot", { paths: latestSets.get(path) });
      }
      const artifacts = selection.artifacts.map(member => {
        const target = targets.find(target => target.paths.includes(member.path))!.target;
        const object = facts.observations.objects.find(object => object.path === member.path);
        const version = object?.versions.find(version => version.id === member.versionId);
        const origin = facts.observations.observations.find(observation => observation.id === version?.observationIds[0]);
        if (object?.presence !== "present" || object.currentVersionId !== member.versionId
          || !version?.sha256 || (version.bytes ?? 0) <= 0
          || origin?.operationStatus !== "succeeded"
          || !artifactMatchesExpectedTarget({ path: member.path }, target.kind, target.format)) {
          throw badRequest("Select a current successful Runtime-observed file identity; do not regenerate an existing output", {
            path: member.path, requestedVersionId: member.versionId, currentVersionId: object?.currentVersionId,
          });
        }
        return { targetId: selection.targetId, path: member.path, bytes: version.bytes, sha256: version.sha256 };
      });
      // Observation handles are scoped evidence, not a lease on live bytes.
      if (scope.workspaceRoot !== undefined) {
        const executor = new ComputerExecutor(scope.workspaceRoot);
        for (const artifact of artifacts) {
          const live = await executor.inspectFile(artifact.path);
          if (live.sha256 !== artifact.sha256 || live.bytes !== artifact.bytes) throw badRequest("Delivery file changed since observation; observe its current identity before binding", { path: artifact.path });
        }
      }
      return { schema: "agentloop.deliverySelection/v1", outputBindings: artifacts.map(({ targetId, path }) => ({ targetId, path })), outputArtifacts: artifacts };
    },
  };
}
