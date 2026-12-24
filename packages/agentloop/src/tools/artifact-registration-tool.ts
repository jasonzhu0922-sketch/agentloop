import { validateSkillInput } from "../skills/skill-input-schema.ts";
import { forbidden } from "../shared/errors.ts";
import type { ArtifactRegistrationService, ArtifactRegistrationFile } from "../runtime/artifact-registration.ts";
import type { RuntimeTool } from "./tool-registry.ts";

// Same-name host extensions must never receive an automatic publication.
const pinnedRegistration = Symbol("pinnedRegistration");
export function supportsPinnedRegistration(tool: RuntimeTool<unknown> | undefined): boolean {
  return !!tool && pinnedRegistration in tool;
}

/** Ownership and workspace come only from the trusted execution grant. */
export function createArtifactRegistrationTool(service: ArtifactRegistrationService, authorize: (owner: string, runId: string) => Promise<{ workspaceRoot: string }>): RuntimeTool<unknown> {
  const inputSchema = { type: "object" as const, additionalProperties: false, required: ["files"], properties: {
    files: { type: "array" as const, minItems: 1, maxItems: 64, items: { type: "object" as const, additionalProperties: false, required: ["path"], properties: {
      path: { type: "string" as const, minLength: 1 }, title: { type: "string" as const, minLength: 1, maxLength: 300 },
    } } },
  } };
  const tool: RuntimeTool<unknown> = {
    builtin: true, name: "register_artifacts", scopeRole: "base", effect: "read", executionMode: "exclusive", replaySafe: true,
    description: "Deliver selected workspace files to the user. Use only for selected files without a matching successful registration receipt, including conversation-only tasks. Atomically saves immutable versions for authorized preview/download/history, independent of task status. Same path/content retries are idempotent. Copy the returned artifactRef when citing this immutable file in assessment; do not author paths, hashes or version IDs for a claim. No targetId, observation, binding or acceptance tool is required. Registration does not approve content or complete the task; retain any required Skill content/render checks. Do not register internal evidence or temporary files unless intended for the user.",
    inputSchema,
    parse(value) { validateSkillInput(value, inputSchema); return value; },
    async execute({ grant, expectedArtifactVersions }, value) {
      const scope = await authorize(grant.actorUserId, grant.runId);
      if (!grant.workspaceRoot || grant.workspaceRoot !== scope.workspaceRoot) throw forbidden("Artifact registration workspace differs from the current Run");
      const artifacts = await service.register({ owner: grant.actorUserId, runId: grant.runId, workspaceRoot: scope.workspaceRoot,
        files: (value as { files: ArtifactRegistrationFile[] }).files,
        ...(expectedArtifactVersions ? { expectedVersions: expectedArtifactVersions } : {}) });
      return { schema: "agentloop.artifactRegistration/v1", artifacts: artifacts.map(artifact => ({ ...artifact,
        access: { runId: grant.runId, artifactId: artifact.id },
      })) };
    },
  };
  return Object.assign(tool, { [pinnedRegistration]: true });
}
