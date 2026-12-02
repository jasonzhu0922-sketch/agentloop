import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CanonicalRunStateRepository, PlanRepository, type ModelAdapter } from "@zhujun/agentloop";
import { LocalRuntimeFactory } from "@zhujun/agentloop-local-runtime/host";
import { modelPort } from "./fixtures/models.ts";

test("Factory records file facts and persists unavailable Skill checks without browser QA", async t => {
  const root = await mkdtemp(join(tmpdir(), "local-evaluation-contract-"));
  const skills = join(root, "skills"); await mkdir(skills);
  const goal = "Generate summary.csv and report.html containing the value 42.";
  const deliverables = [
    { targetId: "csv", purpose: "CSV", expectedArtifactCount: 1, action: "create", kind: "spreadsheet", format: "csv", surface: "workspace_artifact" },
    { targetId: "html", purpose: "HTML", expectedArtifactCount: 1, action: "create", kind: "html", format: "html", surface: "workspace_artifact" },
  ];
  let wrote = false, sawCapabilities = false;
  const model: ModelAdapter = { limits: { contextWindowTokens: 128_000, maxOutputTokens: 8192 }, async complete(input) {
    const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: name, name, arguments: args }] });
    if (input.tools.some(tool => tool.name === "resolve_conversation_turn")) return call("resolve_conversation_turn", {
      mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
      evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [],
      memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
      taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true, deliverables },
    });
    if (input.tools.some(tool => tool.name === "submit_outcome_plan")) {
      assert.doesNotMatch(input.runtimeContext!.content, /playwright\.(?:html|browser)/);
      assert.match(input.runtimeContext!.content, /kernel.file/);
      sawCapabilities = true;
      return call("submit_outcome_plan", { schema: "agentloop.outcomePlan/v2", goal, shape: "single_leaf", selectedSkillRoles: [], roundScope: null,
        leaves: [{ id: "produce", objective: goal, requiredFacts: [], dependsOn: [], role: "produce", skillIds: [],
          requiredCapabilities: ["workspace_artifact_write", "artifact_acceptance"], sourceConstraint: null, targetIds: ["csv", "html"],
          evidenceContract: { requiredKinds: ["artifact_path", "artifact_non_empty"], caveatPolicy: "none" },
          resultRequirements: [{ id: "render", description: "Browser rendering", targetIds: ["html"], checks: ["rendered_open"], blocking: false,
            basis: { kind: "execution_method", targetIds: ["html"], rationale: "Browser check scope is explicit in this controlled fixture." } }],
        }] });
    }
    const assessment = input.tools.find(tool => tool.name === "submit_assessment");
    if (assessment) {
      const schema = assessment.inputSchema as any;
      return call("submit_assessment", { criteria: schema.properties.criteria.items.properties.criterionId.enum.map((criterionId: string) => ({
        criterionId, satisfied: criterionId !== "result_requirement:html:render",
        rationale: criterionId === "result_requirement:html:render"
          ? "Browser rendering has not been checked; the available file can be reviewed."
          : "Controlled content contains 42; Runtime independently evaluates observable checks.",
        evidenceRefs: ["candidateOutput"], contractCheck: { status: "valid", rationale: "Admitted output scope" },
      })), skills: [], claimDependencies: [], concernResolutions: [], feedback: "", failedBoundary: null });
    }
    if (!wrote) { wrote = true; return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "write-csv", name: "computer_write_file", arguments: { path: "summary.csv", content: "value\n42\n", deliveryTargetId: "csv" } },
      { id: "write-html", name: "computer_write_file", arguments: { path: "report.html", content: "<!doctype html><html><head><title>42</title></head><body><h1>42</h1></body></html>", deliveryTargetId: "html" } },
    ] }; }
    return { content: "summary.csv and report.html contain 42.", finishReason: "stop", toolCalls: [] };
  } };
  const definition = { id: "local", displayName: "Local", storageKey: "default", isDefault: true };
  const configuration = { customSkillDirectories: [], mcpServers: [], integrationEnvironment: { WEB_SEARCH_DISABLED: "1",
    AGENTLOOP_GOAL_EVALUATION_CONTRACT_ENABLED: "true",
    AGENTLOOP_STEP_ASSESSMENT_MODE: "model",
    AGENTLOOP_BROWSER_EXECUTABLE_PATH: join(root, "unused-browser-path") } };
  const factory = new LocalRuntimeFactory({ databasePath: join(root, "runtime.db"), skillPackageStoreRoot: join(root, "packages"), models: modelPort(model),
    environment: { AGENTLOOP_BUNDLED_SKILL_DIRECTORIES: skills } });
  let runtime = await factory.create(definition, configuration, join(root, "workspace"), join(root, "uploads"));
  t.after(async () => { await runtime.close?.(); await runtime.database.close(); await rm(root, { recursive: true, force: true }); });
  const run = await runtime.runs.executeConversation("owner", goal, { modelKey: "local:test", allowDangerousTools: true });
  assert.equal(run.status, "completed", run.errorCode ?? run.output ?? "Run incomplete");
  assert.equal(sawCapabilities, true);
  const repository = new PlanRepository(runtime.runtimeState ?? runtime.database);
  const plan = await repository.getByRun(run.id); assert.ok(plan);
  const contract = plan.steps[0]!.executionBinding.evaluationContract; assert.ok(contract);
  const assessment = (await repository.assessments(plan.id)).at(-1)!;
  const rendered = assessment.criteria.find(criterion => criterion.criterionId === "result_requirement:html:render")!;
  assert.equal(rendered.satisfied, false);
  assert.equal(rendered.blocking, false);
  assert.equal(assessment.evaluationContractDigest, contract.digest);
  const events = await runtime.runs.events("owner", run.id);
  assert.ok(events.some(event => event.type === "terminal.delivery_committed"));
  const receipt = events.filter(event => event.type === "tool.completed" && event.data.toolName === "verify_artifact_acceptance")
    .map(event => JSON.parse(String(event.data.result))).find(result => result.artifact?.path === "report.html");
  assert.equal(receipt.checks.find((check: any) => check.id === "rendered_open")?.status, "skipped_unavailable");
  assert.equal(receipt.verifierCapabilities.some((capability: any) => capability.checks.includes("rendered_open")), false);
  await runtime.close?.(); await runtime.database.close();
  runtime = await factory.create(definition, configuration, join(root, "workspace"), join(root, "uploads"));
  const restored = await new PlanRepository(runtime.runtimeState ?? runtime.database).getByRun(run.id);
  assert.equal(restored!.steps[0]!.executionBinding.evaluationContract!.digest, contract.digest);
  assert.equal((await new CanonicalRunStateRepository(runtime.runtimeState ?? runtime.database).get(run.id)).evaluationContractVersion, contract.schema);
  assert.equal((await new CanonicalRunStateRepository(runtime.runtimeState ?? runtime.database).get(run.id)).assessmentMode, "model");
  assert.deepEqual(await runtime.runs.events("owner", run.id), events);
});
