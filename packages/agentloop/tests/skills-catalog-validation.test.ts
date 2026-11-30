import { testOwner } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { formatAvailableSkills, formatLoadedSkill } from "../src/skills/skill-context.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { discoverSkillDirectory } from "../src/skills/skill-directory.ts";
import { inspectSkillPackage, removeSkillPackage } from "../src/skills/skill-package.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "agentloop-skills");
const SKILL_DIRECTORY = resolve(ROOT, "skills");
const CUSTOM_SKILL_DIRECTORY = resolve(import.meta.dirname, "..", "..", "..", "apps", "agentloop-app", "custom-skills");
const EXPECTED_BUILTIN_SKILL_NAMES = [
  "build-dashboard",
  "docx",
  "frontend-design",
  "pdf",
  "pptx",
  "research",
  "skill-creator",
  "theme-factory",
  "xlsx",
] as const;
const EXPECTED_CUSTOM_SKILL_NAMES = [
  "api-query",
  "city-carbon-ai-assessment",
  "pdf-image-text-extractor",
  "review-contract",
  "statistical-analysis",
] as const;
const EXPECTED_SKILL_NAMES = [
  ...EXPECTED_BUILTIN_SKILL_NAMES,
  ...EXPECTED_CUSTOM_SKILL_NAMES,
] as const;
const EXPECTED_SKILL_NAMES_BY_CATALOG_ORDER = [...EXPECTED_SKILL_NAMES].sort((left, right) =>
  left.localeCompare(right, "en")
);

test("every checked-in Skill package is discoverable, exact, and progressively disclosed", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-real-skills-"));
  const packageStore = join(workspace, "skill-packages");
  const database = new AppDatabase(":memory:");
  try {
    const builtin = await discoverSkillDirectory(SKILL_DIRECTORY);
    const custom = await discoverSkillDirectory(CUSTOM_SKILL_DIRECTORY);
    assert.deepEqual(builtin.map((entry) => entry.inspection.name), EXPECTED_BUILTIN_SKILL_NAMES);
    assert.deepEqual(custom.map((entry) => entry.inspection.name), EXPECTED_CUSTOM_SKILL_NAMES);
    const discovered = [...builtin, ...custom];

    for (const entry of discovered) {
      const source = await inspectSkillPackage(entry.sourceDirectory);
      assert.deepEqual(entry.inspection, source);
      assert.equal(entry.inspection.entrypointPath, "SKILL.md");
      assert.notEqual(entry.inspection.agentLoop, undefined);
      assert.ok(entry.inspection.fileCount > 0);
      assert.ok(entry.inspection.totalBytes > 0);
      assert.match(entry.inspection.packageHash, /^[0-9a-f]{64}$/);
      assert.ok(entry.inspection.files.includes("SKILL.md"));
    }

    const themeFactory = discovered.find((entry) => entry.inspection.name === "theme-factory");
    assert.notEqual(themeFactory, undefined);
    assert.match(themeFactory!.inspection.instructions, /Persist the choice as HIL/);
    assert.match(themeFactory!.inspection.instructions, /call `request_human_loop`/);
    assert.match(themeFactory!.inspection.instructions, /a sentence in assistant output[^\n]*never a substitute/);
    assert.match(themeFactory!.inspection.instructions, /kind: "selection"/);
    assert.match(themeFactory!.inspection.instructions, /responseSchema\.type: "select"/);
    assert.match(themeFactory!.inspection.instructions, /kind: "confirmation"/);
    assert.match(themeFactory!.inspection.instructions, /responseSchema\.type: "confirm"/);
    assert.match(themeFactory!.inspection.instructions, /resume\.mode: "continue_step"/);
    assert.match(themeFactory!.inspection.instructions, /Do not render “please confirm” as ordinary assistant prose/);

    const pdf = discovered.find((entry) => entry.inspection.name === "pdf");
    assert.notEqual(pdf, undefined);
    assert.ok(pdf!.inspection.files.includes("assets/fonts/NotoSansSC.ttf"));
    assert.ok(pdf!.inspection.files.includes("assets/fonts/OFL.txt"));
    assert.match(pdf!.inspection.instructions, /AGENTLOOP_SKILL_ROOT_PDF/);
    assert.match(pdf!.inspection.instructions, /NotoSansSC\.ttf/);
    assert.doesNotMatch(pdf!.inspection.instructions, /from `fc-list` or a system font path/);

    const owner = testOwner();
    const skills = new SkillService(database, {
      packageStoreRoot: packageStore,
      skillDirectories: [SKILL_DIRECTORY, CUSTOM_SKILL_DIRECTORY],
    });
    const catalog = await skills.refreshSkillDirectory();
    assert.deepEqual(catalog.map((skill) => skill.name), EXPECTED_SKILL_NAMES);

    const available = await skills.listAvailable(owner.user.id);
    assert.deepEqual(available.map((skill) => skill.name), EXPECTED_SKILL_NAMES_BY_CATALOG_ORDER);
    assert.equal(available.every((skill) => skill.sourceKind === "package"), true);

    const installed = await skills.resolveForConversation(owner.user.id);
    assert.deepEqual(installed.map((skill) => skill.name), EXPECTED_SKILL_NAMES_BY_CATALOG_ORDER);
    const catalogContext = formatAvailableSkills(installed);
    for (const skill of installed) {
      const source = discovered.find((entry) => entry.inspection.name === skill.name);
      assert.notEqual(source, undefined);
      assert.equal(skill.instructions, source?.inspection.instructions);
      assert.equal(skill.contentHash, source?.inspection.packageHash);
      assert.equal(skill.package?.packageHash, source?.inspection.packageHash);
      assert.equal(skill.package?.fileCount, source?.inspection.fileCount);
      assert.equal(skill.package?.totalBytes, source?.inspection.totalBytes);
      assert.notEqual(skill.package?.root, source?.sourceDirectory);
      assert.ok(skill.package?.root.startsWith(resolve(await fs.realpath(packageStore), "discovered")));
      assert.equal((await fs.stat(skill.package!.root)).mode & 0o222, 0);
      assert.match(catalogContext, new RegExp(`<name>${skill.name}</name>`));
      assert.doesNotMatch(catalogContext, new RegExp(escapeRegExp(skill.instructions)));

      const loaded = formatLoadedSkill(skill);
      assert.match(loaded, new RegExp(escapeRegExp(skill.instructions)));
      assert.match(loaded, new RegExp(`package_sha256=\"${skill.package!.packageHash}\"`));
      assert.match(loaded, new RegExp(escapeRegExp(`Base directory for this Skill: ${skill.package!.root}`)));
    }
    await skills.assertIntegrity(installed);
  } finally {
    database.close();
    await removeSkillPackage(workspace).catch(() => undefined);
  }
});

test("data-analysis belongs to the multi-runtime custom catalog rather than bundled Skills", async () => {
  const builtin = await discoverSkillDirectory(SKILL_DIRECTORY);
  assert.equal(builtin.some((entry) => entry.inspection.name === "data-analysis"), false);
  await assert.rejects(fs.stat(resolve(SKILL_DIRECTORY, "data-analysis.zip")), { code: "ENOENT" });

  const applicationRoot = resolve(import.meta.dirname, "../../../apps/agentloop-multi-runtime");
  const config = JSON.parse(await fs.readFile(resolve(applicationRoot, "config/skill-directories.json"), "utf8"));
  assert.ok(config.customSkillDirectories.includes("./custom-skills"));
  const customRoot = resolve(applicationRoot, "custom-skills/data-analysis");
  const skill = await inspectSkillPackage(customRoot);
  assert.equal(skill.name, "data-analysis");
  assert.ok(skill.agentLoop);
  assert.ok(skill.files.includes("scripts/data_client.py"));
  assert.ok(skill.files.includes("references/input-contract.md"));
  const entrypoints = await readSkillExecutionManifest(customRoot);
  assert.ok(entrypoints.length > 0);
});

test("theme-factory persists both packaged-theme selection and custom-theme approval as HIL", async () => {
  const themeFactory = await inspectSkillPackage(resolve(SKILL_DIRECTORY, "theme-factory"));

  assert.match(themeFactory.instructions, /Persist the choice as HIL/);
  assert.match(themeFactory.instructions, /call `request_human_loop`/);
  assert.match(themeFactory.instructions, /a sentence in assistant output[^\n]*never a substitute/);
  assert.match(themeFactory.instructions, /kind: "selection"/);
  assert.match(themeFactory.instructions, /responseSchema\.type: "select"/);
  assert.match(themeFactory.instructions, /kind: "confirmation"/);
  assert.match(themeFactory.instructions, /responseSchema\.type: "confirm"/);
  assert.match(themeFactory.instructions, /resume\.mode: "continue_step"/);
  assert.match(themeFactory.instructions, /Do not render “please confirm” as ordinary assistant prose/);
});

test("loaded package Skills show the Runtime path contract before Skill instructions", async () => {
  const source = await inspectSkillPackage(resolve(SKILL_DIRECTORY, "pdf"));
  const loaded = formatLoadedSkill(
    {
      id: "discovered:pdf",
      ownerUserId: "system",
      name: source.name,
      description: source.description,
      instructions: source.instructions,
      version: 1,
      sourceKind: "package",
      contentHash: source.packageHash,
      createdAt: 0,
      updatedAt: 0,
      package: {
        root: resolve(SKILL_DIRECTORY, "pdf"),
        entrypointPath: source.entrypointPath,
        packageHash: source.packageHash,
        fileCount: source.fileCount,
        totalBytes: source.totalBytes,
      },
    },
    {
      executionCwd: () => "@skills/pdf",
      executionRootEnvName: () => "AGENTLOOP_SKILL_ROOT_PDF",
    },
  );
  assert.ok(
    loaded.indexOf("Runtime execution cwd for this Skill:") < loaded.indexOf(source.instructions),
    "Runtime package path contract must precede loaded Skill instructions",
  );
  assert.match(loaded, /set cwd to "@skills\/pdf"/);
  assert.match(loaded, /AGENTLOOP_WORKSPACE_ROOT/);
});

async function inspectCompanyFixture(workspace: string) {
  await fs.mkdir(join(workspace, "scripts"), { recursive: true });
  await fs.writeFile(join(workspace, "scripts/company.py"), "# Fixture entrypoint; loading must not execute it.\n");
  await fs.writeFile(join(workspace, "SKILL.md"), "---\nname: company-query\ndescription: Company registry lookup.\n---\nSearch candidates before showing registration details.\n");
  return inspectSkillPackage(workspace);
}

test("a package execution manifest exposes an action interface without putting command details in Skill prose", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-executor-manifest-"));
  try {
    await fs.writeFile(join(workspace, "agentloop.executors.json"), JSON.stringify({
      schema: "agentloop.skillExecutors/v2",
      executors: [{
        id: "company-query",
        description: "Query a company registry.",
        command: "python3",
        script: "scripts/company.py",
        actions: [{
          effect: "write", replayPolicy: "never", id: "search",
          description: "Find company candidates.",
          inputs: [{ name: "name", description: "A company name or clue.", required: true, schema: { type: "string" }, serialization: "text" }],
          args: ["--action", "search", "--name", "{{name}}"],
          result: "Candidate companies.",
          producesEvidenceKinds: ["source_summary"],
        }],
      }],
    }), "utf8");
    const inspected = await inspectCompanyFixture(workspace);
    const entrypoints = await readSkillExecutionManifest(workspace);
    const loaded = formatLoadedSkill({
      id: "discovered:company-query",
      ownerUserId: "system",
      name: "company-query",
      description: "Company registry lookup.",
      instructions: "Use registry facts and ask for confirmation when identities are ambiguous.",
      version: 1,
      sourceKind: "package",
      contentHash: inspected.packageHash,
      updatedAt: 0,
      package: {
        root: workspace,
        entrypointPath: "SKILL.md",
        packageHash: inspected.packageHash,
        fileCount: inspected.fileCount,
        totalBytes: inspected.totalBytes,
      },
    }, { executionEntrypoints: entrypoints });

    assert.match(loaded, /<skill_execution_entrypoints>/);
    assert.doesNotMatch(loaded, /command="python3"|script="scripts\/company\.py"/);
    assert.doesNotMatch(loaded, /<args>|<input /);
    assert.match(loaded, /<produces_evidence_kinds>source_summary<\/produces_evidence_kinds>/);
    assert.doesNotMatch("Use registry facts and ask for confirmation when identities are ambiguous.", /--action|python3|scripts\//);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("Skill discovery rejects a package whose execution manifest violates its interface limits", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentloop-invalid-executor-manifest-"));
  try {
    const skill = join(root, "broken-manifest");
    await fs.mkdir(skill);
    await fs.writeFile(join(skill, "SKILL.md"), [
      "---",
      "name: broken-manifest",
      "description: A package with an invalid execution manifest",
      "---",
      "",
      "SKILL-BODY",
    ].join("\n"));
    await fs.writeFile(join(skill, "agentloop.executors.json"), JSON.stringify({
      schema: "agentloop.skillExecutors/v2",
      executors: [{
        id: "data-query",
        description: "Read simple data rows.",
        command: "python3",
        script: "scripts/query.py",
        actions: [{
          effect: "write", replayPolicy: "never", id: "query",
          description: "Return a bounded row set.",
          inputs: [],
          args: ["--action", "query"],
          result: "x".repeat(501),
        }],
      }],
    }), "utf8");

    await assert.rejects(
      () => discoverSkillDirectory(root),
      (error: unknown) => error instanceof Error
        && error.message.includes("Invalid agentloop.executors.json")
        && error.message.includes("Skill executor action result must be a non-empty string of at most 500 characters"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("load_skill reads a package execution manifest and tells the model to invoke it directly", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-loader-manifest-"));
  try {
    await fs.writeFile(join(workspace, "agentloop.executors.json"), JSON.stringify({
      schema: "agentloop.skillExecutors/v2",
      executors: [{
        id: "company-query",
        description: "Query a company registry.",
        command: "python3",
        script: "scripts/company.py",
        actions: [{
          effect: "write", replayPolicy: "never", id: "search",
          description: "Find company candidates.",
          inputs: [{ name: "name", description: "A company name.", required: true, schema: { type: "string" }, serialization: "text" }],
          args: ["--action", "search", "--name", "{{name}}"],
          result: "Candidate companies.",
        }],
      }],
    }), "utf8");
    const inspected = await inspectCompanyFixture(workspace);
    const skill = {
      id: "discovered:company-query",
      ownerUserId: "system",
      name: "company-query",
      description: "Company registry lookup.",
      instructions: "Search candidates before showing registration details.",
      version: 1,
      sourceKind: "package" as const,
      contentHash: inspected.packageHash,
      updatedAt: 0,
      package: {
        root: workspace,
        entrypointPath: "SKILL.md",
        packageHash: inspected.packageHash,
        fileCount: inspected.fileCount,
        totalBytes: inspected.totalBytes,
      },
    };
    const loader = createSkillLoader([skill]);
    const loaded = await loader.execute({
      grant: createCapabilityGrant({
        actorUserId: "test-user",
        runId: "test-run",
        depth: 0,
        allowedToolNames: ["load_skill"],
        allowedSkillIds: [skill.id],
      }),
    }, loader.parse({ name: skill.name }));

    assert.doesNotMatch(String(loaded), /command="python3"|script="scripts\/company\.py"/);
    assert.match(String(loaded), /Invoke a declared action using its named Skill tool/);
    assert.match(String(loaded), /Do not list package directories/);
    assert.match(String(loaded), /Read-only Skill reference root:/);
    assert.match(String(loaded), /agentloop\.executors\.json for diagnostics/);
    assert.doesNotMatch(String(loaded), /computer_run_command\.cwd|set cwd|computationInputs|Runtime execution cwd/);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("load_skill reports an invalid manifest as a Skill package error if the package changes after discovery", async () => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-loader-invalid-manifest-"));
  try {
    await fs.writeFile(join(workspace, "agentloop.executors.json"), JSON.stringify({
      schema: "agentloop.skillExecutors/v2",
      executors: [{
        id: "company-query",
        description: "Query a company registry.",
        command: "python3",
        script: "scripts/company.py",
        actions: [{
          effect: "write", replayPolicy: "never", id: "search",
          description: "Find company candidates.",
          inputs: [],
          args: ["--action", "search"],
          result: "Candidate companies.",
        }],
      }],
    }), "utf8");
    const inspected = await inspectCompanyFixture(workspace);
    const validManifest = JSON.parse(await fs.readFile(join(workspace, "agentloop.executors.json"), "utf8"));
    validManifest.executors[0].actions[0].result = "x".repeat(501);
    await fs.writeFile(join(workspace, "agentloop.executors.json"), JSON.stringify(validManifest));
    const skill = {
      id: "discovered:company-query",
      ownerUserId: "system",
      name: "company-query",
      description: "Company registry lookup.",
      instructions: "Search candidates before showing registration details.",
      version: 1,
      sourceKind: "package" as const,
      contentHash: inspected.packageHash,
      updatedAt: 0,
      package: {
        root: workspace,
        entrypointPath: "SKILL.md" as const,
        packageHash: inspected.packageHash,
        fileCount: inspected.fileCount,
        totalBytes: inspected.totalBytes,
      },
    };
    const loader = createSkillLoader([skill]);
    await assert.rejects(
      () => loader.execute({
        grant: createCapabilityGrant({
          actorUserId: "test-user",
          runId: "test-run",
          depth: 0,
          allowedToolNames: ["load_skill"],
          allowedSkillIds: [skill.id],
        }),
      }, loader.parse({ name: skill.name })),
      (error: unknown) => error instanceof Error
        && "code" in error
        && error.code === "SKILL_PACKAGE_INVALID"
        && error.message.includes("Skill execution manifest is invalid")
        && error.message.includes("at most 500 characters"),
    );
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
