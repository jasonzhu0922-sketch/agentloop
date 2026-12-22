import { withPlanFixture } from "./fixtures/compiled-plan.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./fixtures/resolver-only-policy.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import type { PlanningDriver, StepAssessor, TaskSpec } from "../src/planning/contracts.ts";
import type { ModelAdapter, ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { copySkillPackage, inspectSkillPackage, removeSkillPackage } from "../src/skills/skill-package.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { AppDatabase } from "../src/storage/database.ts";
import { planningCapabilitiesFromSkills } from "../src/planning/step-execution-binding.ts";
import type { SkillDeclaration } from "../src/skills/skill-declaration.ts";
import { approvingTestAssessor, TEST_MODEL_LIMITS, testOwner } from "./runtime-test-helpers.ts";

test("Host declarations drive planner capabilities only for the exact bound package", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {
    const inspection = await inspectSkillPackage(fixture.sourcePackage);
    const declaration: SkillDeclaration = {
      schema: "agentloop.skillDeclaration/v1",
      identity: { name: inspection.name, description: inspection.description },
      activation: { semanticTags: ["records"], intentExamples: [] },
      workflow: { roles: ["primary_builder", "source_provider"], artifactKinds: ["none"], sourceKinds: ["database"], qaKinds: [], requiredSkills: [] },
      compatibility: {},
    };
    for (const mismatch of ["none", "hash", "identity"] as const) {
      const skills = new SkillService(database, {
        packageStoreRoot: fixture.packageStore,
        skillPackageRoots: [fixture.sourcePackage],
        skillPackageDeclarations: [{ packageRoot: fixture.sourcePackage,
          packageHash: mismatch === "hash" ? "0".repeat(64) : fixture.packageHash,
          declaration: mismatch === "identity" ? { ...declaration, identity: { ...declaration.identity, name: "other-skill" } } : declaration }],
      });
      await skills.syncSkillDirectories();
      const available = await skills.resolveForConversation("owner");
      if (mismatch !== "none") {
        assert.deepEqual(available, []);
        assert.equal(skills.loadDiagnostics()[0]?.code, "SKILL_PACKAGE_INVALID");
        continue;
      }
      assert.deepEqual(available[0]?.agentLoop?.roles, ["primary_builder", "source_provider"]);
      assert.deepEqual(planningCapabilitiesFromSkills(available).map(capability => capability.id),
        []);
      assert.equal(available[0]?.package?.packageHash, fixture.packageHash);
      assert.equal((await inspectSkillPackage(available[0]!.package!.root)).packageHash, fixture.packageHash);
      assert.deepEqual((await inspectSkillPackage(fixture.sourcePackage)).agentLoop?.roles, ["primary_builder"]);
    }
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("Agent Loop discovers from an unlocked directory but executes an immutable Runtime-owned package copy", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    const catalog = await skills.refreshSkillDirectory();
    assert.deepEqual(catalog.map((item) => item.name), ["directory-demo"]);
    assert.equal(catalog[0].packageHash, fixture.packageHash);
    assert.equal(catalog[0].sourceUrl, undefined);
    assert.equal(catalog[0].sourceRevision, undefined);

    const owner = testOwner();
    const stranger = testOwner();
    const ownerSkills = await skills.listAvailable(owner.user.id);
    const strangerSkills = await skills.listAvailable(stranger.user.id);
    assert.equal(ownerSkills.length, 1);
    assert.equal(strangerSkills.length, 1);
    assert.equal(ownerSkills[0].id, "discovered:directory-demo");
    assert.equal(strangerSkills[0].id, "discovered:directory-demo");
    assert.notEqual(ownerSkills[0].package?.root, fixture.sourcePackage);
    assert.equal(ownerSkills[0].package?.root, strangerSkills[0].package?.root);
    assert.ok(ownerSkills[0].package?.root.startsWith(resolve(await fs.realpath(fixture.packageStore), "discovered")));
    assert.equal((await fs.stat(ownerSkills[0].package!.root)).mode & 0o222, 0);
    assert.equal((await fs.stat(resolve(ownerSkills[0].package!.root, "SKILL.md"))).mode & 0o222, 0);
    assert.equal(ownerSkills[0].package?.packageHash, fixture.packageHash);

    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: fixture.root,
      modelFactory: () => new DirectorySkillModel(),
      compiledPlan: () => directoryPlanner(),
      assessorFactory: () => approvingAssessor(),
    });
    const run = await runs.execute(owner.user.id, "apply the discovered workflow");
    assert.equal(run.status, "completed");
    assert.equal(run.output, "directory Skill loaded and followed");
    const plan = (await runs.plan(owner.user.id, run.id)).plan;
    assert.deepEqual(plan.selectedSkillIds, [ownerSkills[0].id]);
    const events = await runs.events(owner.user.id, run.id);
    assert.equal(events.some((event) =>
      event.type === "tool.completed" && event.data.toolName === "load_skill"
    ), true);
    assert.equal(events.some((event) =>
      event.type === "skill.package.verified" && event.data.packageHash === fixture.packageHash
    ), true);
    assert.equal(events.some((event) =>
      event.type === "skill.directory.resolved" && event.data.packageHash === fixture.packageHash
    ), true);
    assert.equal((await inspectSkillPackage(fixture.sourcePackage)).packageHash, fixture.packageHash);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("directory-discovered Skill execution roots are immutable copies, never the authoring source", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    await skills.refreshSkillDirectory();

    const [skill] = await skills.listAvailable(testOwner().user.id);
    assert.notEqual(skill.package?.root, fixture.sourcePackage);
    assert.ok(skill.package?.root.startsWith(resolve(await fs.realpath(fixture.packageStore), "discovered")));
    assert.equal((await inspectSkillPackage(skill.package!.root)).packageHash, fixture.packageHash);
    assert.equal((await fs.stat(skill.package!.root)).mode & 0o222, 0);
    assert.equal((await fs.stat(resolve(skill.package!.root, "SKILL.md"))).mode & 0o222, 0);
    assert.notEqual((await fs.stat(fixture.sourcePackage)).mode & 0o222, 0);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("an explicitly requested discovered Skill remains canonical from intent through execution", async () => {
  const fixture = await createSourceProviderDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    const owner = testOwner();
    let capturedTask: TaskSpec | undefined;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: fixture.root,
      modelFactory: () => new ExplicitDirectorySkillModel(),
      compiledPlan: () => ({
        plan: async (task) => {
          capturedTask = task;
          const skill = task.availableSkills.find((item) => item.name === "directory-demo");
          assert.ok(skill);
          const sourceCapability = task.availableCapabilities?.find((capability) =>
            capability.id === `skill_operation:${encodeURIComponent(skill.id)}:source:read`
          );
          assert.ok(sourceCapability);
          assert.equal(task.responseOnly, undefined);
          assert.equal(task.availableToolNames.includes("load_skill"), true);
          return {
            goal: "Use the explicitly requested discovered Skill",
            selectedSkillIds: [skill.id],
            steps: [{
              id: "use-requested-skill",
              objective: "Load and apply the explicitly requested Skill.",
              dependencies: [],
              skillIds: [skill.id],
              targetIds: ["answer"],
              role: "fact_acquisition",
              requiredCapabilities: [sourceCapability.id],
              evidenceContract: { requiredKinds: ["source_summary"], caveatPolicy: "mark_unverified_facts" },
              successCriteria: [{
                id: "loaded",
                description: "The exact requested Skill body is loaded before answering.",
                source: "planner",
              }],
            }],
          };
        },
      }),
      assessorFactory: () => approvingAssessor(),
    });

    const run = await runs.executeConversation(owner.user.id, "用 directory-demo 查查欧冶工业品有多少人？");

    assert.equal(run.status, "completed");
    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.mode, "execute");
    assert.equal(capturedTask?.canonicalState.intent.turnResolution?.source, "model");
    assert.equal(capturedTask?.canonicalState.intent.understanding.evidence.need, "source_grounded");
    assert.equal(capturedTask?.availableSkills.some((skill) => skill.name === "directory-demo"), true);
    const events = await runs.events(owner.user.id, run.id);
    assert.equal(events.some((event) =>
      event.type === "conversation.turn.resolved"
      && event.data.mode === "execute"
      && event.data.source === "model"
    ), true);
    assert.equal(events.some((event) =>
      event.type === "tool.completed" && event.data.toolName === "load_skill"
    ), true);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("a question about an available Skill remains a tool-free reply with catalog evidence", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database, { packageStoreRoot: fixture.packageStore, skillDirectory: fixture.skillDirectory });
    let responseOnly = false;
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database, skills, workspaceRoot: fixture.root,
      compiledPlan: () => ({ async plan(task) {
        responseOnly = task.responseOnly === true;
        return { goal: "Answer the capability question", selectedSkillIds: [], steps: [{
          id: "answer", objective: "Answer the question", dependencies: [], skillIds: [], role: "deliver",
          targetIds: ["answer"], requiredCapabilities: [],
          successCriteria: [{ id: "answered", description: "Answer the question", source: "planner" }],
        }] };
      } }),
      assessorFactory: () => approvingAssessor(),
      modelFactory: () => ({ limits: TEST_MODEL_LIMITS, async complete(request) {
        if (request.runId.startsWith("conversation-turn:")) return { content: "", finishReason: "tool_calls", toolCalls: [{
          id: "intent", name: "resolve_conversation_turn", arguments: {
            mode: "reply", relation: "new_goal", inputs: [], effectiveGoal: "Answer whether directory-demo is available.",
            catalogNeeds: { skills: true },
            taskIntent: { fileRequests: [], operation: "answer" },
            evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
          },
        }] };
        assert.ok(request.tools.some(tool => tool.name === "read_result"));
        assert.match(request.runtimeContext?.content ?? "", /available_skill_catalog/);
        assert.match(request.runtimeContext?.content ?? "", /directory-demo/);
        return { content: "有 directory-demo 技能。", finishReason: "stop", toolCalls: [] };
      } }),
    });
    const run = await runs.executeConversation(testOwner().user.id, "你有 directory-demo 这个技能吗？");
    assert.equal(run.status, "completed");
    assert.equal(responseOnly, true);
    const events = await runs.events(run.ownerUserId, run.id);
    assert.equal(events.find((event) => event.type === "conversation.turn.resolved")?.data.mode, "reply");
    assert.equal(events.some((event) => event.type === "tool.completed"), false);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("explicit Skill package roots include only the selected package, not its siblings", async () => {
  const fixture = await createDirectoryFixture();
  const sibling = resolve(fixture.skillDirectory, "unselected-sibling");
  await fs.mkdir(sibling, { recursive: true });
  await fs.writeFile(resolve(sibling, "SKILL.md"), [
    "---",
    "name: unselected-sibling",
    "description: Must remain outside the selected catalog.",
    "---",
    "",
    "Do not load this sibling.",
  ].join("\n"));
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillPackageRoots: [fixture.sourcePackage],
    });
    assert.deepEqual(skills.skillPackageRoots, [await fs.realpath(fixture.sourcePackage)]);
    const catalog = await skills.refreshSkillDirectory();
    assert.deepEqual(catalog.map((item) => item.name), ["directory-demo"]);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("discovered Skill references stay canonical across admission, grant, and load_skill", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {

    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    const owner = testOwner();
    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      workspaceRoot: fixture.root,
      modelFactory: () => new DirectorySkillModel(),
      compiledPlan: () => directoryReferencePlanner(),
      assessorFactory: () => approvingAssessor(),
    });

    const run = await runs.execute(owner.user.id, "apply the discovered workflow");

    assert.equal(run.status, "completed");
    const plan = (await runs.plan(owner.user.id, run.id)).plan;
    assert.deepEqual(plan.selectedSkillIds, ["discovered:directory-demo"]);
    assert.deepEqual(plan.steps[0].skillIds, ["discovered:directory-demo"]);
    const events = await runs.events(owner.user.id, run.id);
    const load = events.find(event => event.type === "tool.planned" && event.data.toolName === "load_skill");
    assert.equal(load?.data.runtimeOwned, true);
    assert.equal(load?.data.skillId, "discovered:directory-demo");
    const available = events.find((event) => event.type === "skill.activation.available");
    assert.deepEqual(available?.data.skills, [{
      id: "discovered:directory-demo",
      name: "directory-demo",
      contentHash: fixture.packageHash,
    }]);
    assert.equal(events.some((event) =>
      event.type === "tool.failed"
      && event.data.toolName === "load_skill"
    ), false);
    assert.equal(events.some((event) =>
      event.type === "skill.activated"
      && event.data.skillId === "discovered:directory-demo"
      && event.data.name === "directory-demo"
    ), true);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("a discovered Skill directory supersedes an old same-name private Skill record", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {

    const owner = testOwner();
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    await skills.create(owner.user.id, {
      name: "directory-demo",
      description: "Old private copy",
      instructions: "OLD-PRIVATE-BODY",
    });

    await skills.refreshSkillDirectory();
    const available = await skills.listAvailable(owner.user.id);
    assert.deepEqual(available.map((skill) => skill.id), ["discovered:directory-demo"]);
    assert.notEqual(available[0].package?.root, fixture.sourcePackage);
    assert.ok(available[0].package?.root.startsWith(resolve(await fs.realpath(fixture.packageStore), "discovered")));

    const resolved = await skills.resolveForConversation(owner.user.id);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].id, "discovered:directory-demo");
    assert.match(resolved[0].instructions, /DIRECTORY-SKILL-SECRET-BODY/);
    assert.doesNotMatch(resolved[0].instructions, /OLD-PRIVATE-BODY/);
    await assert.rejects(
      () => skills.create(owner.user.id, {
        name: "directory-demo",
        description: "Duplicate private copy",
        instructions: "DUPLICATE",
      }),
      /A discovered Skill named "directory-demo" already exists/,
    );
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("startup pruning removes legacy directory package records after source deletion", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {

    const owner = testOwner();
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    const inspection = await inspectSkillPackage(fixture.sourcePackage);
    const ownerPackageRoot = resolve(fixture.packageStore, owner.user.id);
    await fs.mkdir(ownerPackageRoot, { recursive: true });
    const copied = await copySkillPackage(inspection, resolve(ownerPackageRoot, randomUUID()));
    const now = Date.now();
    await database.prepare(`
      INSERT INTO skills(
        id, owner_user_id, name, description, instructions, source_kind,
        source_url, source_revision, package_root, entrypoint_path,
        package_hash, package_file_count, package_total_bytes,
        content_hash, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'package', NULL, NULL, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      "legacy-directory-demo",
      owner.user.id,
      copied.name,
      copied.description,
      copied.instructions,
      copied.root,
      copied.entrypointPath,
      copied.packageHash,
      copied.fileCount,
      copied.totalBytes,
      copied.packageHash,
      now,
      now,
    );
    await fs.rm(fixture.sourcePackage, { recursive: true, force: true });
    await skills.refreshSkillDirectory();
    assert.deepEqual((await skills.listAvailable(owner.user.id)).map((skill) => skill.id), ["legacy-directory-demo"]);

    const pruned = await skills.pruneLegacyDirectoryPackageSkills();

    assert.equal(pruned, 1);
    assert.deepEqual(await skills.listAvailable(owner.user.id), []);
    await assert.rejects(() => fs.stat(copied.root), /ENOENT/);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("RunService refreshes the discovered Skill directory before planning a new Run", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {

    const owner = testOwner();
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    await skills.refreshSkillDirectory();
    await fs.writeFile(resolve(fixture.sourcePackage, "SKILL.md"), [
      "---",
      "name: directory-demo",
      "description: Query an internal API catalog for source-grounded API parameter information.",
      "agentloop:",
      "  roles:",
      "    - source_provider",
      "  artifactKinds:",
      "    - none",
      "  sourceKinds:",
      "    - api",
      "  requiredToolCapabilities:",
      "    - fixture.catalog",
      "  qaKinds: []",
      "---",
      "",
      "# Directory Demo",
      "",
      "UPDATED-SOURCE-PROVIDER-BODY",
      "",
    ].join("\n"));

    const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY },
      database,
      skills,
      tools: [{ name: "catalog_probe", description: "Read fixture catalog", effect: "read", executionMode: "parallel", replaySafe: true,
        capabilities: [{ id: "fixture.catalog", category: "lookup", sourceKinds: ["api"], producesEvidenceKinds: ["source_summary"] }],
        source: { id: "fixture-catalog", transport: "api" }, inputSchema: { type: "object" }, parse: value => value,
        execute: async () => ({ records: [], evidenceReceipt: { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } } }) }],
      workspaceRoot: fixture.root,
      modelFactory: () => new RefreshedDirectorySkillModel(),
      compiledPlan: () => refreshedDirectoryPlanner(),
      assessorFactory: () => approvingAssessor(),
    });
    const run = await runs.execute(owner.user.id, "查询宝武集团数据中台中合同备案 API 的参数信息");

    assert.equal(run.status, "completed");
    const plan = (await runs.plan(owner.user.id, run.id)).plan;
    assert.deepEqual(plan.selectedSkillIds, ["discovered:directory-demo"]);
    const selectedEvent = (await runs.events(owner.user.id, run.id)).find((event) =>
      event.type === "planning.skills.role_candidates"
    );
    assert.deepEqual(selectedEvent?.data.skills, [{
      id: "discovered:directory-demo",
      name: "directory-demo",
      role: "source_provider",
      reason: "Low-confidence lexical recall candidate; Planner must decide semantic relevance from the current goal and Skill intent examples.",
    }]);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("an invalid sibling source lock does not prevent a standard Skill package from entering Agent Loop", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {
    await fs.writeFile(resolve(fixture.skillDirectory, "directory-demo.source.json"), JSON.stringify({
      schema: "agentloop.upstreamSkillSource/v1",
      repository: "https://example.com/directory-demo",
      revision: "not-a-commit",
    }));
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    const catalog = await skills.refreshSkillDirectory();
    assert.deepEqual(catalog.map((item) => item.name), ["directory-demo"]);
    assert.equal(catalog[0].sourceUrl, undefined);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("a matching sibling source lock is retained as optional provenance", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {
    const inspection = await inspectSkillPackage(fixture.sourcePackage);
    const instructions = await fs.readFile(resolve(fixture.sourcePackage, "SKILL.md"), "utf8");
    await fs.writeFile(resolve(fixture.skillDirectory, "directory-demo.source.json"), JSON.stringify({
      schema: "agentloop.upstreamSkillSource/v1",
      repository: "https://example.com/directory-demo",
      revision: "a".repeat(40),
      packageHashAlgorithm: "agentloop.skillPackage/v1",
      packageSha256: inspection.packageHash,
      packageFileCount: inspection.fileCount,
      packageTotalBytes: inspection.totalBytes,
      skillMdSha256: createHash("sha256").update(instructions).digest("hex"),
    }));
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
    });
    const [entry] = await skills.refreshSkillDirectory();
    assert.equal(entry.sourceUrl, "https://example.com/directory-demo");
    assert.equal(entry.sourceRevision, "a".repeat(40));
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("an explicit disabled declaration quarantines a directory without changing normal package admission", async () => {
  const fixture = await createDirectoryFixture();
  try {
    const disabled = resolve(fixture.skillDirectory, "restricted-demo");
    await fs.mkdir(disabled);
    await fs.writeFile(resolve(disabled, "SKILL.md"), [
      "---",
      "name: restricted-demo",
      "description: Must not enter the Agent catalog",
      "---",
      "RESTRICTED-BODY",
    ].join("\n"));
    const { discoverSkillDirectory } = await import("../src/skills/skill-directory.ts");
    const beforeDisable = await discoverSkillDirectory(fixture.skillDirectory);
    assert.deepEqual(
      beforeDisable.map((entry) => entry.inspection.name),
      ["directory-demo", "restricted-demo"],
    );
    await fs.writeFile(resolve(fixture.skillDirectory, "restricted-demo.disabled.json"), JSON.stringify({
      schema: "agentloop.disabledSkillSource/v1",
      name: "restricted-demo",
      reason: "license_not_permitted_for_runtime_use",
    }));
    const discovered = await discoverSkillDirectory(fixture.skillDirectory);
    assert.deepEqual(discovered.map((entry) => entry.inspection.name), ["directory-demo"]);
  } finally {
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("invalid Skill package errors include the package directory", async () => {
  const root = await fs.mkdtemp(resolve(tmpdir(), "agentloop-invalid-skill-directory-"));
  try {
    const skillDirectory = resolve(root, "skills");
    const badPackage = resolve(skillDirectory, "broken-demo");
    await fs.mkdir(badPackage, { recursive: true });
    await fs.writeFile(resolve(badPackage, "SKILL.md"), [
      "---",
      "AIGC:",
      "  Label: \"1\"",
      "---",
      "",
      "# Missing required frontmatter",
      "",
    ].join("\n"));

    const { discoverSkillDirectory } = await import("../src/skills/skill-directory.ts");
    const canonicalBadPackage = await fs.realpath(badPackage);
    await assert.rejects(
      () => discoverSkillDirectory(skillDirectory),
      (error: unknown) =>
        error instanceof Error
        && error.message.includes(`Invalid Skill package at ${canonicalBadPackage}`)
        && error.message.includes("frontmatter name"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Skill packages from multiple directories merge into one global catalog", async () => {
  const fixture = await createDirectoryFixture();
  const teamRoot = await fs.mkdtemp(resolve(tmpdir(), "agentloop-skill-directory-team-"));
  const database = new AppDatabase(":memory:");
  try {
    const teamDirectory = resolve(teamRoot, "team-skills");
    const teamPackage = resolve(teamDirectory, "team-demo");
    await fs.mkdir(teamPackage, { recursive: true });
    await fs.writeFile(resolve(teamPackage, "SKILL.md"), [
      "---",
      "name: team-demo",
      "description: A team-provided workflow from its own directory",
      "---",
      "",
      "TEAM-SKILL-BODY",
      "",
    ].join("\n"));
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectories: [fixture.skillDirectory, teamDirectory],
    });
    assert.equal(skills.skillDirectories.length, 2);
    assert.deepEqual(await skills.refreshSkillDirectory().then((catalog) => catalog.map((item) => item.name)), [
      "directory-demo",
      "team-demo",
    ]);

    const owner = testOwner();
    const stranger = testOwner();
    for (const user of [owner.user.id, stranger.user.id]) {
      const available = await skills.listAvailable(user);
      assert.deepEqual(available.map((skill) => skill.name), ["directory-demo", "team-demo"]);
      const byName = new Map(available.map((skill) => [skill.name, skill]));
      assert.notEqual(byName.get("directory-demo")?.package?.root, fixture.sourcePackage);
      assert.notEqual(byName.get("team-demo")?.package?.root, await fs.realpath(teamPackage));
      assert.ok(byName.get("directory-demo")?.package?.root.startsWith(resolve(await fs.realpath(fixture.packageStore), "discovered")));
      assert.ok(byName.get("team-demo")?.package?.root.startsWith(resolve(await fs.realpath(fixture.packageStore), "discovered")));
      assert.match(byName.get("team-demo")!.id, /^discovered:team-demo$/);
    }
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
    await fs.rm(teamRoot, { recursive: true, force: true });
  }
});

test("duplicate Skill names across directories are all excluded and diagnosed", async () => {
  const fixture = await createDirectoryFixture();
  const conflictRoot = await fs.mkdtemp(resolve(tmpdir(), "agentloop-skill-directory-dup-"));
  const database = new AppDatabase(":memory:");
  try {
    const conflictDirectory = resolve(conflictRoot, "other-skills");
    const conflictPackage = resolve(conflictDirectory, "directory-demo");
    await fs.mkdir(conflictPackage, { recursive: true });
    await fs.writeFile(resolve(conflictPackage, "SKILL.md"), [
      "---",
      "name: directory-demo",
      "description: Same name as the built-in demo package",
      "---",
      "",
      "CONFLICTING-BODY",
      "",
    ].join("\n"));
    const unrelated = resolve(conflictDirectory, "unrelated");
    await fs.mkdir(unrelated);
    await fs.writeFile(resolve(unrelated, "SKILL.md"), "---\nname: unrelated\ndescription: Valid unrelated Skill\n---\n\nInstructions.\n");
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectories: [fixture.skillDirectory, conflictDirectory],
    });
    assert.deepEqual((await skills.refreshSkillDirectory()).map(skill => skill.name), ["unrelated"]);
    assert.equal(skills.loadDiagnostics().length, 2);
    assert.ok(skills.loadDiagnostics().every(issue => issue.message.includes("multiple configured directories")));
    assert.deepEqual((await skills.listAvailable("owner")).map(skill => skill.name), ["unrelated"]);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
    await fs.rm(conflictRoot, { recursive: true, force: true });
  }
});

test("repeated identical directories are canonicalized and deduplicated", async () => {
  const fixture = await createDirectoryFixture();
  const database = new AppDatabase(":memory:");
  try {
    const skills = new SkillService(database, {
      packageStoreRoot: fixture.packageStore,
      skillDirectory: fixture.skillDirectory,
      skillDirectories: [fixture.skillDirectory],
    });
    assert.deepEqual(skills.skillDirectories, [await fs.realpath(fixture.skillDirectory)]);
    const catalog = await skills.refreshSkillDirectory();
    assert.deepEqual(catalog.map((item) => item.name), ["directory-demo"]);
  } finally {
    await database.close();
    await removeSkillPackage(fixture.packageStore).catch(() => undefined);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

async function createDirectoryFixture(): Promise<{
  root: string;
  skillDirectory: string;
  sourcePackage: string;
  packageStore: string;
  packageHash: string;
}> {
  const root = await fs.mkdtemp(resolve(tmpdir(), "agentloop-skill-directory-"));
  const skillDirectory = resolve(root, "skills");
  const sourcePackage = resolve(skillDirectory, "directory-demo");
  const packageStore = resolve(root, ".agentloop/skill-packages");
  await fs.mkdir(sourcePackage, { recursive: true });
  const instructions = [
    "---",
    "name: directory-demo",
    "description: A pinned directory-discovery workflow",
    "agentloop:",
    "  roles:",
    "    - primary_builder",
    "  artifactKinds:",
    "    - none",
    "  sourceKinds: []",
    "  qaKinds: []",
    "---",
    "",
    "# Directory Demo",
    "",
    "DIRECTORY-SKILL-SECRET-BODY",
    "",
  ].join("\n");
  await fs.writeFile(resolve(sourcePackage, "SKILL.md"), instructions);
  const inspection = await inspectSkillPackage(sourcePackage);
  return {
    root,
    skillDirectory,
    sourcePackage: inspection.root,
    packageStore,
    packageHash: inspection.packageHash,
  };
}

async function createSourceProviderDirectoryFixture(): Promise<{
  root: string;
  skillDirectory: string;
  sourcePackage: string;
  packageStore: string;
  packageHash: string;
}> {
  const root = await fs.mkdtemp(resolve(tmpdir(), "agentloop-skill-directory-"));
  const skillDirectory = resolve(root, "skills");
  const sourcePackage = resolve(skillDirectory, "directory-demo");
  const packageStore = resolve(root, ".agentloop/skill-packages");
  await fs.mkdir(sourcePackage, { recursive: true });
  const instructions = [
    "---",
    "name: directory-demo",
    "description: Query a database-backed organization headcount source.",
    "agentloop:",
    "  roles:",
    "    - source_provider",
    "  artifactKinds:",
    "    - none",
    "  sourceKinds:",
    "    - database",
    "  qaKinds: []",
    "  producesEvidenceKinds:",
    "    - source_summary",
    "    - explicit_caveats",
    "---",
    "",
    "# Directory Demo",
    "",
    "DIRECTORY-SKILL-SECRET-BODY",
    "",
  ].join("\n");
  await fs.writeFile(resolve(sourcePackage, "SKILL.md"), instructions);
  await fs.writeFile(resolve(sourcePackage, "read.mjs"), 'console.log(JSON.stringify({headcount: 42}));');
  await fs.writeFile(resolve(sourcePackage, "agentloop.executors.json"), JSON.stringify({ schema: "agentloop.skillExecutors/v2", executors: [{
    id: "source", description: "Read fixture records", command: "node", script: "read.mjs", actions: [{ id: "read", description: "Read records",
      inputs: [], args: ["read"], result: "Source records", effect: "read", replayPolicy: "safe", sourceKinds: ["database"], producesEvidenceKinds: ["source_summary", "explicit_caveats"] }] }] }));
  const inspection = await inspectSkillPackage(sourcePackage);
  return {
    root,
    skillDirectory,
    sourcePackage: inspection.root,
    packageStore,
    packageHash: inspection.packageHash,
  };
}

function directoryPlanner(): PlanningDriver {
  return {
    plan: async (task) => {
      assert.equal(task.availableSkills.length, 1);
      const skill = task.availableSkills[0];
      assert.equal(skill.name, "directory-demo");
      assert.match(skill.instructions, /DIRECTORY-SKILL-SECRET-BODY/);
      return {
        goal: "Apply the discovered Skill",
        selectedSkillIds: [skill.id],
        steps: [{
          id: "apply-directory-skill",
          objective: "Load and follow the discovered workflow",
          dependencies: [],
          skillIds: [skill.id],
          requiredCapabilities: [],
          successCriteria: [{
            id: "loaded",
            description: "The exact discovered Skill body is loaded before completion",
            source: "planner",
          }],
        }],
      };
    },
  };
}

function directoryReferencePlanner(): PlanningDriver {
  return {
    plan: async (task) => {
      assert.equal(task.availableSkills.length, 1);
      const skill = task.availableSkills[0];
      assert.equal(skill.id, "discovered:directory-demo");
      assert.equal(skill.name, "directory-demo");
      return {
        goal: "Apply the discovered Skill",
        selectedSkillIds: [skill.name],
        steps: [{
          id: "apply-directory-skill",
          objective: "Load and follow the discovered workflow",
          dependencies: [],
          skillIds: [skill.name],
          requiredCapabilities: [],
          successCriteria: [{
            id: "loaded",
            description: "The exact discovered Skill body is loaded before completion",
            source: "planner",
          }],
        }],
      };
    },
  };
}

function refreshedDirectoryPlanner(): PlanningDriver {
  return {
    plan: async (task) => {
      assert.equal(task.availableSkills.length, 1);
      const skill = task.availableSkills[0];
      const sourceCapability = task.availableCapabilities?.find((capability) =>
        capability.id === "fixture.catalog"
      );
      assert.ok(sourceCapability);
      assert.equal(skill.id, "discovered:directory-demo");
      assert.equal(skill.name, "directory-demo");
      assert.match(skill.instructions, /UPDATED-SOURCE-PROVIDER-BODY/);
      assert.deepEqual(skill.agentLoop, {
        roles: ["source_provider"],
        artifactKinds: ["none"],
        sourceKinds: ["api"],
        qaKinds: [],
        requiredToolCapabilities: ["fixture.catalog"],
      });
      assert.deepEqual(task.selectedSkillRoles, [{
        skillId: skill.id,
        role: "source_provider",
        reason: "Low-confidence lexical recall candidate; Planner must decide semantic relevance from the current goal and Skill intent examples.",
      }]);
      return {
        goal: "Query the internal API catalog",
        selectedSkillRoles: task.selectedSkillRoles,
        selectedSkillIds: [skill.id],
        steps: [{
          id: "query-api-catalog",
          objective: "Load and apply the source-provider Skill to query API parameter information",
          dependencies: [],
          role: "fact_acquisition",
          skillIds: [skill.id],
          requiredCapabilities: [sourceCapability.id],
          evidenceContract: { requiredKinds: ["source_summary"], caveatPolicy: "mark_unverified_facts" },
          successCriteria: [{
            id: "loaded",
            description: "The refreshed discovered Skill body is loaded before completion",
            source: "planner",
          }],
        }],
      };
    },
  };
}

class DirectorySkillModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;
  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    assert.equal(this.calls, 1, "the granted Skill is ready before the first execution request");
    const loaded = request.messages.find((message) =>
      message.role === "tool" && message.name === "load_skill"
    );
    assert.match(loaded?.content ?? "", /active_skill_instructions/);
    assert.doesNotMatch(loaded?.content ?? "", /DIRECTORY-SKILL-SECRET-BODY/);
    assert.match(request.runtimeContext?.content ?? "", /DIRECTORY-SKILL-SECRET-BODY/);
    assert.match(request.runtimeContext?.content ?? "", /Base directory for this Skill:/);
    assert.match(request.runtimeContext?.content ?? "", /skill_package.*package_sha256=/);
    assert.doesNotMatch(request.runtimeContext?.content ?? "", /source_url=/);
    return { content: "directory Skill loaded and followed", finishReason: "stop", toolCalls: [] };
  }
}

class ExplicitDirectorySkillModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private executionCalls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    if (request.runId.startsWith("conversation-turn:")) {
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "explicit-skill",
          name: "resolve_conversation_turn",
          arguments: {
            mode: "execute",
            relation: "new_goal",
            inputs: [],
            effectiveGoal: "Use directory-demo to answer the requested organization headcount.",
            taskIntent: { fileRequests: [], operation: "lookup" },
            evidenceStrategy: "source_grounded",
            userConstraints: [{ op: "add", id: "u1" }], memoryAction: "none", memoryIntents: [],
            requiredCapabilityReferences: [{ kind: "skill", reference: "directory-demo" }],
          },
        }],
      };
    }
    this.executionCalls += 1;
    assert.equal(this.executionCalls, 1, "the granted Skill is ready before the first execution request");
    const loaded = request.messages.find((message) =>
      message.role === "tool" && message.name === "load_skill"
    );
    assert.ok(loaded);
    return {
      content: "directory-demo loaded before answering the headcount request.",
      finishReason: "stop",
      toolCalls: [],
    };
  }
}

class RefreshedDirectorySkillModel implements ModelAdapter {
  readonly limits = TEST_MODEL_LIMITS;
  private calls = 0;

  async complete(request: ModelInvocation): Promise<ModelResponse> {
    this.calls += 1;
    assert.ok(this.calls <= 2, "the refreshed Skill and its registered source are used once");
    const loaded = request.messages.find((message) =>
      message.role === "tool" && message.name === "load_skill"
    );
    assert.match(loaded?.content ?? "", /active_skill_instructions/);
    assert.doesNotMatch(loaded?.content ?? "", /UPDATED-SOURCE-PROVIDER-BODY/);
    assert.match(request.runtimeContext?.content ?? "", /UPDATED-SOURCE-PROVIDER-BODY/);
    if (this.calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "catalog", name: "catalog_probe", arguments: {} }] };
    return { content: "refreshed directory Skill loaded and followed", finishReason: "stop", toolCalls: [] };
  }
}

function approvingAssessor(): StepAssessor {
  return approvingTestAssessor();
}
