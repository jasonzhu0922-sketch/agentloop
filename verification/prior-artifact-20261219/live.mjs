import { mkdtemp, realpath, mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { AppDatabase, RunService, SkillService, LlmProviderRegistry, prepareRuntimeExecutor, verifyRuntimeExecutor } from "../../packages/agentloop/src/index.ts";
import { FileRuntimeArchiveStore } from "../../packages/agentloop/src/storage/runtime-record-maintenance.ts";
import { ArtifactRegistrationService } from "../../packages/agentloop/src/runtime/artifact-registration.ts";
import { TEST_MODEL_LIMITS, approvingTestAssessor, singleStepTestPlanner } from "../../packages/agentloop/tests/runtime-test-helpers.ts";
import { verifyZipDelivery } from "../../packages/agentloop/src/acceptance/zip-delivery.ts";
const env = parseEnv(await readFile("apps/agentloop-multi-runtime/.env","utf8"));
const response = await fetch("http://127.0.0.1:8788/v1/internal/model-configuration", { method: "POST",
  headers: {authorization: "Bearer " + env.RUNTIME_DISPATCH_TOKEN, "content-type": "application/json"},
  body: JSON.stringify({runtimeId:"general-01"}), signal: AbortSignal.timeout(8000) });
if (!response.ok) throw Error("Model catalog HTTP " + response.status);
const catalog = await response.json(), key = "deepseek-v4-flash";
const registry = LlmProviderRegistry.fromConfigObject(catalog.configuration, catalog.credentials);
const root = await realpath(await mkdtemp(join(tmpdir(),"agentloop-packaging-")));
const workspaceRoot = join(root,"workspace");
await mkdir(workspaceRoot);
const python = execFileSync("python3",["-c","import sys;print(sys.executable)"],{encoding:"utf8"}).trim();
const runtimeExecutor = await prepareRuntimeExecutor({id:"isolated-directory",python,sandbox:{mode:"required"}});
await verifyRuntimeExecutor(runtimeExecutor,{workspaceRoot,pythonModules:["zipfile"]});
const database = new AppDatabase(join(root,"runs.db"));
const artifactArchiveStore = new FileRuntimeArchiveStore(join(root,"archive"));
try {
  const seed = new RunService({ database, workspaceRoot, artifactArchiveStore, skills: new SkillService(database),
    plannerFactory: singleStepTestPlanner, assessorFactory: approvingTestAssessor,
    modelFactory: () => ({ limits: TEST_MODEL_LIMITS, complete: async () => ({ content: "已完成。", finishReason: "stop", toolCalls: [] }) }) });
  const { conversationId } = await seed.execute("owner","写一个童话的标题");
  const prior = await seed.execute("owner","创建一个名为 paper-garden 的花园绘本项目，包含六个文件。",{conversationId});
  const directory = join(workspaceRoot, "conversations", conversationId);
  const list = ["cover.txt","index.txt","flowers/rose.txt","flowers/lily.txt","trees/pine.txt","trees/oak.txt"];
  for (const folder of ["flowers","trees"]) await mkdir(join(directory,"paper-garden",folder),{recursive:true});
  for (const name of [...list, "temporary.log"]) await writeFile(join(directory,"paper-garden",name),"Synthetic picture book: " + name);
  const files = await new ArtifactRegistrationService(database,artifactArchiveStore).register({owner:"owner",runId:prior.id,
    workspaceRoot:directory,files:list.map(name=>({path:"paper-garden/"+name}))});
  const goal = "请将刚才的绘本项目制成一个可下载的 ZIP 压缩包，保留顶层文件夹和内部结构。";
  const runs = new RunService({database,workspaceRoot,artifactArchiveStore,skills:new SkillService(database),
    runtimeExecutor,allowDirectWorkspaceCommands:true,stepCandidateControl:true,
    modelFactory:()=>registry.create(key),defaultModelKey:key,assessmentMode:"model",promptLayout:"history-prefix-v1",maxSteps:12});
  const run = await runs.startConversation("owner",goal,{conversationId,modelKey:key,allowDangerousTools:true});
  const timer = setTimeout(()=>runs.cancel("owner",run.id),180000);
  try { await runs.whenRunIdle(run.id); } finally {clearTimeout(timer)}
  const current = await runs.get("owner",run.id);
  const events = await runs.events("owner",run.id);
  console.log(JSON.stringify({model:catalog.configuration.models[key].providerModel,status:current.status,id:run.id,root,
    decisions:events.filter(e=>/resolution_rejected|turn.resolved|tool.planned|model.request.completed|failed|candidate.rejected|assessed/.test(e.type))
      .map(({type,data:d})=>[type,d.toolName??d.phase??d.relation,d.targetArtifact?.path,d.taskIntent?.deliverables?.map(t=>[t.kind,t.format]),d.usage?.inputTokens,String(d.feedback??d.message??"").slice(0,180)])}));
  if(current.status!=="completed") throw Error("Incomplete run");
  const artifacts=await runs.processArtifacts("owner",run.id);
  const zip=artifacts.find(f=>f.path.endsWith(".zip") && f.registration && f.verification?.delivery==="committed");
  if(!zip)throw Error("Missing ZIP");
  const result=await runs.readProcessArtifact("owner",run.id,zip.id);
  console.log(JSON.stringify({download:zip.path,mime:zip.mimeType,bytes:result.content.length,...verifyZipDelivery(result.content,files)}));
} finally {await database.close()}
