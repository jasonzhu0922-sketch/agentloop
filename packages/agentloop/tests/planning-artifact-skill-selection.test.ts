import { selectedFiles } from "../src/planning/selected-inputs.ts";
import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { selectPlanningSkillRoles, selectPlanningSkills } from "../src/runtime/run-service.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import { compilePlanDraft, GraphDecisionRuntime } from "../src/planning/planner.ts";
import type { PlanDraftV2Input } from "../src/planning/plan-draft.ts";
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

test("an optional no-artifact mode cannot hide a workflow's document-producing mode", () => {
  const understanding = understandTask({ objective: "Create the monthly account settlement report as DOCX.",
    evidenceDemand: "none", resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact",
      requiresExecution: true, deliverables: [{ targetId: "report", purpose: "Monthly settlement report", action: "create",
        kind: "document", format: "docx", surface: "workspace_artifact", expectedArtifactCount: 1 }] } });
  const skill = { id: "discovered:settlement", name: "settlement", description: "Create monthly account settlement reports as DOCX.",
    agentLoop: { roles: ["primary_builder"], artifactKinds: ["document"], sourceKinds: ["api"], qaKinds: [],
      intentExamples: ["Create the monthly account settlement report."] } } as unknown as PrivateSkill;
  for (const artifactKinds of [["document"], ["document", "none"], ["none", "document"]] as const) {
    const mixed = { ...skill, agentLoop: { ...skill.agentLoop!, artifactKinds } };
    assert.deepEqual(selectPlanningSkillRoles([mixed], understanding, []).map(item => item.skill.id), [skill.id]);
  }
  const analysis = understandTask({ objective: "Analyze monthly account settlement figures.", evidenceDemand: "source_grounded",
    resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: "Monthly account settlement figures", action: "none", kind: "none",
        surface: "conversation", expectedArtifactCount: 1 }] } });
  assert.deepEqual(selectPlanningSkillRoles([{ ...skill, agentLoop: { ...skill.agentLoop!, artifactKinds: ["document", "none"] } }],
    analysis, []).map(item => item.skill.id), [skill.id], "the same workflow retains its declared conversation mode");
  const unrelated = { ...skill, id: "discovered:other", name: "other", description: "Inspect public company ownership.",
    agentLoop: { ...skill.agentLoop!, intentExamples: ["Inspect public company ownership."] } };
  assert.deepEqual(new Set(selectPlanningSkills([skill, unrelated], understanding, []).map(item => item.id)),
    new Set([skill.id, unrelated.id]), "a small authorized catalog survives recommendation filtering");
  assert.deepEqual(selectPlanningSkills([skill], understanding, []).map(item => item.id), [skill.id],
    "removed catalog entries are never restored from a previous recommendation");
  const largeCatalog = [skill, ...Array.from({ length: 12 }, (_, index) => ({ ...unrelated,
    id: `discovered:other-${index}`, name: `other-${index}` }))];
  assert.equal(selectPlanningSkills(largeCatalog, understanding, []).length, largeCatalog.length,
    "recommendation ranking cannot remove an authorized method");
});

test("70401378: plain Skill descriptions reach review without inventing a role, including beyond the small catalog", () => {
  const task = understandTask({ objective: "请规划一趟周末自驾行程", evidenceDemand: "source_grounded" });
  const route = { id: "discovered:sample", name: "sample", description: "规划自驾行程与路线，按需绘图" } as PrivateSkill;
  const others = Array.from({ length: 20 }, (_, i) =>
    ({ id: "discovered:other-" + i, name: "other-" + i, description: "Format reference lists" } as PrivateSkill));
  assert.deepEqual(selectPlanningSkillRoles([route], task, []), []);
  for (const size of [8, 20]) {
    const catalog = [...others.slice(0, size), route];
    const review = selectPlanningSkills(catalog, task, []);
    assert.ok(review.includes(route));
    assert.equal(review.length, catalog.length);
  }
  assert.ok(!selectPlanningSkills(others, task, []).includes(route));
});

test("af08db9f: source filenames in resolver constraints cannot replace the PPT output format or builder", async () => {
  const skills = await Promise.all(["build-dashboard", "docx", "pptx"].map(async name => {
    const inspected = await inspectSkillPackage(resolve(import.meta.dirname, "../../agentloop-skills/skills", name));
    return { id: `discovered:${name}`, name, description: inspected.description, agentLoop: inspected.agentLoop } as PrivateSkill;
  }));
  const objective = "基于用户上传的《山猪祭墟》设计稿.md，制作一份用于推介这款游戏的 PPT 演示文稿。\n基于设计稿给我搞一个ppt吧，我来推介一下这个游戏";
  for (const format of [undefined, "pptx"] as const) {
    const constraints = ["PPT 内容需基于用户提供的设计稿《山猪祭墟》设计稿.md", "用途是向他人推介这款游戏"];
    const understanding = understandTask({ objective, userConstraints: constraints, evidenceDemand: "strict_user_source",
      resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
        deliverables: [{ targetId: "pitch", purpose: "游戏推介演示文稿", expectedArtifactCount: 1, action: "create", kind: "presentation",
          format: format ?? "pptx", surface: "workspace_artifact" }] } });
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
    schema: "agentloop.conversationTurnResolution/v3", source: "model_guarded", mode: "execute",
    relation: "refine_prior", targetRunId: "prior",
    inputs: [{ kind: "prior_artifact", runId: "prior", path: "slides.html" }], effectiveGoal: objective,
    taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true,
      deliverables: understanding.deliverables! },
    evidenceStrategy: "none", evidenceDemand: "none",
    userConstraints: [], memoryAction: "none", memoryIntents: [],
  };
  const names = ["load_skill", "computer_read_file", "computer_write_file", "computer_run_command", "verify_artifact_acceptance"];
  const tools = registeredTestTools(names).map(tool => ({ ...tool, ...(tool.name === "verify_artifact_acceptance" ? {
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
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 },
    complete: async () => {
      calls++;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "convert", name: "submit_outcome_plan", arguments: {
        schema: "agentloop.planDraft/v2", shape: "single_leaf", leaves: [{ key: "deck", objective,
          targetIds: ["deck"], role: "produce", execution: { kind: "skills", bindings: [{ skillId: "discovered:pptx",
            role: "primary_builder", reason: "Build the requested PPTX using the existing HTML source." }] } }],
      } }] };
    },
  }, { }).plan(task);
  const plan = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal,
    availableSkills: skills, availableToolNames: new Set(names), availableTools: registeredTestTools(new Set(names)),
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

test("v2 prior PDF merge preserves the selected inputs and their requested order", async () => {
  const goal = "你把第二部分和第三部分合并为一个文件，第二部分在前";
  const resolution: ConversationTurnResolution = {
    schema: "agentloop.conversationTurnResolution/v3", source: "model_guarded", mode: "execute",
    relation: "refine_prior", targetRunId: "prior",
    inputs: [{ kind: "prior_artifact", runId: "prior", path: "outputs/part2.pdf" }], effectiveGoal: goal,
    taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true,
      deliverables: [{ targetId: "merged", purpose: goal, expectedArtifactCount: 1, action: "transform",
        kind: "document", format: "pdf", surface: "workspace_artifact" }] },
    evidenceStrategy: "none", evidenceDemand: "none",
    userConstraints: [], memoryAction: "none", memoryIntents: [],
  };
  const understanding = understandTask({ objective: goal, evidenceDemand: "none", sourceArtifactKind: "document",
    resolvedTaskIntent: resolution.taskIntent });
  const selected = selectPlanningSkillRoles(await documentSkills, understanding, []);
  const skills = selected.map(({ skill }) => skill);
  const names = ["load_skill", "computer_read_file", "computer_write_file", "computer_run_command", "verify_artifact_acceptance"];
  const tools = registeredTestTools(names).map(tool => ({ ...tool, ...(tool.name === "verify_artifact_acceptance" ? {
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
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: { contextWindowTokens: 40000, maxOutputTokens: 4096 },
    complete: async () => { calls++; return { content: "", finishReason: "tool_calls", toolCalls: [{
      id: "merge", name: "submit_outcome_plan", arguments: { schema: "agentloop.planDraft/v2", leaves: [{
        key: "merge", objective: "Merge outputs/part2.pdf followed by outputs/part3.pdf, preserving this order.",
        targetIds: ["merged"], execution: { kind: "skills", bindings: [{ skillId: "discovered:pdf", role: "primary_builder",
          reason: "Native PDF merge with the requested order." }], additionalCapabilityIds: ["workspace_file_read", "workspace_command_computation", "workspace_artifact_write"] },
      }] },
    }] }; },
  }).plan(task);
  const plan = admitPlan({ runId, canonicalState: task.canonicalState, proposal, availableSkills: skills,
    availableToolNames: new Set(names), availableTools: tools, availableCapabilities: capabilities });
  assert.equal(calls, 1);
  assert.equal(plan.steps.length, 1);
  assert.deepEqual(plan.steps[0]!.skillIds, ["discovered:pdf"]);
  assert.deepEqual(plan.steps[0]!.executionBinding.targetIds, ["merged"]);
  assert.match(plan.steps[0]!.objective, /part2.pdf followed by outputs\/part3.pdf/);
  assert.equal(task.canonicalState.intent.userInput, goal);
});

async function splitTransformationTask(input: "prior" | "uploaded" = "prior", grouped = false,
  uploadedOutputAction: "create" | "transform" = "transform"): Promise<TaskSpec> {
  const goal = "把合并好的文件平均拆成三份";
  const deliverables = (grouped ? ["parts"] : ["part-1", "part-2", "part-3"]).map(targetId => ({
    targetId, purpose: `Split output ${targetId}`, expectedArtifactCount: grouped ? 3 : 1,
    action: input === "uploaded" ? uploadedOutputAction : "create", kind: "document" as const, format: "pdf", surface: "workspace_artifact" as const,
  }));
  const resolution: ConversationTurnResolution = {
    schema: "agentloop.conversationTurnResolution/v3", source: "model_guarded", mode: "execute", relation: "refine_prior",
    effectiveGoal: goal,
    ...(input === "prior" ? { targetRunId: "prior", inputs: [{ kind: "prior_artifact", runId: "prior", path: "merged.pdf" }] } : { inputs: [{ kind: "upload", id: "source" }] }),
    taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "transform_artifact", requiresExecution: true, deliverables },
    evidenceStrategy: "none", evidenceDemand: "none",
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
    availableSkills: skills, availableToolNames: names, availableTools: registeredTestTools(names),
    availableCapabilities: [...planningCapabilitiesFromTools(registeredTestTools(names)), ...planningCapabilitiesFromSkills(skills)],
    ...(input === "uploaded" ? { sources: [source] } : {}),
    conversationWorkingSet: { schema: "conversation.workset/v1", conversationId: "conversation", runCount: 1,
      planCursors: [], failedBoundaries: [], recommendedCapabilities: { skillIds: [], capabilityIds: [] },
      reusableArtifacts: [{ runId: "prior", path: "merged.pdf", name: "merged.pdf", mimeType: "application/pdf", bytes: 1024, sourceTool: "computer_run_command", reusable: true }] },
  };
}

function splitDraft(task: TaskSpec, shape: "single_leaf" | "multi_deliverable" | "recovery_patch" = "multi_deliverable",
  bindPdfSkill = true): PlanDraftV2Input {
  return { schema: "agentloop.planDraft/v2", shape, leaves: [{
    key: "split", objective: "Split the selected PDF into three nonempty files in the original page order.",
    targetIds: Object.keys(task.canonicalState.targets), role: shape === "recovery_patch" ? "repair" : "produce",
    execution: bindPdfSkill
      ? { kind: "skills", bindings: [{ skillId: "discovered:pdf", role: "primary_builder", reason: "Native PDF transformation." }],
          additionalCapabilityIds: ["workspace_file_read", "workspace_artifact_write"] }
      : { kind: "capabilities", capabilityIds: ["workspace_file_read", "workspace_artifact_write", "artifact_acceptance"] },
    ...(task.sources?.length ? { inputs: [{ kind: "uploaded_source", id: task.sources[0]!.id }] } : { inputs: [{ kind: "selected_file", id: selectedFiles(task.canonicalState.intent.turnResolution)[0]!.id }] }),
  }] };
}

test("uploaded PDF transform binds its format Skill when the new output is classified as create", async () => {
  const task = await splitTransformationTask("uploaded", false, "create"); let calls = 0;
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 },
    complete: async request => {
      calls++;
      if (calls === 2) assert.match(request.runtimeContext?.content ?? "", /Eligible primary-builder Skill IDs:.*discovered:pdf/u);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `plan-${calls}`, name: "submit_outcome_plan",
        arguments: splitDraft(task, "single_leaf", calls > 1) }] };
    },
  }).plan(task);
  const plan = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal,
    availableSkills: task.availableSkills, availableToolNames: new Set(task.availableToolNames),
    availableTools: task.availableTools, availableCapabilities: task.availableCapabilities,
    availableUploadedSourceIds: task.sources!.map(source => source.id) });
  assert.equal(calls, 2, "an unbound native PDF transformation is rejected and gets one targeted binding repair");
  assert.deepEqual(plan.steps[0]!.skillIds, ["discovered:pdf"]);
});

function admitDraft(task: TaskSpec, draft: PlanDraftV2Input) {
  return admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal: compilePlanDraft(draft, task),
    availableSkills: task.availableSkills, availableToolNames: new Set(task.availableToolNames),
    availableTools: task.availableTools, availableCapabilities: task.availableCapabilities,
    ...(task.sources ? { availableUploadedSourceIds: task.sources.map(source => source.id) } : {}) });
}
for (const input of ["prior", "uploaded"] as const) for (const grouped of [false, true]) {
  test(`v2 native PDF transformation owns all three outputs once (${input}, grouped=${grouped})`, async () => {
    const task = await splitTransformationTask(input, grouped); let calls = 0;
    const proposal = await new GraphDecisionRuntime(testPlanner, { limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 },
      complete: async request => {
        calls++;
        assert.ok(request.tools.some(tool => tool.name === "submit_outcome_plan"));
        assert.match(request.systemPrompt, /Test planner for work_graph/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: splitDraft(task) }] };
      },
    }).plan(task);
    const plan = admitPlan({ runId: task.runId, canonicalState: task.canonicalState, proposal,
      availableSkills: task.availableSkills, availableToolNames: new Set(task.availableToolNames),
    availableTools: task.availableTools, availableCapabilities: task.availableCapabilities,
      ...(task.sources ? { availableUploadedSourceIds: ["source"] } : {}) });
    assert.equal(calls, 1);
    assert.equal(plan.steps.length, 1);
    assert.deepEqual(plan.steps[0]!.executionBinding.targetIds, Object.keys(task.canonicalState.targets));
    assert.equal(plan.steps[0]!.executionBinding.artifactTargets!.length, 3);
    assert.deepEqual(plan.steps[0]!.skillIds, ["discovered:pdf"]);
    if (input === "uploaded") assert.deepEqual(plan.steps[0]!.executionBinding.requiredUploadedSourceIds, ["source"]);
  });
}
for (const shape of ["single_leaf", "recovery_patch"] as const) {
  test(`v2 native multi-output draft compiles ${shape} without losing any output`, async () => {
    const task = await splitTransformationTask();
    const plan = admitDraft(task, splitDraft(task, shape));
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0]!.executionBinding.artifactTargets!.length, 3);
  });
}
test("v2 Admission rejects a missing requested output without weakening the remaining targets", async () => {
  const task = await splitTransformationTask(), draft = splitDraft(task);
  draft.leaves[0]!.targetIds = ["part-1", "part-2"];
  assert.throws(() => admitDraft(task, draft), /part-3/);
  assert.equal(Object.keys(task.canonicalState.targets).length, 3);
});
test("v2 binds only the chosen workflow and Admission retains the user's explicit method requirement", async () => {
  const goal = "Use the chosen workflow to explain the supplied value.";
  const resolution: ConversationTurnResolution = { schema: "agentloop.conversationTurnResolution/v3", mode: "execute",
    relation: "new_goal",  effectiveGoal: goal, source: "model",
    taskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "answer", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: goal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }] },
    evidenceStrategy: "none", evidenceDemand: "none", inputs: [],
    userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [{ kind: "skill", reference: "required" }] };
  const skills = [{ id: "required", name: "required", description: "Required workflow." },
    { id: "candidate", name: "candidate", description: "Optional workflow." }] as PrivateSkill[];
  const state = createCanonicalRunState({ runId: "mandatory-v2", userInput: goal,
    understanding: understandTask({ objective: goal, resolvedTaskIntent: resolution.taskIntent }), turnResolution: resolution });
  const task: TaskSpec = { runId: state.runId, canonicalState: state, availableSkills: skills, availableToolNames: ["load_skill"], availableTools: registeredTestTools(["load_skill"]) };
  const draft: PlanDraftV2Input = { schema: "agentloop.planDraft/v2", leaves: [{ key: "explain", objective: goal, targetIds: ["answer"],
    execution: { kind: "conversation" } }] };
  assert.throws(() => admitDraft(task, draft), /required|workflow|Skill/i);
  draft.leaves[0]!.execution = { kind: "skills", bindings: [{ skillId: "required", role: "support", reason: "The user explicitly chose this workflow." }] };
  let calls = 0;
  const proposal = await new GraphDecisionRuntime(testPlanner, { limits: { contextWindowTokens: 50000, maxOutputTokens: 4096 },
    complete: async () => { calls++; return { content: "", finishReason: "tool_calls",
      toolCalls: [{ id: "plan", name: "submit_outcome_plan", arguments: draft }] }; } }).plan(task);
  const plan = admitPlan({ runId: task.runId, canonicalState: state, proposal, availableSkills: skills, availableToolNames: new Set(["load_skill"]), availableTools: registeredTestTools(new Set(["load_skill"])) });
  assert.equal(calls, 1);
  assert.deepEqual(plan.steps[0]!.skillIds, ["required"]);
  assert.deepEqual(proposal.selectedSkillIds, ["required"]);
});

test("document processing is offered independently of producing a document", async () => {
  const source = { id: "document", originalName: "field.pdf", extension: ".pdf", mimeType: "application/pdf",
    byteSize: 22, sha256: "a".repeat(64), status: "ready" as const, chunkCount: 2, truncated: false };
  const understanding = understandTask({ objective: "总结一下内容要点", evidenceDemand: "source_grounded", uploadedSources: [source] });
  const roles = selectPlanningSkillRoles(await documentSkills, understanding, [], [source]);
  assert.equal(roles.find(item => item.skill.name === "pdf")?.selection.role, "source_provider");
});
