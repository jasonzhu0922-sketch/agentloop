import { readLoopStepFrame } from "../../agentloop/tests/fixtures/prompt-context.ts";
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
      taskIntent: { operation: "analysis", deliverables: deliverables.map(({ targetId, purpose, kind, format }) => ({ targetId, purpose, kind, format })) },
    });
    if (input.tools.some(tool => tool.name === "submit_outcome_plan")) {
      assert.doesNotMatch(input.runtimeContext!.content, /playwright\.(?:html|browser)/);
      assert.match(input.runtimeContext!.content, /kernel.file/);
      sawCapabilities = true;
      return call("submit_outcome_plan", { schema: "agentloop.planDraft/v2", shape: "single_leaf",
        leaves: [{ key: "produce", objective: goal, role: "produce", targetIds: ["csv", "html"],
          execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write", "artifact_acceptance"] },
          resultRequirements: [{ id: "render", description: "Browser rendering", targetIds: ["html"], checks: ["rendered_open"], blocking: false,
            basis: { kind: "necessary_condition", targetIds: ["html"], rationale: "Browser check scope is explicit and nonblocking in this controlled fixture." } }],
        }] });
    }
    if (!sawCapabilities && input.tools.some(tool => tool.name === "request_work_transition"))
      return call("request_work_transition", { kind: "replan", reason: "Add the independent optional rendering check to the HTML target." });
    const assessment = input.tools.find(tool => tool.name === "submit_assessment");
    if (assessment) {
      const schema = assessment.inputSchema as any;
      const context = input.runtimeContext!.content;
      const view = JSON.parse(context.match(/<assessment_context source="server">\n([^\n]+)/)![1]!);
      const requirements = view.resultContext.semanticRequirements;
      assert.equal(requirements.length, schema.properties.criteria.minItems);
      return call("submit_assessment", { criteria: requirements.map(({ description }: { description: string }) => ({
        satisfied: !description.includes("Browser rendering"), rationale: description.includes("Browser rendering")
          ? "Browser rendering is unavailable." : "CSV and HTML contain 42.",
        contractCheck: { status: "valid", rationale: "Admitted output scope" },
      })), feedback: "", repairPrerequisite: "existing_evidence" });
    }
    if (!wrote) { wrote = true; return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "write-csv", name: "computer_write_file", arguments: { path: "summary.csv", content: "value\n42\n", deliveryTargetId: "csv" } },
      { id: "write-html", name: "computer_write_file", arguments: { path: "report.html", content: "<!doctype html><html><head><title>42</title></head><body><h1>42</h1></body></html>", deliveryTargetId: "html" } },
    ] }; }
    return { content: "summary.csv and report.html contain 42.", finishReason: "stop", toolCalls: [] };
  } };
  const definition = { id: "local", displayName: "Local", storageKey: "default", isDefault: true };
  const configuration = { customSkillDirectories: [], mcpServers: [], integrationEnvironment: { WEB_SEARCH_DISABLED: "1",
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
  const contract = plan.steps.find(step => !step.retiredAt)!.executionBinding.evaluationContract; assert.ok(contract);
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
  assert.equal(restored!.steps.find(step => !step.retiredAt)!.executionBinding.evaluationContract!.digest, contract.digest);
  assert.equal((await new CanonicalRunStateRepository(runtime.runtimeState ?? runtime.database).get(run.id)).evaluationContractVersion, contract.schema);
  assert.equal((await new CanonicalRunStateRepository(runtime.runtimeState ?? runtime.database).get(run.id)).assessmentMode, "model");
  assert.deepEqual(await runtime.runs.events("owner", run.id), events);
});

for (const prematureCandidate of [true, false]) test(`automatic approval delivers the registered HTML (premature candidate: ${prematureCandidate})`, async t => {
  const root = await mkdtemp(join(tmpdir(), "auto-approve-weekly-report-"));
  const skills = join(root, "skills");
  await mkdir(skills);
  const goal = "帮我写一份清晰的项目周报，以 html 格式，给我的数据产品开发团队作为周报案例。他们平时的工作就是数据治理，数据服务开发，以及数据产品开发。";
  const path = "weekly.html";
  let turn = prematureCandidate ? 0 : 1;
  let resolverAttempts = 0;
  const model: ModelAdapter = { limits: { contextWindowTokens: 128_000, maxOutputTokens: 8192 }, async complete(input) {
    const call = (name: string, args: unknown) => ({ content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: name, name, arguments: args }] });
    if (input.tools.some(tool => tool.name === "resolve_conversation_turn")) {
      resolverAttempts++;
      return call("resolve_conversation_turn", {
      mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal, evidenceStrategy: "none",
      sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
      taskIntent: { operation: "create_artifact", deliverables: [
        { purpose: goal, expectedArtifactCount: 1, kind: "html", format: "html" },
      ] },
      });
    }
    if (input.tools.some(tool => tool.name === "submit_outcome_plan")) return call("submit_outcome_plan", {
      schema: "agentloop.planDraft/v2", shape: "single_leaf", leaves: [{ key: "produce", objective: goal, role: "produce", targetIds: ["output-1"],
        execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } }],
    });
    assert.notEqual(input.phase, "assessment");
    turn++;
    if (turn === 1) return { content: "<tool_call_placeholder>", finishReason: "stop", toolCalls: [] };
    if (turn === 2) {
      const frame = readLoopStepFrame(input.runtimeContext?.content)!;
      assert.equal(frame.currentStage.registeredFiles, undefined);
      assert.ok(frame.currentDecisionView.currentGap.receipts.missingToolEvidenceKinds.includes("artifact_path"));
      assert.ok(frame.currentDecisionView.currentGap.receipts.missingToolEvidenceKinds.includes("artifact_non_empty"));
      return call("computer_write_file", { path, content: "<!doctype html><title>Weekly report</title><h1>Data team progress</h1>",
        ...(prematureCandidate ? { deliveryTargetId: "output-1" } : {}) });
    }
    if (turn === 3) return call("register_artifacts", { files: [{ path }] });
    if (!prematureCandidate) {
      assert.ok(input.tools.some(tool => tool.name === "computer_write_file"), "registration retains the writer for local correction");
      assert.match(input.runtimeContext!.content, /"registeredFiles":\[\{"targetId":"output-1","path":"weekly.html","artifactRef":"ar_/);
    }
    return { content: "Delivered weekly.html.", finishReason: "stop", toolCalls: [] };
  } };
  const factory = new LocalRuntimeFactory({ databasePath: join(root, "runtime.db"), skillPackageStoreRoot: join(root, "packages"),
    models: modelPort(model), environment: { AGENTLOOP_BUNDLED_SKILL_DIRECTORIES: skills } });
  const runtime = await factory.create({ id: "local", displayName: "Local", storageKey: "default", isDefault: true },
    { customSkillDirectories: [], mcpServers: [], integrationEnvironment: { AGENTLOOP_STEP_ASSESSMENT_MODE: "auto_approve" } },
    join(root, "workspace"), join(root, "uploads"));
  t.after(async () => { await runtime.close?.(); await runtime.database.close(); await rm(root, { recursive: true, force: true }); });
  const run = await runtime.runs.executeConversation("owner", goal, { modelKey: "local:test", allowDangerousTools: true });
  const events = await runtime.runs.events("owner", run.id);
  assert.equal(run.status, "completed", run.errorCode);
  assert.equal(resolverAttempts, 1);
  assert.ok(!events.some(event => event.type === "conversation.turn.resolution_rejected"));
  for (const name of ["computer_write_file", "register_artifacts"]) {
    assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === name).length, 1);
  }
  const rejected = events.findIndex(event => event.type === "candidate.rejected");
  const written = events.findIndex(event => event.type === "tool.completed" && event.data.toolName === "computer_write_file");
  const approved = events.findIndex(event => event.type === "candidate.approved");
  const published = events.findIndex(event => event.type === "plan.step.completed");
  assert.equal(rejected >= 0, prematureCandidate);
  assert.ok(rejected < written && written < approved && approved < published);
  const repository = new PlanRepository(runtime.runtimeState ?? runtime.database);
  const plan = await repository.getByRun(run.id);
  const assessments = await repository.assessments(plan!.id);
  const after = assessments.at(-1);
  if (prematureCandidate) assert.deepEqual([...(assessments[0]?.failedBoundary?.missingEvidenceKinds ?? [])].sort(), ["artifact_non_empty", "artifact_path"]);
  assert.equal(after?.approved, true);
  for (const id of ["artifact_path", "artifact_non_empty"]) {
    const fact = after!.criteria.find(criterion => criterion.criterionId === id);
    assert.equal(fact?.satisfied, true);
    assert.ok(fact.evidenceRefs.length > 0 && !fact.evidenceRefs.includes("candidateOutput"));
  }
  assert.ok((await runtime.runs.processArtifacts("owner", run.id)).some(artifact => artifact.path === path));
});
