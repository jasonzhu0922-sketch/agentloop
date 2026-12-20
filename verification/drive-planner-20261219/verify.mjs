// Run from the repository root. Optional arguments: updated and original package directories.
// Local model and route fixtures, real SkillService, Runtime executor, registration and download.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { removeSkillPackage } from "../../packages/agentloop/src/skills/skill-package.ts";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { AppDatabase, RunService, SkillService, prepareRuntimeExecutor, verifyRuntimeExecutor,
  createStepExecutionStrategyProfile } from "../../packages/agentloop/src/index.ts";
import { TEST_MODEL_LIMITS } from "../../packages/agentloop/tests/runtime-test-helpers.ts";

const directory = resolve(process.argv[2] ?? "apps/agentloop-multi-runtime/custom-skills/drive-planner");
const root = await realpath(await mkdtemp(join(tmpdir(), "route-review-")));
const python = execFileSync("python3", ["-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).trim();
const runtimeExecutor = await prepareRuntimeExecutor({ id: "route-test", python, sandbox: { mode: "required" } });
const id = "discovered:drive-planner";
const route = { title: "测试路线示意图", origin: { name: "甲镇" }, destination: { name: "乙镇" },
  totalKm: 30, totalTime: "40 分钟", segments: [
    { no: 1, name: "出发", road: "测试一号路", km: 12, via: "甲镇", nodes: ["甲镇"] },
    { no: 2, name: "到达", road: "测试二号路", km: 18, via: "乙镇", nodes: ["乙镇"] },
  ] };
let count = 0;
const fixture = { name: "routing_fixture", description: "Synthetic driving directions", effect: "read",
  replaySafe: true, source: { id: "test-map", transport: "mcp" },
  capabilities: [{id:"spatial_planning.route.driving",category:"lookup"}],
  inputSchema: {type:"object",properties:{},additionalProperties:false}, parse: value => value,
  execute: async () => { count++; return route; } };
const call = (name, args) => ({ content:"", finishReason:"tool_calls", toolCalls:[{id:name,name,arguments:args}] });

async function run(declared, image) {
  const base = join(root, String(declared) + "-" + image);
  const workspaceRoot = join(base, "workspace"), skillDirectory = join(base, "skills");
  await mkdir(workspaceRoot, {recursive:true});
  await verifyRuntimeExecutor(runtimeExecutor, {workspaceRoot, pythonModules:["json"]});
  await cp(!declared && process.argv[3] ? resolve(process.argv[3]) : directory, join(skillDirectory, "drive-planner"),
    { recursive: true, filter: path => declared || !["agentloop.skill.json","agentloop.executors.json"].includes(basename(path)) });
  const database = new AppDatabase(join(base, "run.sqlite"));
  try {
    const skills = new SkillService(database, {skillDirectory,packageStoreRoot:join(base,"packages")});
    await skills.refreshSkillDirectory();
    const goal = "规划甲镇到乙镇的自驾路线" + (image ? "，并生成可下载的 SVG 路线图。" : "，只要文字。");
    let turn = 0, selections = 0;
    count = 0;
    const runs = new RunService({ database, skills, runtimeExecutor, workspaceRoot, tools:[fixture],
      maxSteps:8, stepCandidateControl:true, assessmentMode:"auto_approve", promptLayout:"history-prefix-v1",
      stepExecutionStrategy:createStepExecutionStrategyProfile("action-aware"),
      modelFactory:()=>({limits:TEST_MODEL_LIMITS,complete:async view=>{
        if(view.runId.startsWith("conversation-turn:")) return call("resolve_conversation_turn",{
          mode:"execute", relation:"new_goal", inputMode:"none", effectiveGoal:goal, evidenceStrategy:"source_grounded",
          sourceBinding:{mode:"none",visibleDirectoryIds:[]}, userConstraints:[],memoryAction:"none",memoryIntents:[],
          requiredCapabilityReferences:[],taskIntent:image ?
            {deliverables:[{targetId:"route",purpose:goal,kind:"image",format:"svg"}]} : {operation:"analysis"}
        });
        if(view.phase==="planning"){
          selections++;
          assert.ok(view.tools.some(t=>t.name==="select_methods"));
          assert.ok(view.runtimeContext.content.includes(id));
          assert.equal(view.runtimeContext.content.includes("primary_builder"),declared);
          return call("select_methods",{skillIds:[id],capabilityIds:declared?[]:["spatial_planning.route.driving"]});
        }
        turn++;
        const action = view.tools.find(t=>t.description.includes("drive-planner/route/render-svg"));
        if(turn===1) {
          assert.ok(view.runtimeContext.content.includes("明确起点、终点和约束"));
          assert.ok(view.tools.some(t=>t.name===fixture.name));
          if(!image) {
            assert.equal(action,undefined);
            assert.ok(!view.tools.some(t=>t.name==="computer_run_command"));
          }
          return call(fixture.name,{});
        }
        assert.equal(count,1);
        const output = "测试路线由测试地图提供，甲镇沿测试一号路 12 公里、测试二号路 18 公里至乙镇，共 30 公里，40 分钟。";
        if(!image) return call("submit_step_candidate",{output});
        if(turn===2) return call("computer_write_file",{path:"route.json",mode:"create",content:JSON.stringify(route)});
        if(turn===3) {
          assert.equal(Boolean(action),declared);
          const data="@workspace/route.json",out="@workspace/路线图.svg";
          return action ? call(action.name,{data,out,deliveryBindings:[{targetId:"route",outputId:"map"}]})
            : call("computer_run_command",{cwd:"@skills/drive-planner",command:"python3",
              args:["scripts/render_route_svg.py","--data",data,"--out",out],outputBindings:[{targetId:"route",path:"路线图.svg"}]});
        }
        const registration = view.messages.find(m=>m.role==="tool"&&m.name==="register_artifacts");
        assert.ok(registration,"missing registration");
        const ref=JSON.parse(registration.content.split("\n\n")[0]).artifacts[0].artifactRef;
        return call("submit_step_candidate",{output:output+"路线图.svg 为示意图，实际行车以导航为准。",
          deliveries:[{targetId:"route",artifactRefs:[ref]}]});
      }})});
    const run = await runs.startConversation("test",goal,{modelKey:"local-test",allowDangerousTools:image});
    await runs.whenRunIdle(run.id);
    const events = await runs.events("test",run.id);
    const status = (await runs.get("test",run.id)).status;
    const tools = events.filter(e=>e.type==="tool.completed").map(e=>e.data.toolName);
    console.log({declared,image,status,selections,tools});
    if(status!=="completed") console.log(events.filter(e=>/reject|failed|waiting|diagnostic/.test(e.type)||e.data.isError)
      .slice(0,5).map(e=>[e.type,JSON.stringify(e.data).slice(0,520)]));
    assert.equal(status,"completed");
    assert.equal(selections,1);
    assert.deepEqual(events.find(e=>e.type==="plan.proposed").data.selectedSkillIds,[id]);
    assert.ok(events.find(e=>e.type==="skill.activated").seq < events.find(e=>e.type==="model.request.started"&&e.data.phase==="execution").seq);
    assert.equal(events.filter(e=>e.type==="work.transition.applied"||e.type==="tool.rejected"||e.type==="tool.failed").length,0);
    const files = (await runs.processArtifacts("test",run.id)).filter(f=>f.registration?.status==="registered");
    assert.deepEqual(files.map(f=>f.path),image?["路线图.svg"]:[]);
    if(!image) { assert.deepEqual(tools,["load_skill",fixture.name]); return; }
    assert.equal(files[0].verification.delivery,"committed");
    const {content}=await runs.readProcessArtifact("test",run.id,files[0].id);
    execFileSync(python,["-B","-c","import sys,xml.etree.ElementTree as ET; r=ET.parse(sys.stdin.buffer).getroot(); assert r.tag=='{http://www.w3.org/2000/svg}svg'"],{input:content});
    for(const text of [route.title,"测试一号路","测试二号路","30 公里"]) assert.ok(content.toString().includes(text),text);
    return content;
  } finally { await database.close(); }
}
try {
  for (const declared of [false,true]) await run(declared,false);
  assert.deepEqual(await run(false,true),await run(true,true));
  console.log("Both downloads are identical and parse as SVG.");
} finally { await removeSkillPackage(root); }
