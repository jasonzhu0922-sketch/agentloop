import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { parseEnv } from "node:util";
import { AppDatabase, RunService, SkillService, LlmProviderRegistry } from "../../packages/agentloop/src/index.ts";
import { CanonicalRunStateRepository } from "../../packages/agentloop/src/runtime/canonical-run-state-repository.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor, singleStepTestPlanner } from "../../packages/agentloop/tests/runtime-test-helpers.ts";

// All model-visible content is synthetic. The original Run is never resumed.
const env = parseEnv(await readFile("apps/agentloop-multi-runtime/.env", "utf8"));
const response = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", { method: "POST",
  headers: { authorization: "Bearer " + env.RUNTIME_DISPATCH_TOKEN, "content-type": "application/json" },
  body: JSON.stringify({ runtimeId: "general-01" }), signal: AbortSignal.timeout(8000) });
if (!response.ok) throw Error("Model catalog HTTP " + response.status);
const catalog = await response.json();
const key = "model-906bf7da";
if (!catalog.configuration.models[key]) throw Error("archived model key unavailable");
console.log(catalog.configuration.models[key].providerModel);
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const root = resolve("verification/resolver-6ae22d1f/live/" + Date.now());
await mkdir(root, { recursive: true });
const database = new AppDatabase(join(root, "runtime.sqlite"));
try {
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const seed = new RunService({ database, workspaceRoot, skills: new SkillService(database),
    plannerFactory: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ finishReason: "stop", toolCalls: [],
      content: "合成样本分析结论：甲组平均分 86，乙组平均分 79，甲组高 7 分。两组样本各 10 个。仅反映样本内差异，不足以推断因果。建议统一评分尺度并复核异常项。" }) }) });
  const uploads = await Promise.all(["unrelated.csv","scores.csv"].map((originalName,i)=>seed.uploadSource("owner", {
    originalName, content: Buffer.from(i?"group,count,mean\nA,10,86\nB,10,79\n":"name,value\nX,1\n") })));
  const prior = await seed.execute("owner", "分析虚构样本的两组打分差异",{sourceIds:uploads.map(x=>x.id)});
  await seed.closeRunEvents();
  if(prior.status!=="completed")throw Error("synthetic seed failed "+prior.errorCode);
  // Simulate the two persisted, misclassified historical failures. No original data is used.
  const history = new RunService({database,workspaceRoot,skills:new SkillService(database),modelFactory:()=>({limits:TEST_MODEL_LIMITS,complete:async view=>{
    const name=view.tools[0].name;
    const method={kind:"tool_source",reference:"docx"};
    const args=name==="resolve_conversation_turn"?{mode:"execute",relation:"new_goal",effectiveGoal:"将虚构的分组分析制成文档",uploadIds:[uploads[1].id],
      taskIntent:{deliverables:[{purpose:"分组分析报告",format:"docx"}]},evidenceStrategy:"source_grounded",requiredCapabilityReferences:[method]}
      :{edits:[{pointer:"/requiredCapabilityReferences/0",value:{...method,instructionQuote:"docx 格式"}}]};
    return {content:"",finishReason:"tool_calls",toolCalls:[{id:"seed",name,arguments:args}]};
  }})});
  for(const text of ["把结果生成一份分析报告文件，docx 格式","让你生成 docx 格式的文件"]){
    const past=await history.executeConversation("owner",text,{conversationId:prior.conversationId});
    if(past.errorCode!=="CAPABILITY_UNAVAILABLE")throw Error("historical fixture "+past.status+" "+past.errorCode);
  }
  await history.closeRunEvents();
  const skills = new SkillService(database, { packageStoreRoot: join(root, "packages"),
    skillPackageRoots: ["docx","xlsx","pptx","pdf"].map(name=>resolve("packages/agentloop-skills/skills",name)) });
  const catalogSkills=await skills.refreshSkillDirectory();
  console.log("Available skills",catalogSkills.map(s=>s.name));
  if(!catalogSkills.some(s=>s.name==="docx")) throw Error("Missing document Skill");
  const {prepareRuntimeExecutor,verifyRuntimeExecutor}=await import("../../packages/agentloop/src/computer/runtime-executor.ts");
  const runtimeExecutor=await prepareRuntimeExecutor({id:"method-regression",sandbox:{mode:"required"},nodeModules:["docx"]});
  if(runtimeExecutor.backend.kind!=="sandbox") throw Error("isolation required");
  await verifyRuntimeExecutor(runtimeExecutor,{workspaceRoot,nodeModules:["docx"]});
  const runs = new RunService({ database, workspaceRoot, skills, runtimeExecutor,
    modelFactory: () => registry.create(key), defaultModelKey: key,
    stepCandidateControl: true, promptLayout: "history-prefix-v1", maxSteps: 10 });
  const started = await runs.startConversation("owner", "把分析结果生成一份分析报告文件，docx 格式", { conversationId: prior.conversationId, modelKey: key, allowDangerousTools: true });
  const timer = setTimeout(() => runs.cancel("owner", started.id), 180_000);
  try { await runs.whenRunIdle(started.id); } finally { clearTimeout(timer); }
  const run = await runs.get("owner", started.id);
  const events = await runs.events("owner", run.id);
  const state = await new CanonicalRunStateRepository(database).get(run.id).catch(()=>undefined);
  const artifacts = await runs.processArtifacts("owner", run.id);
  const file = artifacts.find(f => f.path.endsWith(".docx") && f.registration);
  const bytes = file && (await runs.readProcessArtifact("owner", run.id, file.id)).content;
  if (bytes) await writeFile(join(root,"download.docx"),bytes);
  const x=state?.intent?.turnResolution;
  const report={runId:run.id,status:run.status,reference:x?.requiredCapabilityReferences,sourceIds:state?.intent.requiredToolSourceIds,
    prior:x?.targetRunId===prior.id,input:x?.inputMode,outputs:x?.taskIntent.deliverables,
    requests:events.filter(e=>e.type==="model.request.completed").map(({data:d})=>[d.purpose??d.phase,d.usage?.inputTokens,d.usage?.outputTokens]),
    steps:events.filter(e=>/rejected|unavailable|plan.proposed|failed|skill.loaded|tool.planned|assessment.completed/.test(e.type)).map(({type,data:d})=>[type,d.selectedSkillIds??d.toolName??d.code??d.category]),download:bytes?.length};
  console.log(root,JSON.stringify(report).slice(0,1350));await writeFile(join(root,"summary.json"),JSON.stringify(report,null,2));
  await runs.closeRunEvents();
} finally {await database.close()}

