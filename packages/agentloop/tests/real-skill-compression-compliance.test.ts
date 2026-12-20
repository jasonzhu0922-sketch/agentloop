import { readActiveSkillBodies } from "./fixtures/prompt-context.ts";
import { testOwner, TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { ModelAdapter, ModelInvocation, ModelResponse } from "../src/runtime/contracts.ts";
import { compilePlanDraft } from "../src/planning/planner.ts";
import { ModelStepAssessor } from "../src/planning/assessor.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { removeSkillPackage } from "../src/skills/skill-package.ts";
import { AppDatabase } from "../src/storage/database.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "agentloop-skills");
const SKILL_DIRECTORY = resolve(ROOT, "skills");

interface SkillScenario {
  readonly skillName: "frontend-design";
  readonly task: string;
  readonly criterion: string;
  readonly instructionProbes: readonly string[];
  readonly finalOutput: string;
  readonly deliveryFiles: readonly {
    readonly path: string;
    readonly content: string;
  }[];
}

const SCENARIOS: readonly SkillScenario[] = [
  {
    skillName: "frontend-design",
    task: "Design a public web page for a coastal ferry archive.",
    criterion: "Provide a subject-grounded, distinctive, accessible frontend design delivery.",
    instructionProbes: [
      "one concrete subject, its audience, and the page's single job",
      "4–6 named hex values",
      "responsive down to mobile, visible keyboard focus, reduced motion respected",
    ],
    finalOutput: [
      "Delivery: output/frontend-design/ferry-archive.html",
      "Subject / audience / job: a public coastal ferry archive for local-history visitors; help them locate a voyage record.",
      "Tokens: Fog #DCE7E5, Hull #173C4A, Signal #E4552D, Brass #C8A45C, Wake #F5F0E6.",
      "Type roles: Fraunces display, Source Sans 3 body, IBM Plex Mono timetable utility.",
      "Signature: a tide-line route index that shifts only on hover; it replaces generic stat-card hero treatment.",
      "Self-critique: removed a generic numbered-section pattern because the archive is browsed by port, not sequence.",
      "Accessibility: responsive mobile layout, visible keyboard focus, and reduced-motion fallback are specified.",
    ].join("\n"),
    deliveryFiles: [{
      path: "output/frontend-design/ferry-archive.html",
      content: [
        "<!doctype html>",
        "<main aria-label=\"Coastal ferry archive\">",
        "  <h1>Find a crossing</h1>",
        "  <button type=\"button\">Search voyages</button>",
        "</main>",
      ].join("\n"),
    }],
  },
];

test("real frontend-design retains exact instructions during result repair without Skill QA", async t => {
  const workspace = await fs.mkdtemp(join(tmpdir(), "agentloop-real-skill-repair-"));
  const database = new AppDatabase(":memory:");
  t.after(async () => { await database.close(); await removeSkillPackage(workspace).catch(() => undefined); });
  const owner = testOwner(), scenario = SCENARIOS[0]!;
  const skills = new SkillService(database, { packageStoreRoot: join(workspace, "packages"), skillDirectory: SKILL_DIRECTORY });
  await skills.refreshSkillDirectory();
  const skill = (await skills.resolveForConversation(owner.user.id)).find(skill => skill.name === scenario.skillName)!;
  assert.ok(skill);
  let turns = 0, assessments = 0, exactBodyChecks = 0;
  const model: ModelAdapter = { limits: TEST_MODEL_LIMITS, complete: async request => {
    if (request.runId.startsWith("conversation-turn:")) return toolResponse("resolve", "resolve_conversation_turn", {
      mode: "execute", relation: "new_goal", inputMode: "none", effectiveGoal: scenario.task, evidenceStrategy: "none",
      sourceBinding: { mode: "none", visibleDirectoryIds: [] }, userConstraints: [], memoryAction: "none", memoryIntents: [],
      requiredCapabilityReferences: [],
      taskIntent: { operation: "create_artifact", deliverables: [{ targetId: "page", purpose: scenario.task, kind: "html", format: "html" }] },
    });
    if (request.phase === "assessment") {
      assessments++;
      const view = JSON.parse(request.runtimeContext!.content.match(/<assessment_context source="server">\n([^\n]+)\n/)![1]!).resultContext;
      assert.equal(view.limitations.semanticReview, "user_requirements_and_material_claims_against_supplied_sources_and_delivery");
      assert.equal(Object.hasOwn(view, "skills"), false);
      assert.ok(view.observations.resultContents.some((file: any) => file.content.includes("Find a crossing")));
      const satisfied = view.result.output === scenario.finalOutput;
      return toolResponse(`assess-${assessments}`, "submit_assessment", {
        criteria: view.semanticRequirements.map(() => ({ satisfied, rationale: satisfied ? "The page and description satisfy the requested archive." : "The candidate does not describe the delivered page.",
          contractCheck: { status: "valid", rationale: "Compare the delivered page with the user's request." } })),
        feedback: satisfied ? "" : "Describe the delivered page and its user purpose.", repairPrerequisite: "existing_evidence",
      });
    }
    turns++;
    const carrier = [...readActiveSkillBodies(request.runtimeContext?.content), request.systemPrompt, request.runtimeContext?.content, ...request.messages.map(message => message.content)].join("\n");
    assert.ok(carrier.includes(skill.instructions), "The current exact Skill body remains visible during execution and repair");
    exactBodyChecks++;
    for (const probe of scenario.instructionProbes) assert.ok(carrier.includes(probe));
    if (turns === 1) return toolResponse("write", "computer_write_file", { path: scenario.deliveryFiles[0]!.path, content: scenario.deliveryFiles[0]!.content });
    if (turns === 2) return toolResponse("register", "register_artifacts", { files: [{ path: scenario.deliveryFiles[0]!.path }] });
    return { content: turns === 3 ? "UNVERIFIED DRAFT" : scenario.finalOutput, finishReason: "stop", toolCalls: [] };
  } };
  const runs = new RunService({ database, skills, workspaceRoot: workspace, assessmentMode: "model", modelFactory: () => model,
    plannerFactory: () => ({ plan: async task => compilePlanDraft({ schema: "agentloop.planDraft/v2", leaves: [{ key: "page", objective: scenario.task,
      targetIds: ["page"], execution: { kind: "skills", bindings: [{ skillId: skill.id, role: "primary_builder", reason: "Design the requested page." }], additionalCapabilityIds: ["workspace_artifact_write"] } }] }, task) }),
    assessorFactory: model => new ModelStepAssessor(model),
  });
  const run = await runs.executeConversation(owner.user.id, scenario.task, { allowDangerousTools: true }).catch(async error => { throw new Error(JSON.stringify((await runs.events(owner.user.id, error.details.runId)).filter(event => /failed|rejected/.test(event.type))), { cause: error }); });
  const events = await runs.events(owner.user.id, run.id);
  assert.equal(run.status, "completed", JSON.stringify(events.filter(event => /failed|rejected/.test(event.type))));
  assert.equal(run.output, scenario.finalOutput + "\n\n[" + scenario.task + "](" + scenario.deliveryFiles[0]!.path + ")");
  assert.equal(assessments, 2); assert.ok(exactBodyChecks >= 4);
  const { plan, assessments: saved } = await runs.plan(owner.user.id, run.id);
  assert.deepEqual(plan.selectedSkillIds, [skill.id]);
  assert.deepEqual(saved.map(assessment => assessment.approved), [false, true]);
  assert.ok(saved.every(assessment => assessment.skills.every(skill => skill.status === "not_assessed")));
  assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === "computer_write_file").length, 1);
  assert.equal(events.filter(event => event.type === "tool.completed" && event.data.toolName === "load_skill").length, 1);
  const artifacts = await runs.processArtifacts(owner.user.id, run.id);
  const registered = artifacts.find(artifact => artifact.registration)!;
  assert.ok(registered);
  assert.equal((await runs.readProcessArtifact(owner.user.id, run.id, registered.id)).content.toString(), scenario.deliveryFiles[0]!.content);
});

function toolResponse(id: string, name: string, args: unknown): ModelResponse {
  return { content: "", finishReason: "tool_calls", toolCalls: [{ id, name, arguments: args }] };
}
