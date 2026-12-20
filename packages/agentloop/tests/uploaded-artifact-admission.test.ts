import { registeredTestTools } from "./registered-runtime-tools.ts";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { admitPlan } from "../src/planning/admission.ts";
import type { TaskSpec } from "../src/planning/contracts.ts";
import { compilePlanDraft } from "../src/planning/planner.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";

test("an uploaded design and a presentation builder admit a grounded leaf without a redundant source receipt", async () => {
  const goal = "基于附件给我生成一份游戏介绍PPT";
  const source = { id: "design", originalName: "设计稿.md", mimeType: "text/markdown", extension: ".md",
    byteSize: 12000, sha256: "a".repeat(64), status: "ready" as const, chunkCount: 1, truncated: false };
  const inspected = await inspectSkillPackage(resolve(import.meta.dirname, "../../agentloop-skills/skills/pptx"));
  const skill = { id: "discovered:pptx", name: "pptx", description: inspected.description, agentLoop: inspected.agentLoop } as PrivateSkill;
  const understanding = understandTask({ objective: goal, evidenceDemand: "source_grounded", uploadedSources: [source],
    resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
      deliverables: [{ targetId: "game-intro-pptx", purpose: goal, action: "create", kind: "presentation", format: "pptx", surface: "workspace_artifact", expectedArtifactCount: 1 }] } });
  const canonicalState = createCanonicalRunState({ runId: "game-presentation", userInput: goal, understanding });
  const availableToolNames = ["read_source", "load_skill", "computer_write_file", "computer_read_file", "computer_run_command", "verify_artifact_acceptance"];
  const task: TaskSpec = { runId: "game-presentation", canonicalState, sources: [source], availableToolNames, availableTools: registeredTestTools(availableToolNames), availableSkills: [skill] };
  const draft = { schema: "agentloop.planDraft/v2", leaves: [{ key: "deck", role: "produce", objective: goal,
    inputs: [{ kind: "uploaded_source", id: source.id }], targetIds: ["game-intro-pptx"],
    execution: { kind: "skills", bindings: [{ skillId: skill.id, role: "primary_builder", reason: "制作游戏介绍演示文稿" }], additionalCapabilityIds: ["uploaded_source_read"] } }] };
  const proposal = compilePlanDraft(draft, task);
  const admit = (availableUploadedSourceIds: string[]) => admitPlan({ runId: task.runId, proposal, canonicalState, availableSkills: [skill],
    availableToolNames: new Set(availableToolNames), availableTools: registeredTestTools(new Set(availableToolNames)), availableUploadedSourceIds });
  const [step] = admit([source.id]).steps;
  assert.deepEqual(step!.sourceConstraint?.requiredUploadedSourceIds, [source.id]);
  assert.ok(step!.evidenceContract?.requiredKinds.includes("source_summary"));
  assert.ok(step!.requiredCapabilities.includes("uploaded_source_read"));
  assert.throws(() => admit([]), /unavailable uploaded source/);
});
