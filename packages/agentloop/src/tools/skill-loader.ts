import { builtinToolCapabilities } from "../planning/capability-catalog.ts";
import { AppError, badRequest, notFound } from "../shared/errors.ts";
import { requireRecord, requireString, requireStringArray } from "../shared/validation.ts";
import { formatLoadedSkill } from "../skills/skill-context.ts";
import { readSkillExecutionManifest } from "../skills/skill-execution-manifest.ts";
import { buildSkillReferenceMap } from "../skills/skill-identity.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import type { RuntimeTool } from "./tool-registry.ts";
import { inspectSkillPackage } from "../skills/skill-package.ts";
import { validateSkillInput } from "../skills/skill-input-schema.ts";

export const SKILL_LOADER_TOOL_NAME = "load_skill";

export function skillExecutionCwd(skill: PrivateSkill): string {
  return `@skills/${skill.name}`;
}

export function skillExecutionRootEnvName(skill: Pick<PrivateSkill, "name">): string {
  const normalized = skill.name.replace(/[^A-Za-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").toUpperCase() || "ROOT";
  return `AGENTLOOP_SKILL_ROOT_${normalized}`;
}

export function createSkillLoader(skills: readonly PrivateSkill[]): RuntimeTool<unknown> {
  const byReference = buildSkillReferenceMap(skills);
  const inputSchema = {
    type: "object", additionalProperties: false, required: ["name"], properties: {
      name: { type: "string", minLength: 1, maxLength: 80 },
      retainSkills: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 80 },
        description: "Already-active Skill names or IDs to keep for concurrent composition. Omit or [] to switch, unloading all previous Skill tools after this load commits." },
    },
  };
  return {
    capabilities: builtinToolCapabilities("skill_instruction_load"),
    builtin: true, name: SKILL_LOADER_TOOL_NAME,
    assessmentResult: { kind: "context" },
    effect: "read",
    description: [
      "Load the exact authorized private Skill version bound to the current Plan step.",
      "Use only for a needed inactive Skill. Active instructions already include the authoritative body and package-relative path base.",
      "Successful loading switches the next request to this Skill's tools. Use retainSkills only for other currently active Skills still needed together. Failed loading preserves the current tool set; reload an unloaded Skill to switch back.",
    ].join(" "),
    inputSchema,
    executionMode: "exclusive",
    replaySafe: true,
    loadedSkillIdentity: input => byReference.get((input as { name: string }).name),
    retainedSkillIdentities: input => (input as { retainSkills: string[] }).retainSkills.map((reference, index) => {
      const skill = byReference.get(reference);
      if (skill === undefined) throw badRequest(`Unknown Skill to retain: ${reference}`, {
        code: "invalid_tool_argument", phase: "prepare", path: `/retainSkills/${index}`, keyword: "unknown_skill",
        executionReceipt: { schema: "agentloop.skillLoadExecution/v1", startState: "not_started" },
      });
      return skill;
    }),
    maxResultCharacters: 250_000,
    parse: (value) => {
      validateSkillInput(value, inputSchema);
      const record = requireRecord(value);
      const retainSkills = requireStringArray(record.retainSkills, "retainSkills", 16);
      const retainedIds = retainSkills.map(reference => byReference.get(reference)?.id ?? reference);
      if (new Set(retainedIds).size !== retainedIds.length) throw new AppError("BAD_REQUEST", "retainSkills must not repeat a Skill through different aliases", 400);
      return { name: requireString(record.name, "name", { max: 80 }), retainSkills };
    },
    execute: async (context, value) => {
      if (context.signal?.aborted) throw new AppError("CANCELLED", "Skill loading cancelled", 499);
      const skill = byReference.get((value as { name: string }).name);
      if (skill === undefined) {
        // Recovery hints are scoped to this step's grant. Executor IDs are
        // not Skill aliases, and failed loads must not activate anything.
        const names = skills.filter(item => context.grant.allowedSkillIds.has(item.id))
          .map(item => item.name).sort().slice(0, 16);
        throw new AppError("NOT_FOUND", names.length === 0 ? "Skill not found"
          : `Skill not found. Use an exact Skill name or ID from the current step catalog, not an executor ID. Authorized Skill names: ${JSON.stringify(names)}.`, 404);
      }
      if (!context.grant.allowedSkillIds.has(skill.id)) throw notFound("Skill");
      let executionEntrypoints: Awaited<ReturnType<typeof readSkillExecutionManifest>> = [];
      if (skill.package !== undefined) {
        try {
          const inspected = await inspectSkillPackage(skill.package.root);
          if (inspected.packageHash !== skill.package.packageHash) throw new Error("Skill package identity changed; resolve the current package before loading");
          executionEntrypoints = await readSkillExecutionManifest(skill.package.root);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unknown manifest error";
          throw new AppError(
            "SKILL_PACKAGE_INVALID",
            `Skill execution manifest is invalid: ${message}`,
            422,
            { skillId: skill.id, skillName: skill.name },
          );
        }
      }
      if (context.signal?.aborted) throw new AppError("CANCELLED", "Skill loading cancelled", 499);
      return formatLoadedSkill(skill, {
        executionCwd: skillExecutionCwd,
        executionRootEnvName: skillExecutionRootEnvName,
        executionEntrypoints,
        invocationMode: context.grant.skillExecutionRoots.find(root => root.skillId === skill.id)?.invocationMode,
        allowedActionToolNames: new Set([...context.grant.allowedToolNames].filter(name =>
          context.grant.allowedToolNames.has("computer_run_command") && context.grant.directToolNames?.has(name) !== false)),
      });
    },
  };
}
