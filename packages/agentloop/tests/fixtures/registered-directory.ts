import { withPlanFixture } from "./compiled-plan.ts";
import { testDecisions } from "./in-memory-decisions.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "./resolver-only-policy.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RunService } from "../../src/runtime/run-service.ts";
import { SkillService } from "../../src/skills/skill-service.ts";
import { ArtifactRegistrationService } from "../../src/runtime/artifact-registration.ts";
import type { AppDatabase } from "../../src/storage/database.ts";
import type { FileRuntimeArchiveStore } from "../../src/storage/runtime-record-maintenance.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor, singleStepTestPlanner } from "../runtime-test-helpers.ts";

export const goal = "你把这个 skill 给我打包成 zip 文件。我要下载下来";
export const paths = ["SKILL.md", "scripts/render_route_svg.py", "references/route_svg.md", "demo/route.json", "demo/route_demo.svg", "evals/evals.json"]
  .map(name => "自驾规划/" + name);

export async function seedDirectory(database: AppDatabase, workspaceRoot: string, artifactArchiveStore: FileRuntimeArchiveStore) {
  let answer = "早先的路线图已完成。";
  const runs = withPlanFixture({ decisions: { ...testDecisions, workPolicy: RESOLVER_ONLY_TEST_POLICY }, database, workspaceRoot, artifactArchiveStore, skills: new SkillService(database),
    compiledPlan: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: answer, finishReason: "stop", toolCalls: [] }) }) });
  const first = await runs.execute("owner", "请介绍自驾路线图");
  const conversationId = first.conversationId!;
  answer = "已制作自驾规划 Skill，保存在工作区 自驾规划/ 目录。文件包括 " + paths.join("、");
  const prior = await runs.execute("owner", "能不能帮我制作一个自驾规划的 skill？", { conversationId });
  const root = join(workspaceRoot, "conversations", conversationId);
  for (const path of [...paths, "自驾规划/scripts/__pycache__/temp.pyc", "旧路线.svg"]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path + " fixture");
  }
  const registrations = new ArtifactRegistrationService(database, artifactArchiveStore);
  const files = await registrations.register({ owner: "owner", runId: prior.id, workspaceRoot: root, files: paths.map(path => ({ path })) });
  return { root, prior, conversationId, files };
}
