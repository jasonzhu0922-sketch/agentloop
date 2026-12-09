import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { selectPlanningSkillRoles } from "../src/runtime/run-service.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import { ModelPlanner } from "../src/planning/planner.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { planningCapabilitiesFromTools, planningCapabilitiesFromSkills } from "../src/planning/step-execution-binding.ts";
import type { ConversationTurnResolution, TaskSpec } from "../src/planning/contracts.ts";

const documentSkills = Promise.all(["docx", "pdf"].map(async (name) => {
  const inspected = await inspectSkillPackage(resolve(import.meta.dirname, "../../agentloop-skills/skills", name));
  return {
    id: `discovered:${name}`, name, description: inspected.description, agentLoop: inspected.agentLoop,
  } as PrivateSkill;
}));

test("af08db9f: source filenames in resolver constraints cannot replace the PPT output format or builder", async () => {
  const skills = await Promise.all(["research", "docx", "pptx"].map(async name => {
    const inspected = await inspectSkillPackage(resolve(import.meta.dirname, "../../agentloop-skills/skills", name));
    return { id: `discovered:${name}`, name, description: inspected.description, agentLoop: inspected.agentLoop } as PrivateSkill;
  }));
  const objective = "基于用户上传的《山猪祭墟》设计稿.md，制作一份用于推介这款游戏的 PPT 演示文稿。\n基于设计稿给我搞一个ppt吧，我来推介一下这个游戏";
  for (const format of [undefined, "pptx"] as const) {
    const constraints = ["PPT 内容需基于用户提供的设计稿《山猪祭墟》设计稿.md", "用途是向他人推介这款游戏"];
    const understanding = understandTask({ objective, userConstraints: constraints, evidenceDemand: "strict_user_source",
      resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
        deliverables: [{ targetId: "pitch", purpose: "游戏推介演示文稿", expectedArtifactCount: 1, action: "create", kind: "presentation",
          ...(format === undefined ? {} : { format }), surface: "workspace_artifact" }] } });
    assert.equal(understanding.format, "pptx");
    assert.equal(understanding.deliverable.kind, "presentation");
    assert.deepEqual(understanding.constraints, constraints, "exact source constraints remain available to the Planner");
    for (const catalog of [skills, [...skills].reverse()]) {
      const selected = selectPlanningSkillRoles(catalog, understanding, []);
      assert.ok(selected.some(item => item.skill.name === "pptx"));
      assert.ok(!selected.some(item => item.skill.name === "docx"));
    }
  }
});

test("output format inference separates source constraints from explicit output declarations", () => {
  for (const [objective, constraints, expected] of [
    ["Create a PPTX pitch deck", ["PPT 内容需基于用户提供的设计稿设计稿.md"], "pptx"],
    ["制作一份 PPT 演示文稿", ["读取设计稿.docx，并提取全部事实"], "pptx"],
    ["Create a PDF report", ["Read design.md and summarize it; do not write a DOCX"], "pdf"],
    ["制作一份 Markdown 报告", ["读取设计稿.pptx 并引用资料"], "markdown"],
    ["Create a report", ["Deliverable format: PDF", "Read design.md"], "pdf"],
    ["制作一份报告", ["用 HTML 格式输出", "读取设计稿.pptx"], "html"],
    ["Create a presentation", ["Read design.md"], undefined],
  ] as const) {
    assert.equal(understandTask({ objective, userConstraints: constraints }).format, expected, objective);
  }
  const explicit = understandTask({ objective: "Create a PPTX deck", userConstraints: ["Output format: PDF"],
    resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
      deliverables: [{ targetId: "deck", purpose: "Deck", expectedArtifactCount: 1, action: "create", kind: "presentation", format: "pptx", surface: "workspace_artifact" }] } });
  assert.equal(explicit.format, "pptx", "a resolved exact format remains authoritative");
});

test("an existing HTML source never overwrites an explicit PPTX delivery target", async () => {
  const skills = await Promise.all(["build-dashboard", "pptx"].map(async name => {
    const inspected = await inspectSkillPackage(resolve(import.meta.dirname, "../../agentloop-skills/skills", name));
    return { id: `discovered:${name}`, name, description: inspected.description, agentLoop: inspected.agentLoop } as PrivateSkill;
  }));
  const objective = "把已有 HTML 幻灯片转成 PPTX，内容与页序沿用原网页";
  const understanding = understandTask({
    objective,
    sourceArtifactKind: "html",
    evidenceDemand: "none",
    resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true,
      deliverables: [{ targetId: "deck", purpose: "沿用原 HTML 内容与页序的 PowerPoint", expectedArtifactCount: 1,
        action: "transform", kind: "presentation", format: "pptx", surface: "workspace_artifact" }] },
  });
  assert.equal(understanding.intent.artifactAction, "transform");
  assert.equal(understanding.intent.artifactKind, "presentation");
  assert.equal(understanding.format, "pptx");
  assert.deepEqual(understanding.artifactTargets?.map(target => [target.kind, target.format]), [["presentation", "pptx"]]);
  const selected = selectPlanningSkillRoles(skills, understanding, []);
  assert.ok(selected.some(item => item.skill.name === "pptx"));
  const resolution: ConversationTurnResolution = {
    schema: "agentloop.conversationTurnResolution/v1", source: "model_guarded", mode: "execute",
    relation: "refine_prior", inputMode: "prior_artifact", targetRunId: "prior",
    targetArtifact: { runId: "prior", path: "slides.html" }, effectiveGoal: objective,
    taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true,
      deliverables: understanding.deliverables! },
    evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, evidenceDemand: "none",
    userConstraints: [], memoryAction: "none", memoryIntents: [],
  };
  const names = ["load_skill", "computer_read_file", "computer_write_file", "computer_run_command", "verify_artifact_acceptance"];
  const tools = names.map(name => ({ name, description: name, ...(name === "verify_artifact_acceptance" ? {
    artifactVerification: [{ id: "fixture.pptx-format", version: "1", profiles: ["pptx"],
      checks: ["artifact_path", "artifact_non_empty", "format_matches_request"], readiness: "ready" as const }],
  } : {}) }));
  const capabilities = [...planningCapabilitiesFromTools(tools), ...planningCapabilitiesFromSkills(skills)];
  const task: TaskSpec = {
    runId: "html-to-pptx", canonicalState: createCanonicalRunState({ runId: "html-to-pptx", userInput: objective,
      understanding, turnResolution: resolution, now: 1 }),
    availableSkills: skills, availableToolNames: names, availableTools: tools, availableCapabilities: capabilities,
    selectedSkillRoles: selected.map(item => item.selection),
    conversationWorkingSet: { schema: "conversation.workset/v1", conversationId: "conversation", runCount: 1,
      planCursors: [], failedBoundaries: [], recommendedCapabilities: { skillIds: [], capabilityIds: [] },
      reusableArtifacts: [{ runId: "prior", path: "slides.html", name: "slides.html", bytes: 512,
        mimeType: "text/html", sourceTool: "computer_write_file", reusable: true }] },
  };
  let calls = 0;
  const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 },
    complete: async () => {
      calls++;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "convert", name: "submit_outcome_plan", arguments: {
        schema: "agentloop.planDraft/v2", shape: "single_leaf", leaves: [{ key: "deck", objective,
          targetIds: ["deck"], role: "produce", execution: { kind: "skills", bindings: [{ skillId: "discovered:pptx",
            role: "primary_builder", reason: "Build the requested PPTX using the existing HTML source." }] } }],
      } }] };
    },
  }, { draftProtocol: "v2" }).plan(task);
  const plan = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal,
    availableSkills: skills, availableToolNames: new Set(names),
    availableCapabilities: capabilities });
  assert.equal(calls, 1, "the first correct target builder must pass without rebinding HTML as primary");
  assert.deepEqual(plan.steps[0]!.skillIds, ["discovered:pptx"]);
});

test("source format hints preserve all resolved delivery families and legacy caller compatibility", () => {
  for (const [source, kind, format] of [
    ["html", "presentation", "pptx"], ["presentation", "document", "pdf"],
    ["document", "document", "docx"], ["spreadsheet", "spreadsheet", "csv"], ["html", "html", "html"],
  ] as const) for (const field of ["sourceArtifactKind", "targetArtifactKind"] as const) {
    const understanding = understandTask({ objective: "Transform the selected prior artifact", [field]: source,
      evidenceDemand: "source_grounded", resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1",
        operation: "transform_artifact", requiresExecution: true, deliverables: [{ targetId: "output", purpose: "Requested output",
          expectedArtifactCount: 1, action: "transform", kind, format, surface: "workspace_artifact" }] } });
    assert.equal(understanding.intent.artifactKind, kind);
    assert.equal(understanding.deliverable.action, "transform");
    assert.equal(understanding.format, format);
    assert.equal(understanding.evidence.need, "source_grounded", "source hints cannot replace resolved evidence demand");
  }
  for (const field of ["sourceArtifactKind", "targetArtifactKind"] as const) {
    const explicit = understandTask({ objective: "Convert the existing HTML slides to PPTX", [field]: "html" });
    assert.equal(explicit.deliverable.kind, "presentation");
    assert.equal(explicit.format, "pptx");
    const legacy = understandTask({ objective: "Make this self-contained", [field]: "html" });
    assert.equal(legacy.deliverable.kind, "html");
    assert.equal(legacy.deliverable.action, "modify");
  }
});

test("PDF follow-ups retain their resolved format when document wording is removed from the subject", async () => {
  const skills = await documentSkills;
  for (const objective of [
    "你把第二部分和第三部分合并为一个文件，第二部分在前",
    "把前面分拆的 pdf 文件的第二部分和第三部分文件合并为一个文件",
  ]) {
    const understanding = understandTask({
      objective, evidenceDemand: "none", sourceArtifactKind: "document",
      resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true,
        deliverables: [{ targetId: "merged", purpose: objective, expectedArtifactCount: 1,
          action: "transform", kind: "document", format: "pdf", surface: "workspace_artifact" }],
      },
    });
    assert.equal(understanding.format, "pdf");
    assert.equal(understanding.deliverable.kind, "document");
    assert.doesNotMatch(understanding.subject.text, /pdf/iu);
    for (const catalog of [skills, [...skills].reverse()]) {
      assert.deepEqual(selectPlanningSkillRoles(catalog, understanding, []).map(({ skill }) => skill.id), ["discovered:pdf"]);
    }
  }
});

test("a document category without a concrete format preserves both native workflow candidates", async () => {
  const skills = await documentSkills;
  const understanding = understandTask({
    objective: "Modify the document", evidenceDemand: "none", sourceArtifactKind: "document",
    resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true,
      deliverables: [{ targetId: "edited", purpose: "Modify the document", expectedArtifactCount: 1,
        action: "modify", kind: "document", surface: "workspace_artifact" }],
    },
  });
  assert.equal(understanding.format, undefined);
  for (const catalog of [skills, [...skills].reverse()]) {
    assert.deepEqual(new Set(selectPlanningSkillRoles(catalog, understanding, []).map(({ skill }) => skill.id)),
      new Set(["discovered:docx", "discovered:pdf"]));
  }
});

test("structured document formats select their own builders without changing source-provider recall", async () => {
  const skills = await documentSkills;
  const source = {
    id: "data", name: "workforce-data", description: "Query workforce records and employee headcount.",
    agentLoop: { roles: ["source_provider"], artifactKinds: ["none"], sourceKinds: ["database"], qaKinds: [],
      intentExamples: ["查询员工人数"] },
  } as PrivateSkill;
  for (const [format, owner] of [["pdf", "pdf"], ["docx", "docx"], ["word", "docx"], [".pdf", "pdf"]]) {
    const understanding = understandTask({
      objective: "查询员工人数并生成报告", evidenceDemand: "source_grounded",
      resolvedTaskIntent: {
        schema: "agentloop.conversationTaskIntent/v1", operation: "composite", requiresExecution: true,
        deliverables: [{ targetId: "report", purpose: "员工人数报告", expectedArtifactCount: 1,
          action: "create", kind: "document", format, surface: "workspace_artifact" }],
      },
    });
    const selected = selectPlanningSkillRoles([...skills, source], understanding, []);
    assert.deepEqual(new Set(selected.map(({ skill }) => skill.id)), new Set([`discovered:${owner}`, source.id]));
    assert.equal(selected.find(({ skill }) => skill.id === source.id)?.selection.role, "source_provider");
  }
});

test("prior PDF transformation repairs the missing native Skill binding and passes final Admission", async () => {
  const goal = "你把第二部分和第三部分合并为一个文件，第二部分在前";
  const resolution: ConversationTurnResolution = {
    schema: "agentloop.conversationTurnResolution/v1", source: "model_guarded", mode: "execute",
    relation: "refine_prior", inputMode: "prior_artifact", targetRunId: "prior",
    targetArtifact: { runId: "prior", path: "outputs/part2.pdf" }, effectiveGoal: goal,
    taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true,
      deliverables: [{ targetId: "merged", purpose: goal, expectedArtifactCount: 1, action: "transform",
        kind: "document", format: "pdf", surface: "workspace_artifact" }] },
    evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, evidenceDemand: "none",
    userConstraints: [], memoryAction: "none", memoryIntents: [],
  };
  const understanding = understandTask({ objective: goal, evidenceDemand: "none", sourceArtifactKind: "document",
    resolvedTaskIntent: resolution.taskIntent });
  const selected = selectPlanningSkillRoles(await documentSkills, understanding, []);
  const skills = selected.map(({ skill }) => skill);
  const names = ["load_skill", "computer_read_file", "computer_write_file", "computer_run_command", "verify_artifact_acceptance"];
  const tools = names.map(name => ({ name, description: name, ...(name === "verify_artifact_acceptance" ? {
    artifactVerification: [{ id: "fixture.pdf-format", version: "1", profiles: ["pdf"],
      checks: ["artifact_path", "artifact_non_empty", "format_matches_request"], readiness: "ready" as const }],
  } : {}) }));
  const capabilities = [...planningCapabilitiesFromTools(tools), ...planningCapabilitiesFromSkills(skills)];
  const runId = "merge-prior-pdf";
  const task: TaskSpec = {
    runId, canonicalState: createCanonicalRunState({ runId, userInput: goal, understanding, turnResolution: resolution, now: 1 }),
    availableSkills: skills, availableToolNames: names, availableTools: tools, availableCapabilities: capabilities,
    selectedSkillRoles: selected.map(({ selection }) => selection),
    conversationWorkingSet: { schema: "conversation.workset/v1", conversationId: "conversation", runCount: 1,
      planCursors: [], failedBoundaries: [], recommendedCapabilities: { skillIds: [], capabilityIds: [] },
      reusableArtifacts: [2, 3].map((part) => ({ runId: "prior", path: `outputs/part${part}.pdf`,
        name: `part${part}.pdf`, bytes: 1024, mimeType: "application/pdf", sourceTool: "computer_run_command", reusable: true })) },
  };
  let calls = 0;
  const planner = new ModelPlanner({
    limits: { contextWindowTokens: 40000, maxOutputTokens: 4096 },
    async complete(request) {
      calls += 1;
      if (calls === 2) {
        assert.match(request.runtimeContext?.content ?? "", /Eligible primary-builder Skill IDs:.*discovered:pdf/u);
        assert.doesNotMatch(request.runtimeContext?.content ?? "", /discovered:docx/u);
      }
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `plan-${calls}`, name: "submit_outcome_plan", arguments: {
        schema: "agentloop.outcomePlan/v2", goal, shape: "single_leaf", roundScope: null,
        selectedSkillRoles: calls === 1 ? [] : [{ skillId: "discovered:pdf", role: "primary_builder", reason: "Native PDF workflow." }],
        leaves: [{ id: "merge", objective: "Merge outputs/part2.pdf followed by outputs/part3.pdf and verify the resulting PDF.",
          requiredFacts: [], dependsOn: [], role: "produce", skillIds: calls === 1 ? [] : ["discovered:pdf"],
          requiredCapabilities: ["skill_instruction_load", "workspace_command_computation", "workspace_artifact_write", "artifact_acceptance"],
          sourceConstraint: null, targetIds: ["merged"], evidenceContract: {
            requiredKinds: ["artifact_path", "artifact_non_empty", "format_matches_request", "artifact_acceptance"], caveatPolicy: "none" } }],
      } }] };
    },
  }, { maxPlanningTurns: 2 });
  const proposal = await planner.plan(task);
  const plan = admitPlan({ runId, canonicalState: task.canonicalState, proposal, availableSkills: skills,
    availableToolNames: new Set(names), availableTools: tools, availableCapabilities: capabilities });
  assert.equal(calls, 2);
  assert.deepEqual(plan.steps[0]?.skillIds, ["discovered:pdf"]);
});

test("OutcomePlan v3 binds actual Skills once per leaf and derives the legacy summary without selecting candidates", async () => {
  const goal = "Explain the supplied value with the explicit workflow.";
  const understanding = understandTask({ objective: goal, resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true,
    deliverables: [{ targetId: "answer", purpose: goal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] } });
  const skills = [{ id: "required", name: "explicit-workflow", description: "Explain supplied values." }, { id: "candidate", name: "candidate-workflow", description: "Optional alternative." }] as PrivateSkill[];
  const task: TaskSpec = { runId: "skill-binding-v3", canonicalState: createCanonicalRunState({ runId: "skill-binding-v3", userInput: goal, understanding }),
    availableSkills: skills, availableToolNames: ["load_skill"], selectedSkillRoles: skills.map(skill => ({ skillId: skill.id, role: "support", reason: "Candidate only" })) };
  let calls = 0;
  const planner = new ModelPlanner({ limits: { contextWindowTokens: 50000, maxOutputTokens: 4000 }, complete: async request => {
    calls++;
    const schema = request.tools[0]!.inputSchema as any;
    assert.equal(schema.properties.selectedSkillRoles, undefined);
    assert.ok(schema.properties.leaves.items.properties.skillBindings);
    assert.match(request.systemPrompt, /Submit agentloop.planDraft\/v1/);
    assert.ok(request.runtimeContext!.content.includes('"schema":"agentloop.planningDecisionView/v1"'));
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: {
      schema: "agentloop.outcomePlan/v3", goal, shape: "single_leaf", roundScope: null,
      leaves: [{ id: "explain", objective: goal, requiredFacts: [], dependsOn: [], role: "produce",
        skillBindings: [{ skillId: "required", role: "support", reason: "Execute the requested explanation workflow" }],
        requiredCapabilities: [], sourceConstraint: null, evidenceContract: null, targetIds: ["answer"], resultRequirements: [] }],
    } }] };
  } }, { maxPlanningTurns: 1 });
  const result = await planner.plan(task);
  assert.equal(calls, 1);
  assert.deepEqual(result.selectedSkillIds, ["required"]);
  assert.deepEqual(result.steps[0]!.skillIds, ["required"]);
  assert.deepEqual(result.selectedSkillRoles, [{ skillId: "required", role: "support", reason: "Execute the requested explanation workflow" }]);
  assert.equal(result.schema, "agentloop.outcomePlan/v2", "persisted/public PlanProposal stays compatible");
});

for (const version of ["v2", "v3"] as const) test(`explicit Skill remains mandatory and unbound candidates fail admission (${version})`, async () => {
  const goal = "Use the chosen workflow to explain the supplied value.";
  const resolution: ConversationTurnResolution = { schema: "agentloop.conversationTurnResolution/v1", mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: goal,
    taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true, deliverables: [{ targetId: "answer", purpose: goal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
    evidenceStrategy: "none", evidenceDemand: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [], source: "model",
    requiredCapabilityReferences: [{ kind: "skill", reference: "required" }] };
  const skills = [{ id: "required", name: "required", description: "Required workflow." }, { id: "candidate", name: "candidate", description: "Optional workflow." }] as PrivateSkill[];
  const state = createCanonicalRunState({ runId: "mandatory", userInput: goal, understanding: understandTask({ objective: goal, resolvedTaskIntent: resolution.taskIntent }), turnResolution: resolution });
  let calls = 0;
  const planner = new ModelPlanner({ limits: { contextWindowTokens: 50000, maxOutputTokens: 4000 }, complete: async () => {
    calls++;
    const bindings = calls === 1 ? [] : [{ skillId: "required", role: "support", reason: "User required this workflow" }];
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: { schema: `agentloop.outcomePlan/${version}`, goal, shape: "single_leaf", roundScope: null,
      ...(version === "v2" ? { selectedSkillRoles: calls === 1 ? [{ skillId: "candidate", role: "support", reason: "Unbound candidate" }] : bindings } : {}),
      leaves: [{ id: "explain", objective: goal, requiredFacts: [], dependsOn: [], role: "produce", requiredCapabilities: [], sourceConstraint: null, evidenceContract: null, targetIds: ["answer"], resultRequirements: [],
        ...(version === "v2" ? { skillIds: calls === 1 ? [] : ["required"] } : { skillBindings: bindings }) }],
    } }] };
  } }, { maxPlanningTurns: 2 });
  const proposal = await planner.plan({ runId: state.runId, canonicalState: state, availableSkills: skills, availableToolNames: ["load_skill"] });
  assert.equal(calls, 2);
  assert.deepEqual(proposal.steps[0]!.skillIds, ["required"]);
  assert.deepEqual(proposal.selectedSkillIds, ["required"]);
});

async function splitTransformationTask(input: "prior" | "uploaded" = "prior", grouped = false): Promise<TaskSpec> {
  const goal = "把合并好的文件平均拆成三份";
  const deliverables = (grouped ? ["parts"] : ["part-1", "part-2", "part-3"]).map(targetId => ({
    targetId, purpose: `Split output ${targetId}`, expectedArtifactCount: grouped ? 3 : 1,
    action: input === "uploaded" ? "transform" as const : "create" as const, kind: "document" as const, format: "pdf", surface: "workspace_artifact" as const,
  }));
  const resolution: ConversationTurnResolution = {
    schema: "agentloop.conversationTurnResolution/v1", source: "model_guarded", mode: "execute", relation: "refine_prior",
    inputMode: input === "prior" ? "prior_artifact" : "none", effectiveGoal: goal,
    ...(input === "prior" ? { targetRunId: "prior", targetArtifact: { runId: "prior", path: "merged.pdf" } } : {}),
    taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true, deliverables },
    evidenceStrategy: "none", sourceBinding: { mode: "none", visibleDirectoryIds: [] }, evidenceDemand: "none",
    userConstraints: [], memoryAction: "none", memoryIntents: [],
  };
  const source = { id: "source", originalName: "merged.pdf", mimeType: "application/pdf", extension: ".pdf", byteSize: 1024,
    sha256: "a".repeat(64), status: "ready" as const, chunkCount: 1, truncated: false };
  const names = ["load_skill", "computer_read_file", "computer_write_file", "computer_run_command", "verify_artifact_acceptance",
    ...(input === "uploaded" ? ["materialize_source_file", "read_source"] : [])];
  const understanding = understandTask({ objective: goal, evidenceDemand: "none", resolvedTaskIntent: resolution.taskIntent,
    ...(input === "uploaded" ? { uploadedSources: [source] } : {}) });
  const skills = (await documentSkills).filter(skill => skill.name === "pdf");
  return { runId: "split-native", canonicalState: createCanonicalRunState({ runId: "split-native", userInput: goal, understanding, turnResolution: resolution, now: 1 }),
    availableSkills: skills, availableToolNames: names,
    ...(input === "uploaded" ? { sources: [source] } : {}),
    conversationWorkingSet: { schema: "conversation.workset/v1", conversationId: "conversation", runCount: 1,
      planCursors: [], failedBoundaries: [], recommendedCapabilities: { skillIds: [], capabilityIds: [] },
      reusableArtifacts: [{ runId: "prior", path: "merged.pdf", name: "merged.pdf", mimeType: "application/pdf", bytes: 1024, sourceTool: "computer_run_command", reusable: true }] },
  };
}

function splitProposal(task: TaskSpec, tail = false) {
  return { schema: "agentloop.outcomePlan/v2", shape: "multi_deliverable", roundScope: null, goal: task.canonicalState.intent.userInput,
    selectedSkillRoles: [{ skillId: "discovered:pdf", role: "primary_builder", reason: "Own native PDF transformation and all outputs." }],
    leaves: [{ id: "split", objective: "Read merged.pdf, split all pages into three balanced nonempty PDFs in original order, check and deliver each part with its actual page count.",
      dependsOn: [], role: "produce", skillIds: ["discovered:pdf"], targetIds: Object.keys(task.canonicalState.targets),
      requiredFacts: [], resultRequirements: [], requiredCapabilities: ["workspace_artifact_write", "workspace_file_read", "skill_instruction_load"],
      sourceConstraint: null, evidenceContract: { requiredKinds: ["artifact_path", "artifact_non_empty"], caveatPolicy: "none" } },
      ...(tail ? [{ id: "notes", objective: "Describe the delivered file set.", dependsOn: ["split"], role: "deliver", skillIds: [], targetIds: [],
        requiredFacts: [], resultRequirements: [], requiredCapabilities: ["conversation_delivery"], sourceConstraint: null, evidenceContract: null }] : [])],
  };
}

for (const input of ["prior", "uploaded"] as const) for (const grouped of [false, true]) {
  test(`one native transformation may own three outputs without a delivery tail (${input}, grouped=${grouped})`, async () => {
    const task = await splitTransformationTask(input, grouped);
    const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async request => {
      const schema = request.tools.find(tool => tool.name === "submit_outcome_plan")!.inputSchema as any;
      assert.equal(schema.properties.leaves.maxItems, 20);
      assert.ok(schema.properties.shape.enum.includes("multi_deliverable"));
      assert.match(request.systemPrompt, /Several files may belong to one leaf/);
      assert.ok(schema.properties.leaves.items.properties.role.enum.includes("fact_acquisition"));
      assert.match(request.runtimeContext!.content, /artifactFollowup|uploadedSourceContext/);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: splitProposal(task) }] };
    } }).plan(task);
    const plan = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal, availableSkills: task.availableSkills,
      availableToolNames: new Set(task.availableToolNames), ...(task.sources ? { availableUploadedSourceIds: ["source"] } : {}) });
    assert.equal(plan.steps.length, 1);
    assert.deepEqual(plan.steps[0]!.executionBinding.targetIds, Object.keys(task.canonicalState.targets));
    assert.equal(plan.steps[0]!.executionBinding.artifactTargets!.length, 3);
    assert.deepEqual(plan.steps[0]!.skillIds, ["discovered:pdf"]);
  });
}

test("a redundant transformation tail gets exact structural feedback; the corrected one-leaf multi-output plan passes", async () => {
  const task = await splitTransformationTask(); let calls = 0;
  const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async request => {
    calls++;
    if (calls === 2) {
      assert.match(request.runtimeContext?.content ?? "", /Rejected leaf count: 2/);
      assert.match(request.runtimeContext?.content ?? "", /do not drop any requested output/i);
    }
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `plan-${calls}`, name: "submit_outcome_plan", arguments: splitProposal(task, calls === 1) }] };
  } }, { maxPlanningTurns: 2 }).plan(task);
  assert.equal(calls, 2);
  assert.equal(proposal.steps.length, 1);
  assert.deepEqual(proposal.steps[0]!.targetIds, ["part-1", "part-2", "part-3"]);
});

for (const shape of ["single_leaf", "recovery_patch"] as const) {
  test(`native multi-output transformation preserves existing ${shape} admission`, async () => {
    const task = await splitTransformationTask();
    const args = splitProposal(task);
    args.shape = shape;
    if (shape === "recovery_patch") args.leaves[0]!.role = "repair";
    const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async request => {
      const schema = request.tools.find(tool => tool.name === "submit_outcome_plan")!.inputSchema as any;
      assert.ok(schema.properties.shape.enum.includes(shape));
      assert.ok(schema.properties.leaves.items.properties.role.enum.includes(args.leaves[0]!.role));
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: args }] };
    } }).plan(task);
    const plan = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal,
      availableSkills: task.availableSkills, availableToolNames: new Set(task.availableToolNames) });
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0]!.executionBinding.artifactTargets!.length, 3);
  });
}

test("one native producer still cannot omit a requested output", async () => {
  const task = await splitTransformationTask();
  const args = splitProposal(task);
  args.leaves[0]!.targetIds = ["part-1", "part-2"];
  await assert.rejects(async () => {
    const proposal = await new ModelPlanner({ limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async () => ({ content: "", finishReason: "tool_calls",
      toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: args }] }) }, { maxPlanningTurns: 1 }).plan(task);
    admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal,
      availableSkills: task.availableSkills, availableToolNames: new Set(task.availableToolNames) });
  }, /part-3/);
});
