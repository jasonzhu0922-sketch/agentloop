import type { PrivateSkill } from "./skill-service.ts";
import { skillActionToolName } from "../tools/skill-action-tools.ts";
import type { SkillExecutionEntrypoint } from "./skill-execution-manifest.ts";

export interface SkillContextOptions {
  readonly phase?: "planning" | "execution";
  readonly packageRoot?: (skill: PrivateSkill) => string;
  readonly executionCwd?: (skill: PrivateSkill) => string | undefined;
  readonly executionRootEnvName?: (skill: PrivateSkill) => string | undefined;
  readonly executionEntrypoints?: readonly SkillExecutionEntrypoint[];
  readonly invocationMode?: "named-actions" | "mixed";
  readonly allowedActionToolNames?: ReadonlySet<string>;
}

/**
 * Format the stable, low-token Skill catalog shown before a Skill is activated.
 *
 * Adapted from PI and OpenCode's progressive-disclosure contract: discovery
 * exposes identity, description, and location; the complete body is returned
 * only by load_skill.
 */
export function formatAvailableSkills(
  skills: readonly PrivateSkill[],
  options: SkillContextOptions = {},
): string {
  if (skills.length === 0) return "";
  return [
    "Skills provide specialized instructions and workflows for matching tasks.",
    ...(options.phase === "planning"
      ? ["Use this catalog to compose leaf responsibilities and Skill bindings. Planning cannot call load_skill; the bound execution leaf loads the exact body before applying the Skill."]
      : ["Use the active Skill instructions directly. Call load_skill only when a needed Skill is not active."]),
    "The content returned by load_skill is authoritative; do not reconstruct or expand it from the catalog.",
    "Skill roles, source kinds, and artifact kinds describe separate responsibilities. Artifact kinds are alternative supported outputs: none permits work without a file; it does not cancel document or other listed formats. A Skill listing only none needs a separate format producer for file delivery. A mixed workflow can acquire its source and produce its declared artifact in the same leaf.",
    "AgentLoop executionProfiles describe internal Runtime capabilities. local_script uses the command transport internally; load_skill identifies the current callable interface. Use named tools for declared actions; direct scripts require an explicitly admitted script root.",
    "<available_skills>",
    ...skills.flatMap((skill) => [
      "  <skill>",
      `    <id>${escapeXml(skill.id)}</id>`,
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      `    <version>${skill.version}</version>`,
      ...formatAgentLoopCatalog(skill),
      `    <location>${escapeXml(skillLocation(skill, options))}</location>`,
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
}

/** Format the exact authorized Skill body returned by load_skill. */
export function formatLoadedSkill(
  skill: PrivateSkill,
  options: SkillContextOptions = {},
): string {
  const packageRoot = skill.package === undefined
    ? undefined
    : options.packageRoot?.(skill) ?? skill.package.root;
  const executionCwd = skill.package === undefined ? undefined : options.executionCwd?.(skill);
  const executionRootEnvName = skill.package === undefined ? undefined : options.executionRootEnvName?.(skill);
  const entrypoints = (options.executionEntrypoints ?? []).map(entrypoint => ({ ...entrypoint,
    actions: entrypoint.actions.filter(action => options.allowedActionToolNames?.has(skillActionToolName(skill, entrypoint.id, action.id)) !== false),
  })).filter(entrypoint => entrypoint.actions.length > 0);
  const namedOnly = options.invocationMode === "named-actions";
  const hasNativeActions = entrypoints.some(entrypoint => entrypoint.actions.length > 0);
  const metadata = skill.package === undefined
    ? []
    : [
        "",
        `<skill_package${formatSourceAttributes(skill.package.url, skill.package.revision)} package_sha256="${escapeXml(skill.package.packageHash)}" read_only="true" />`,
        ...(executionCwd === undefined ? [] : namedOnly || (hasNativeActions && options.invocationMode === undefined) ? [
          `Read-only Skill reference root: ${executionCwd}/. Use this alias with the file-reading tools for package-relative references.`,
          ...(namedOnly ? ["This package is named-action-only. Invoke its authorized named tools with business inputs; local_script is internal transport. Do not construct command, cwd, script or CLI subcommands for this package."] : []),
        ] : [
          `Runtime execution cwd for this Skill: ${executionCwd}`,
          `The ${executionCwd} token is a Runtime command-root alias, not an operating-system path.`,
          `For read-only Skill reference files, use ${executionCwd}/... paths with computer_read_file, computer_list_directory, computer_find_files, or computer_search_text.`,
          `Use ${executionCwd} only as computer_run_command.cwd. Do not write ${executionCwd}/... into generated scripts, config files, or ordinary command arguments.`,
          `When running package scripts with computer_run_command, set cwd to "${executionCwd}" and pass script paths relative to that Skill root.`,
          "A package script is an executable entrypoint, not a computation input. Never include the script path itself in computationInputs.",
          "For a declared executor action with no evidence_input field, omit computationInputs. External-source actions authenticate their package invocation and evidenceReceipt without pretending that the package script is source data.",
          "If a package script needs task inputs, outputs, workspaces, QA directories, or generated artifacts, pass @workspace/<relative-path> as each direct command argument. Runtime resolves it to this Run's actual workspace root; do not copy an absolute path from context or prose.",
          "Inside a generated script, construct task paths from the server-provided AGENTLOOP_WORKSPACE_ROOT environment variable rather than from its Skill-root cwd.",
          `Do not pass relative writable task paths such as decks/my-deck, out.pptx, renders, or review while cwd is ${executionCwd}; those paths resolve inside the read-only Skill package.`,
        ]),
        ...(executionRootEnvName === undefined || namedOnly ? [] : [
          `Script-readable Skill root environment variable: ${executionRootEnvName}`,
          `Generated scripts that need read-only Skill assets should read process.env.${executionRootEnvName} / os.environ["${executionRootEnvName}"] and join package-relative asset paths from there.`,
        ]),
        ...formatExecutionEntrypoints(skill, entrypoints),
        ...(hasNativeActions && options.invocationMode === "mixed" ? ["Declared actions use their named tools. Direct commands are limited to authorized auxiliary scripts and workspace or visible roots; another package's named-action-only policy still applies."] : []),
        `Base directory for this Skill: ${packageRoot}`,
        `Read-only package directory for this Skill: ${packageRoot}`,
        "Relative paths in this Skill are relative to the Skill root.",
        "Do not edit the installed Skill package; write task sources, work, QA evidence, and artifacts to the task workspace.",
        ...(hasNativeActions ? [
          "For action inputs referring to task files, use @workspace/<relative-path>. Runtime resolves this reference to the Run workspace. Generated scripts can read AGENTLOOP_WORKSPACE_ROOT for task paths.",
          "The complete execution binding is available in the package's agentloop.executors.json for diagnostics; normal action calls need no interface-discovery or confirmation call.",
        ] : []),
      ];
  return [
    `<skill_content id="${escapeXml(skill.id)}" name="${escapeXml(skill.name)}" version="${skill.version}" sha256="${escapeXml(skill.contentHash)}">`,
    `# Skill: ${skill.name}`,
    "",
    ...metadata,
    "",
    "Runtime-authoritative Human-in-the-Loop decisions in the execution context are final user choices for their declared scope. Follow their selected option IDs and identity references exactly; do not reinterpret or replace them. If this Skill needs a different choice, request a new structured Human-in-the-Loop decision.",
    "",
    skill.instructions,
    "</skill_content>",
  ].join("\n");
}

function formatExecutionEntrypoints(skill: PrivateSkill, entrypoints: readonly SkillExecutionEntrypoint[]): string[] {
  if (entrypoints.length === 0) return [];
  return [
    "",
    "<skill_execution_entrypoints>",
    "Invoke a declared action using its named Skill tool below. The next request includes its native parameter schema, field guidance and result description. Runtime binds execution and evidence inputs; do not reconstruct a command. Formal delivery slots bind complete observed file sets after successful execution. Only tools authorized for the current step are callable. Do not list package directories, inspect script source, or run a help command merely to discover how to use it.",
    ...entrypoints.flatMap((entrypoint) => [
      `  <executor id="${escapeXml(entrypoint.id)}">`,
      ...entrypoint.actions.flatMap((action) => [
        `    <action id="${escapeXml(action.id)}" tool="${skillActionToolName(skill, entrypoint.id, action.id)}">`,
        ...(action.producesEvidenceKinds.length === 0
          ? []
          : [`      <produces_evidence_kinds>${escapeXml(action.producesEvidenceKinds.join(","))}</produces_evidence_kinds>`]),
        "    </action>",
      ]),
      "  </executor>",
    ]),
    "</skill_execution_entrypoints>",
  ];
}

function formatSourceAttributes(url: string | undefined, revision: string | undefined): string {
  if (url === undefined || revision === undefined) return "";
  return ` source_url="${escapeXml(url)}" source_revision="${escapeXml(revision)}"`;
}

function skillLocation(skill: PrivateSkill, options: SkillContextOptions): string {
  if (skill.package === undefined) return `private-skill:${skill.id}`;
  const root = options.packageRoot?.(skill) ?? skill.package.root;
  return `${root.replace(/[\\/]+$/, "")}/${skill.package.entrypointPath}`;
}

function formatAgentLoopCatalog(skill: PrivateSkill): string[] {
  const metadata = skill.agentLoop;
  if (metadata === undefined) return [];
  const attributes = [
    `roles="${escapeXml(metadata.roles.join(","))}"`,
    `artifact_kinds="${escapeXml(metadata.artifactKinds.join(","))}"`,
    `source_kinds="${escapeXml(metadata.sourceKinds.join(","))}"`,
    `qa_kinds="${escapeXml(metadata.qaKinds.join(","))}"`,
    ...(metadata.executionProfiles === undefined
      ? []
      : [`execution_profiles="${escapeXml(metadata.executionProfiles.join(","))}"`]),
  ];
  return [
    `    <agentloop ${attributes.join(" ")} />`,
    ...((metadata.requiredSkillNames?.length ?? 0) === 0
      ? []
      : [`    <required_skill_names>${escapeXml(metadata.requiredSkillNames!.join(","))}</required_skill_names>`]),
    ...(metadata.semanticTags === undefined || metadata.semanticTags.length === 0
      ? []
      : [`    <semantic_tags>${escapeXml(metadata.semanticTags.join(","))}</semantic_tags>`]),
    ...(metadata.intentExamples === undefined || metadata.intentExamples.length === 0
      ? []
      : [
          "    <intent_examples>",
          ...metadata.intentExamples.map((example) => `      <example>${escapeXml(example)}</example>`),
          "    </intent_examples>",
        ]),
  ];
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
