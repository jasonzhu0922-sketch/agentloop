import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { parseEnv } from "node:util";
import { AppDatabase, RunService, SkillService, LlmProviderRegistry } from "../../packages/agentloop/src/index.ts";
import { CanonicalRunStateRepository } from "../../packages/agentloop/src/runtime/canonical-run-state-repository.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor, singleStepTestPlanner } from "../../packages/agentloop/tests/runtime-test-helpers.ts";

// All model-visible content is synthetic. The original Run is never resumed.
const env = parseEnv(await readFile("apps/agentloop-multi-runtime/.env", "utf8"));
const configuration=JSON.parse(await readFile("apps/agentloop-multi-runtime/config/llm-providers.json","utf8"));
const key="deepseek-v4-flash";
const registry=LlmProviderRegistry.fromConfigObject(configuration,env);
console.log(configuration.models[key].providerModel);
const root = resolve("verification/resolver-method-24493dde/probes/" + Date.now());
await mkdir(root, { recursive: true });
const database = new AppDatabase(join(root, "runtime.sqlite"));
try {
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const seed = new RunService({ database, workspaceRoot, skills: new SkillService(database),
    plannerFactory: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ finishReason: "stop", toolCalls: [],
      content: "合成样本分析结论：甲组平均分 86，乙组平均分 79，甲组高 7 分。两组样本各 10 个。仅反映样本内差异，不足以推断因果。建议统一评分尺度并复核异常项。" }) }) });
  const prior = await seed.execute("owner", "分析虚构样本的两组打分差异");
  await seed.closeRunEvents();
  const skills = new SkillService(database, { packageStoreRoot: join(root, "packages"),
    skillPackageRoots: ["docx","xlsx","pptx","pdf"].map(name=>resolve("packages/agentloop-skills/skills",name)) });
  const catalogSkills=await skills.refreshSkillDirectory();
  console.log("Available skills",catalogSkills.map(s=>s.name));
  if(!catalogSkills.some(s=>s.name==="docx")) throw Error("Missing document Skill");
  const adapter=registry.create(key);
  const runs=new RunService({database,workspaceRoot,skills,promptLayout:"history-prefix-v1",modelFactory:()=>adapter,plannerFactory:()=>({plan:async task=>{
    console.log("plan boundary",task.explicitlyRequiredSkillIds,task.canonicalState.intent.requiredToolSourceIds);
    throw Error("Stop at Plan");
  }})});
  for (const user of ["请务必使用 docx 这个 Skill，生成 docx 格式的报告。","必须通过名为 docx 的 MCP 服务生成 docx 格式的文件，不能换别的服务。"]){
    const run=await runs.startConversation("owner","根据给定事实（甲组86分、乙组79分）写一页分组对比报告。"+user,{allowDangerousTools:false});
    await runs.whenRunIdle(run.id);
    const events=await runs.events("owner",run.id);
    for (const e of events) if(["conversation.turn.resolved","conversation.turn.resolution_rejected","planning.capability.unavailable","run.failed"].includes(e.type))
       console.log(e.type,JSON.stringify(e.data.requiredCapabilityReferences??e.data.missingCapabilities??e.data.fieldDiagnostics?.map(d=>d.code)??e.data.code));
  }
  await runs.closeRunEvents();
} finally {await database.close()}
