// Local scripted model. Run from apps/agentloop-multi-runtime. No provider or business API.
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { assertModelPromptSections, AppDatabase, RunService, SkillService, prepareRuntimeExecutor, verifyRuntimeExecutor,
  createStepExecutionStrategyProfile } from "@zhujun/agentloop";

const root = await realpath(await mkdtemp(join(tmpdir(), "skill-planning-pdf-")));
const workspaceRoot = join(root, "workspace");
await mkdir(workspaceRoot);
const python = execFileSync("python3", ["-c", "import sys; print(sys.executable)"], {encoding:"utf8"}).trim();
const runtimeExecutor = await prepareRuntimeExecutor({ id: "pdf-isolated", python, sandbox: { mode: "required" } });
await verifyRuntimeExecutor(runtimeExecutor, { workspaceRoot, pythonModules: ["pypdf"] });
execFileSync(python, ["-B","-c",`from reportlab.pdfgen import canvas
for label,n,width in [('A',14,595),('B',6,600)]:
 c=canvas.Canvas(label+'.pdf',pagesize=(width,842))
 for i in range(n):
  c.drawString(72,720,f'{label}-{i+1}')
  c.showPage()
 c.save()`], { cwd: root });
const key = "local-fixture";
const goal = "请将上传的两个 PDF 按 A.pdf 在前、B.pdf 在后的顺序合并为一个 PDF 文件，保留全部页面。";
const sourceIds: string[] = [];
let turn = 0;
const database = new AppDatabase(join(root,"run.sqlite"));
try {
  const skills = new SkillService(database,{ skillDirectory:resolve("../../packages/agentloop-skills/skills"),packageStoreRoot:join(root,"skills") });
  await skills.refreshSkillDirectory();
  const runs = new RunService({database,skills,workspaceRoot,runtimeExecutor,allowDirectWorkspaceCommands:true,
    modelFactory:()=>({ limits:{contextWindowTokens:128000,maxOutputTokens:4096}, complete:async view=>{
      assertModelPromptSections(view);
      const call=(name:string,args:unknown,id=name)=>({id,name,arguments:args});
      const reply=(...toolCalls:ReturnType<typeof call>[])=>({content:"",finishReason:"tool_calls" as const,toolCalls});
      if(view.runId.startsWith("conversation-turn:"))return reply(call("resolve_conversation_turn",{
        mode:"execute",relation:"new_goal",inputMode:"none",effectiveGoal:goal,evidenceStrategy:"source_grounded",
        sourceBinding:{mode:"none",visibleDirectoryIds:[]},userConstraints:["A.pdf 在前"],memoryAction:"none",memoryIntents:[],requiredCapabilityReferences:[],
        taskIntent:{schema:"agentloop.conversationTaskIntent/v1",operation:"create_artifact",requiresExecution:true,
          deliverables:[{targetId:"merged",purpose:goal,expectedArtifactCount:1,action:"create",kind:"document",format:"pdf",surface:"workspace_artifact"}]}
      }));
      if(view.phase==="planning"){
        assert.deepEqual(view.tools.map(t=>t.name),["select_methods"]);
        assert.ok(view.runtimeContext?.content.includes("discovered:pdf"));
        return reply(call("select_methods",{skillIds:["discovered:pdf"],capabilityIds:[]}));
      }
      const receipt=(name:string)=>view.messages.filter(m=>m.role==="tool"&&m.name===name).map(m=>JSON.parse(m.content.split("\n\n")[0]));
      turn++;
      if(turn===1){
        assert.ok(view.messages.some(m=>m.role==="tool"&&m.name==="load_skill"));
        assert.ok(view.runtimeContext?.content.includes("active_skill_instructions"));
        return reply(...sourceIds.flatMap((sourceId,i)=>[call("materialize_source_file",{sourceId},"original"+i),call("read_source",{sourceId},"read"+i)]));
      }
      if(turn===2){
        const files=receipt("materialize_source_file").map(r=>r.evidenceReceipt.facts[0]).sort((a,b)=>basename(a.path).localeCompare(basename(b.path)));
        assert.equal(files.length,2);
        return reply(call("computer_run_command",{command:"python3",args:["-B","-c",
          "from pypdf import PdfWriter;import sys;w=PdfWriter();w.append(sys.argv[1]);w.append(sys.argv[2]);w.write('merged.pdf')",
          ...files.map(file=>file.path)],outputBindings:[{targetId:"merged",path:"merged.pdf"}]}));
      }
      const ref=receipt("register_artifacts")[0].artifacts[0].artifactRef;
      return reply(call("submit_step_candidate",{output:"已合并为 merged.pdf。",deliveries:[{targetId:"merged",artifactRefs:[ref]}]}));
    }}), maxSteps:5, assessmentMode:"auto_approve", stepCandidateControl:true,
    stepExecutionStrategy:createStepExecutionStrategyProfile("action-aware"),promptLayout:"history-prefix-v1"});

  for (const originalName of ["A.pdf","B.pdf"]) sourceIds.push((await runs.uploadSource("probe",{originalName,content:await readFile(join(root,originalName))})).id);
  const run = await runs.startConversation("probe",goal,{sourceIds,modelKey:key,allowDangerousTools:true});
  console.log(JSON.stringify({root,runId:run.id,key,scripted:true}));
  await runs.whenRunIdle(run.id);
  const events=await runs.events("probe",run.id);
  const status=(await runs.get("probe",run.id)).status;
  const summary={runId:run.id,status,scripted:true,events:events.flatMap(({seq,type,data:d})=>
    /^(model.request.completed|planning.skills.role_candidates|plan.proposed|plan.step.started|tool.planned|tool.completed|tool.rejected|tool.failed|work.transition.applied|conversation.turn.resolution_rejected|run.failed|run.completed|terminal.delivery_committed)$/.test(type)
      ? [{seq,type,phase:d.phase,purpose:d.purpose,model:(d.request as any)?.model,usage:d.usage,skillIds:d.skillIds??d.selectedSkillIds??(d.skills as any[])?.map(item=>item.id),name:d.toolName,code:d.code,owned:d.runtimeOwned,isError:d.isError}] : [])};
  console.log(JSON.stringify(summary));
  await writeFile(join(root,"summary.json"),JSON.stringify(summary,null,2));
  assert.equal(status,"completed");
  for (const path of ["../../apps/agentloop-multi-runtime/web/user/projections/execution-detail-projection.js",
    "../../apps/agentloop-desktop/web/reference/projections/execution-detail-projection.js"]) {
    const { executionActivities } = await import(path);
    assert.deepEqual(executionActivities(events).skills.map(({name,status})=>[name,status]),[["discovered:pdf","completed"]]);
  }
  assert.deepEqual(events.find(e=>e.type==="plan.proposed")?.data.selectedSkillIds,["discovered:pdf"]);
  const loads=events.filter(e=>e.type==="tool.planned" && e.data.toolName==="load_skill");
  assert.equal(loads.length,1);
  assert.equal(loads[0].data.runtimeOwned,true);
  assert.ok(events.find(e=>e.type==="tool.completed"&&e.data.toolName==="load_skill"&&!e.data.isError)!.seq < events.find(e=>e.type==="model.request.started"&&e.data.phase==="execution")!.seq);
  assert.equal(events.filter(e=>e.type==="tool.rejected"||e.type==="work.transition.applied").length,0);
  const files=(await runs.processArtifacts("probe",run.id)).filter(item=>item.registration?.status==="registered");
  assert.equal(files.length,1);
  await writeFile(join(root,"checked.pdf"),(await runs.readProcessArtifact("probe",run.id,files[0].id)).content);
  execFileSync(python,["-B","-c",`from pypdf import PdfReader
pages=PdfReader('checked.pdf').pages
assert len(pages)==20
assert [(p.extract_text().strip(),float(p.mediabox.width),float(p.mediabox.height)) for p in pages]==[(f'{k}-{i+1}',w,842) for k,n,w in [('A',14,595),('B',6,600)] for i in range(n)]`],{cwd:root});
  console.log("PASS: 20 pages, exact label order and page dimensions");
} finally {await database.close();}
