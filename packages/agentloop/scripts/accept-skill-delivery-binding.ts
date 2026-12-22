import { OPEN_WORK_POLICY } from "../src/runtime/work-policy.ts";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
/** Isolated real-model + live Report Skill acceptance. Never modifies the host application's installation or DB.
 * node packages/agentloop/scripts/accept-skill-delivery-binding.ts <report-agent-root> <output-directory> [model-key ...]
 */
import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { AppDatabase } from "../src/storage/database.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { LlmProviderRegistry } from "../src/runtime/provider-registry.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { acceptedCanonicalDelivery } from "../src/runtime/canonical-run-state.ts";

const [application, destination, ...keys] = process.argv.slice(2);
assert.ok(application && destination, "report-agent root and isolated destination are required");
const root = resolve(application), output = resolve(destination);
await mkdir(output, { recursive: true });
const source = await readFile(join(root, "config/llm-providers.json"), "utf8");
const registry = LlmProviderRegistry.fromConfigObject(JSON.parse(source), process.env);
const skillRoot = join(output, "skills/prepay-overdue-report");
await cp(join(root, "skills/prepay-overdue-report"), skillRoot, { recursive: true });
const manifestPath = join(skillRoot, "agentloop.executors.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
manifest.executors.find((entry: any) => entry.id === "report").actions.find((action: any) => action.id === "generate").deliveryOutputs = [{ id: "report", pathInputs: ["output"] }];
await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
const results: any[] = [];
for (const [index, modelKey] of (keys.length ? keys : ["model-286c245e", "model-3eba18f1"]).entries()) {
  const directory = join(output, `sample-${index + 1}`);
  await mkdir(directory, { recursive: true });
  await mkdir(join(directory, "workspace"), { recursive: true });
  const database = new AppDatabase(join(directory, "runtime.sqlite"));
  const skills = new SkillService(database, { skillPackageRoots: [skillRoot], packageStoreRoot: join(directory, "packages") });
  await skills.refreshSkillDirectory();
  const realModel = registry.create(modelKey);
  let modelRequests = 0;
  const model = Object.create(realModel);
  for (const method of ["complete", "streamComplete"] as const) if (typeof realModel[method] === "function") {
    model[method] = async (request: any, ...args: any[]) => {
      await writeFile(join(directory, `model-request-${++modelRequests}-${request.phase}.json`), JSON.stringify(request, null, 2));
      return (realModel[method] as Function).call(realModel, request, ...args);
    };
  }
  const runs = new RunService({ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY }, database, skills, workspaceRoot: join(directory, "workspace"),
    modelFactory: () => model, defaultModelKey: modelKey, maxSteps: 12, maxRounds: 2,
    timeZone: "Asia/Shanghai", computerExecutableAliases: { python3: join(root, ".venv/bin/python") },
    computerCommandEnvironment: { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: join(root, "python"), REPORT_AGENT_CONNECTOR_CONFIG: join(root, "config/connectors.json") },
    systemPrompt: "你是报告助手。按用户给出的账套与期间调用所选 Skill 的固定动作取数并交付 DOCX。先 load_skill，使用声明的动作工具，不重建命令。正式输出按 action 的 deliveryOutputs 契约，用 deliveryBindings 选择当前准入 targetId 和 outputId；Runtime 在成功执行后绑定真实版本，无需 work_product_progress。生成成功后不要重复生成。独立验收后给出简短真实结论，保留视觉渲染不可用等真实限制。只有 dataMode=mock 时才称模拟数据。",
    runEventLogSink: entry => { if (/plan.step.started|tool.completed|run.completed|run.failed|candidate.rejected/.test(entry)) console.log(entry.slice(0, 400)); },
  });
  const sample: any = { modelKey, startedAt: new Date().toISOString() };
  results.push(sample);
  try {
    const run = await runs.executeConversation("binding-acceptance-owner", "生成账套1301在 2026年10月的预付账款超期提示报告", { allowDangerousTools: true });
    const events = await runs.events("binding-acceptance-owner", run.id);
    const state = await new CanonicalRunStateRepository(database).get(run.id);
    await writeFile(join(directory, "events.json"), JSON.stringify(events, null, 2));
    await writeFile(join(directory, "canonical-state.json"), JSON.stringify(state, null, 2));
    const actions = events.filter(event => event.type === "tool.completed" && event.data.invokedToolName?.toString().startsWith("skill_"));
    const bindings = events.filter(event => event.type === "artifact.delivery_binding.observed");
    const finalDeclarations = events.filter(event => event.type === "assistant.committed" && /<work_product_progress>/.test(String(event.data.content)));
    const receipt = actions.length ? JSON.parse(String(actions[0].data.result)) : undefined;
    const business = receipt ? JSON.parse(receipt.stdout) : undefined;
    Object.assign(sample, { runId: run.id, status: run.status, errorCode: run.errorCode, finalOutput: run.output,
      actionCount: actions.length, runtimeBindingEvents: bindings, declarationCount: finalDeclarations.length,
      dataMode: business?.dataMode, recordCounts: business?.results?.map((item: any) => item.record_counts),
      assessmentCount: events.filter(event => event.type === "skill.compliance.assessed").length,
      assessmentModelCalls: events.filter(event => event.type === "model.request.completed" && event.data.phase === "assessment").length,
      targets: state.targets });
    assert.equal(run.status, "completed");
    assert.equal(actions.length, 1);
    assert.equal(finalDeclarations.length, 0);
    assert.ok(bindings.length > 0);
    assert.equal(business.dataMode, "live");
    assert.ok(Object.values(state.targets).some(target => target.surface === "workspace_artifact" && acceptedCanonicalDelivery(target) !== undefined));
    sample.acceptance = "passed";
  } catch (error) {
    sample.acceptance = "failed"; sample.error = error instanceof Error ? error.message.slice(0, 1000) : String(error);
    const row = await database.prepare("SELECT id FROM runs ORDER BY created_at DESC LIMIT 1").get() as { id: string } | undefined;
    if (row) {
      sample.runId ??= row.id;
      await writeFile(join(directory, "events.json"), JSON.stringify(await runs.events("binding-acceptance-owner", row.id), null, 2));
    }
    process.exitCode = 1;
  } finally {
    sample.finishedAt = new Date().toISOString();
    await database.close();
    await writeFile(join(output, "report.json"), JSON.stringify({ schema: "agentloop.skillDeliveryAcceptance/v1",
      configSha256: createHash("sha256").update(source).digest("hex"), scope: "isolated real planning, execution, live connectors and model Assessment; copied package adds explicit formal-output contract", results }, null, 2));
    console.log(JSON.stringify({ modelKey, acceptance: sample.acceptance, status: sample.status, runId: sample.runId, error: sample.error }));
  }
}
