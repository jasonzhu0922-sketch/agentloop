import assert from "node:assert/strict";
import { conversationDecisionArguments } from "../../../packages/agentloop/tests/fixtures/conversation-decision.ts";
import { fork } from "node:child_process";
import { createServer, request } from "node:http";
import { mkdtemp, mkdir, readFile, writeFile, rm, access, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { AppError, RuntimeWorkspaceService, removeSkillPackage, type ModelResponse } from "@zhujun/agentloop";
import type { LocalModelProviderPort } from "@zhujun/agentloop-local-runtime";
import { loadConnectorModules } from "@zhujun/agentloop-local-runtime/connectors";
import { startDesktop, type DesktopApplication } from "../src/application.ts";
import { DEFAULT_RUNTIME_ID } from "../src/api/desktop-api.ts";
import { accountDataDirectory } from "../src/accounts/account-managers.ts";
import { DESKTOP_DEVELOPMENT_PORT, desktopLaunchOptions } from "../src/main.ts";
import { builtinConnectorModules } from "../src/connectors/builtin-connector-modules.ts";
import { fixtureAuth, TEST_OWNER } from "./fixtures/auth.ts";
import { modelEndpoint } from "../src/security/model-endpoint.ts";
import { greetingModel, modelPort } from "../../../packages/agentloop-local-runtime/tests/fixtures/models.ts";
import { humanLoopModel, selectionRequirement } from "./fixtures/human-loop-model.ts";
import { fixtureProvider } from "../../../packages/agentloop-local-runtime/tests/fixtures/http-model.ts";

type OwnedApplication = Extract<DesktopApplication, { existing: false }>;

test("Desktop command uses one documented fixed port and rejects malformed launch arguments", () => {
  assert.equal(DESKTOP_DEVELOPMENT_PORT, 8796);
  assert.deepEqual(desktopLaunchOptions(["--development"]), { openBrowser: true });
  assert.deepEqual(desktopLaunchOptions(["--development", "--no-open", "--data-dir", "/tmp/desktop"]), { openBrowser: false, dataDirectory: "/tmp/desktop" });
  for (const args of [[], ["--development", "--data-dir"], ["--development", "--port", "0"]]) assert.throws(() => desktopLaunchOptions(args), /desktop_/);
});

test("root development scripts pin the Account Service and Desktop topology", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.equal(manifest.scripts["start:accounts"], "node apps/agentloop-account-service/scripts/local-service-manager.mjs --foreground");
  assert.equal(manifest.scripts["restart:accounts"], "node apps/agentloop-account-service/scripts/local-service-manager.mjs --background");
  assert.equal(manifest.scripts["start:desktop"], "npm run restart:accounts && AGENTLOOP_DESKTOP_AUTH_BASE_URL=http://127.0.0.1:8795 npm run start --workspace agentloop-desktop -- --development");
  const desktop = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.equal(desktop.scripts.prestart, "npm run build --workspace @zhujun/agentloop && npm run build --workspace @zhujun/agentloop-agent && npm run build --workspace @zhujun/agentloop-resolver-default && npm run build --workspace @zhujun/agentloop-planner-default && npm run build --workspace @zhujun/agentloop-memory && npm run build --workspace @zhujun/agentloop-artifact-preview && npm run build --workspace @zhujun/agentloop-local-runtime && npm run build --workspace @zhujun/agentloop-browser");
});

test("Desktop host approves the built-in Connector modules", () => {
  assert.deepEqual(builtinConnectorModules().map(({ exportName }) => exportName), [
    "feishuConnector", "createConfigured126MailConnector", "createConfiguredWpsConnector",
  ]);
  for (const registration of builtinConnectorModules()) assert.match(registration.modulePath, /^\//);
});

test("Desktop built-in Connector registrations load their real modules", async () => {
  const modules = await loadConnectorModules({ registrations: builtinConnectorModules() });
  assert.deepEqual(modules.map(module => module.definition.manifest.key), ["feishu", "126-mail", "kingsoft-wps"]);
});

test("Desktop Connector API exposes its host-approved built-ins", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-connectors-")); const skills = join(root, "skills"); await mkdir(skills);
  const app = await startDesktop({ mode: "development", dataDirectory: join(root, "desktop-data"), models: modelPort(), cloudAuth: fixtureAuth(), bundledSkillDirectories: [skills], connectorModules: builtinConnectorModules(), openBrowser: false });
  assert.equal(app.existing, false); t.after(async () => { if (!app.existing) await app.close(); await rm(root, { recursive: true, force: true }); });
  const call = client(app.origin, await session(app.origin));
  const { connectors } = await jsonCall(call, "/api/connectors/catalog");
  assert.deepEqual(connectors.map((connector: { key: string }) => connector.key), ["feishu", "126-mail", "kingsoft-wps"]);
  const { connector } = await jsonCall(call, "/api/connectors", { connector: { connectorKey: "126-mail", displayName: "我的 126 邮箱", enabled: false, scopes: [] } });
  assert.equal(connector.connectorKey, "126-mail");
  const { connections } = await jsonCall(call, "/api/connectors");
  assert.deepEqual(connections.map((connection: { id: string }) => connection.id), [connector.id]);
  assert.equal((await call(`/api/runtimes/${DEFAULT_RUNTIME_ID}/connectors`)).status, 404, "Connector accounts are not Runtime settings");
});

test("personal profiles and trusted design use the same Desktop routes, preserve knowledge and isolate histories",async t=>{
  const {desktopAgentOptions}=await import("../src/builtin-agents.ts");
  const root=await mkdtemp(join(tmpdir(),"desktop-profiles-"));
  const sent:string[]=[];
  const options={mode:"development" as const,dataDirectory:root,cloudAuth:fixtureAuth(),openBrowser:false,
    ...await desktopAgentOptions("development"),connectorModules:builtinConnectorModules(),models:modelPort(greetingModel(input=>sent.push(JSON.stringify(input))))};
  let app=await startDesktop(options);
  assert.equal(app.existing,false);
  t.after(async()=>{if(!app.existing) await app.close();if(process.platform!=="win32") (await import("node:child_process")).execFileSync("chmod",["-R","u+w",root]);await rm(root,{recursive:true,force:true});});
  const call=client(app.origin,await session(app.origin));
  const path="/api/agent-profiles";
  const {profiles}=await jsonCall(call,path);
  assert.deepEqual(profiles.map((p:any)=>p.agentId),["general-agent","design-agent"]);
  const agents=await jsonCall(call,"/api/agents");
  const design = agents.agents[1].capabilities;
  const exclusive = ["canvas-design","design-export","ui-ux-pro-max","vector-illustration"];
  assert.deepEqual([...design.skills].sort(), [...exclusive,"frontend-design"].sort());
  assert.equal(design.builtinSkills.length, 5);
  for (const skill of design.builtinSkills) {
    assert.deepEqual(Object.keys(skill).sort(), ["description","name","origin"]);
    assert.ok(skill.description.trim());
    assert.equal(skill.origin, skill.name === "frontend-design" ? "kernel" : "agent");
    assert.ok(design.skills.includes(skill.name));
  }
  assert.deepEqual((await jsonCall(call,"/api/skills")).skills, []);
  const create={...profiles[0],agentId:"",displayName:"数据治理专家",description:"口径与元数据",knowledge:"# 领域规则\n合成口径-3729",skillPackageIds:[],connectorConnectionIds:[],mcpServerIds:[]};
  assert.equal((await call(path,{...create,moduleRoot:"/tmp"})).status,400);
  assert.equal((await call(path,{...create,agentId:"forged"})).status,403);
  assert.equal((await call(path,{...create,connectorConnectionIds:["foreign"]})).status,403);
  const {profile}=await jsonCall(call,path,create);
  assert.match(profile.agentId,/^personal-/);
  assert.equal((await jsonCall(call,"/api/runtimes")).runtimes.length,1);
  const scoped=(agentId:string):ReturnType<typeof client>=>(url,body)=>call(url+"?agentId="+agentId,body);
  const ask=async(agentId:string)=>{
    sent.length=0;
    const current=scoped(agentId);
    const {run}=await jsonCall(current,"/api/runs",{requestId:crypto.randomUUID(),input:"你好",modelKey:"local:test"});
    const done=await settled(current,run.id);
    assert.equal(done.status,"completed");
    return done;
  };
  const first=await ask(profile.agentId);
  assert.match(sent[0]!,/口径与元数据/);
  assert.match(sent[0]!,/领域规则/);
  assert.doesNotMatch(sent[0]!,/合成口径-3729/);
  assert.ok(sent.some(s=>s.includes("合成口径-3729")));
  assert.equal((await scoped("design-agent")("/api/runs/"+first.id)).status,404);
  await ask("design-agent");
  assert.ok(sent.some(s=>s.includes("视觉设计师")));
  assert.ok(!sent.some(s=>s.includes("合成口径-3729")));
  await ask("general-agent");
  assert.ok(!sent.some(s=>s.includes("合成口径-3729")));
  const update=await jsonCall(call,path,{...profile,knowledge:"合成口径-9174"});
  assert.equal((await call(path,profile)).status,409);
  assert.equal(update.profile.revision,2);
  await app.close();
  app=await startDesktop(options);
  assert.equal(app.existing,false);
  const again=client(app.origin,await session(app.origin));
  for (const agent of (await jsonCall(again,"/api/agents")).agents) {
    if (agent.agentId === "design-agent") assert.deepEqual(agent.capabilities.builtinSkills, design.builtinSkills);
    else {
      assert.ok(agent.capabilities.builtinSkills.some((s:any)=>s.name==="frontend-design" && s.origin==="kernel"));
      assert.ok(!agent.capabilities.builtinSkills.some((s:any)=>exclusive.includes(s.name)));
      assert.ok(!agent.capabilities.skills.some((name:string)=>exclusive.includes(name)));
    }
  }
  const saved=(await jsonCall(again,path)).profiles.find((item:any)=>item.agentId===profile.agentId);
  assert.equal(saved.knowledge,"合成口径-9174");
  assert.equal((await jsonCall(again,"/api/runs/"+first.id+"?agentId="+profile.agentId)).run.status,"completed");
  const {runtime} = await jsonCall(again,"/api/runtimes",{displayName:"旧数据专家"});
  assert.deepEqual((await jsonCall(again,"/api/conversations?runtimeId="+runtime.id)).conversations,[]);
  assert.equal((await jsonCall(again,"/api/conversations?runtimeId="+DEFAULT_RUNTIME_ID)).conversations.length,1);
  assert.equal((await jsonCall(again,"/api/agents?runtimeId="+runtime.id)).agents[0].displayName,"旧数据专家");
});

test("design assistant delivers the verified PNG through Desktop MCP and loses access after removal", async t => {
  const { desktopAgentOptions } = await import("../src/builtin-agents.ts");
  const { default: sharp } = await import("sharp");
  const { createHash } = await import("node:crypto");
  const png = await sharp({create:{width:15,height:9,channels:3,background:"blue"}}).png().toBuffer();
  const url = "https://image.example.invalid/mcp", original = globalThis.fetch;
  const calls: string[] = [];
  let jobId = "";
  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    if (String(target) !== url) return original(target, init);
    const { id, method, params } = JSON.parse(String(init.body));
    const rpc = (result: unknown) => Response.json({jsonrpc:"2.0",id,result});
    if (method === "initialize") return rpc({ protocolVersion:"2025-06-18", capabilities:{tools:{}}, serverInfo:{name:"fixture",version:"1"} });
    if (method === "notifications/initialized") return new Response(null,{status:202});
    if (method === "tools/list") return rpc({ tools:[
      { name:"generate_image",inputSchema:{type:"object",required:["prompt"],properties:{prompt:{type:"string"}}} },
      { name:"get_image",inputSchema:{type:"object",required:["id"],properties:{id:{type:"string"}}} },
    ] });
    const key = new Headers(init.headers).get("idempotency-key");
    calls.push(params.name);
    if (params.name === "generate_image") {
      assert.match(key!, /^[a-f0-9-]{36}$/);
      jobId = key!;
      return rpc({ structuredContent:{ id:jobId,service:"image",status:"running" }, content:[] });
    }
    assert.equal(key, null);
    assert.deepEqual(params.arguments, {id:jobId});
    return rpc({ structuredContent:{ id:jobId, service:"image", status:"completed", mime_type:"image/png",
      size:png.length, sha256:createHash("sha256").update(png).digest("hex") },
      content:[{type:"image",mimeType:"image/png",data:png.toString("base64")}] });
  });
  const goal = "生成一张蓝色 PNG 插画。";
  let turn = 0;
  const tool = (name:string, args:unknown):ModelResponse => ({ content:"", finishReason:"tool_calls",
    toolCalls:[{ id:"call-"+ ++turn, name, arguments:args }] });
  const base = greetingModel();
  const models = modelPort({ ...base, async complete(request, signal) {
    const available = (name:string) => request.tools.some(t=>t.name===name);
    if (available("submit_first_decision")) return tool("submit_first_decision", conversationDecisionArguments(request, {
      skillIds:[], capabilityIds:["design.generate_image"], mode:"execute", taskIntent:{fileRequests:[
        {targetId:"art", purpose:goal, requestQuote:goal, kind:"image", format:"png"}]},
      evidenceStrategy:"none",userConstraints:[],memoryIntents:[],requiredCapabilityReferences:[],
    }));
    if (available("submit_review")) return base.complete(request,signal);
    const used = (name:string) => request.messages.some(m=>m.role==="tool" && m.name===name);
    if (!used("design_generate_image")) return tool("design_generate_image",{prompt:"blue rectangle"});
    const path = JSON.stringify(request.messages).match(/visual-[0-9a-f-]{36}\.png/)?.[0];
    if (path && !used("register_artifacts")) return tool("register_artifacts",{files:[{path}]});
    if (available("submit_step_candidate")) return tool("submit_step_candidate",{output:"已交付插画。"});
    return {content:"已交付插画。",finishReason:"stop",toolCalls:[]};
  } });
  const root = await mkdtemp(join(tmpdir(),"desktop-design-mcp-"));
  const app = await startDesktop({mode:"development",dataDirectory:root,models,cloudAuth:fixtureAuth(),openBrowser:false,
    ...await desktopAgentOptions("development")});
  assert.equal(app.existing,false);
  t.after(async()=>{
    await app.close();
    if(process.platform!=="win32") (await import("node:child_process")).execFileSync("chmod",["-R","u+w",root]);
    await rm(root,{recursive:true,force:true});
  });
  const call = client(app.origin,await session(app.origin));
  const {server} = await jsonCall(call,"/api/mcp",{ server:{displayName:"Image",key:"images",transport:"http",url,
    auth:{kind:"none"},timeoutMs:420000,toolAllowlist:["generate_image","get_image"],
    operationCapabilities:[{toolName:"generate_image",capabilities:[{id:"design.generate_image",category:"design",label:"AI 生图"}]}]} });
  const settings = "/api/agent-profiles";
  const design = (await jsonCall(call,settings)).profiles.find((p:any)=>p.agentId==="design-agent");
  assert.deepEqual(design.mcpServerIds,[]);
  assert.deepEqual((await jsonCall(call,"/api/agents")).agents[0].capabilities.mcp,[]);
  const {server:unsafe} = await jsonCall(call,"/api/mcp",{server:{displayName:"Invalid binding",key:"unsafe",
    transport:"http",url:"http://127.0.0.1:1/mcp",auth:{kind:"none"},operationCapabilities:server.operationCapabilities}});
  const rejected = await call(settings,{...design,mcpServerIds:[unsafe.id]});
  assert.equal(rejected.status,409);
  assert.equal((await rejected.json()).error,"agent_mount_failed");
  assert.deepEqual((await jsonCall(call,settings)).profiles[1],design);
  const {profile} = await jsonCall(call,settings,{...design,mcpServerIds:[server.id], knowledge:"# 品牌\n蓝色"});
  const failedEdit = await call(settings,{...profile,mcpServerIds:[unsafe.id]});
  assert.equal(failedEdit.status,409);
  assert.deepEqual((await jsonCall(call,settings)).profiles[1],profile);
  assert.equal((await jsonCall(call,"/api/agents")).agents[1].capabilities.mcp[0].state, "loaded");
  const scoped:ReturnType<typeof client> = (path,body)=>call(path+"?agentId=design-agent",body);
  const {run} = await jsonCall(scoped,"/api/runs",{requestId:crypto.randomUUID(),input:goal,modelKey:"local:test"});
  const done = await settled(scoped,run.id);
  if (done.status!=="completed") {
    const {events} = await jsonCall(scoped,"/api/runs/"+run.id+"/events");
    assert.fail(JSON.stringify(events.filter((e:any)=>/failed|rejected|tool.completed/.test(e.type))
      .map((e:any)=>[e.type,e.data.toolName,e.data.code,String(e.data.message??e.data.reason??e.data.result).slice(0,200)])));
  }
  assert.deepEqual(calls,["generate_image","get_image"]);
  const path = "/api/runs/"+run.id+"/artifacts";
  const {artifacts} = await jsonCall(scoped,path);
  assert.equal(artifacts.length,1);
  const download = path+"/"+artifacts[0].id+"/download";
  assert.deepEqual(Buffer.from(await (await scoped(download)).arrayBuffer()),png);
  assert.equal((await call(download)).status,404);
  await jsonCall(call,settings,{...profile,mcpServerIds:[]});
  assert.deepEqual((await jsonCall(call,"/api/agents")).agents[1].capabilities.mcp,[]);
});

test("portable Skill ZIP runs in Desktop only after binding to the selected profile", async t => {
  const { contrastFixture } = await import("../../../examples/skills/contrast-fixture.ts");
  const { pkg, model, input, verify } = await contrastFixture();
  const { app } = await fixture(t, modelPort(model));
  const call = client(app.origin, await session(app.origin));
  const { skills } = await jsonCall(call, "/api/skills/import", { zipBase64: pkg.bytes.toString("base64") });
  assert.equal(skills.length, 1);
  assert.equal((await jsonCall(call, "/api/skills/"+skills[0].packageId+"/metadata")).packageHash, pkg.packageHash);
  const profilePath = "/api/agent-profiles";
  const general = (await jsonCall(call,profilePath)).profiles[0];
  const active = async () => (await jsonCall(call,"/api/agents")).agents[0].capabilities.skills.includes(pkg.name);
  assert.equal(await active(), false);
  const { profile } = await jsonCall(call, profilePath, { ...general, skillPackageIds: [skills[0].packageId] });
  assert.equal(await active(), true);
  const { run } = await jsonCall(call,"/api/runs",{ requestId:crypto.randomUUID(), input, modelKey:"local:test" });
  const done = await settled(call,run.id);
  verify(done.status, (await jsonCall(call,"/api/runs/"+run.id+"/events")).events);
  await jsonCall(call,profilePath,{ ...profile, skillPackageIds: [] });
  assert.equal(await active(), false);
});

test("Desktop packaged designer builds, verifies and delivers only the interactive coffee prototype", async t => {
  const { pathToFileURL } = await import("node:url");
  const { packageDesktopAgents } = await import(new URL("../scripts/package-agents.mjs", import.meta.url).href);
  const root = await mkdtemp(join(process.cwd(), ".desktop-design-"));
  t.after(async () => {
    if (process.platform !== "win32") (await import("node:child_process")).execFileSync("chmod", ["-R","u+w",root]);
    await rm(root, { recursive:true, force:true });
  });
  await packageDesktopAgents(root);
  await mkdir(join(root, "dist"));
  const entry = join(root, "dist/builtin-agents.ts");
  await writeFile(entry, await readFile(new URL("../src/builtin-agents.ts", import.meta.url)));
  const { desktopAgentOptions } = await import(pathToFileURL(entry).href);
  const goal = "做一份咖啡点单 HTML 原型，能加量、确认和返回修改。";
  const sources = [
    ["check.json", JSON.stringify({steps:[
      {expect:"#total",text:"¥18"}, {click:"#plus"}, {expect:"#total",text:"¥36"},
      {click:"#next",expect:"#amount",text:"¥36"}, {click:"#back",expect:"#total",text:"¥36"},
      {click:"#plus",expect:"#total",text:"¥54"}, {click:"#next",expect:"#amount",text:"¥54"},
    ]})],
    ["body.html", '<main id="cart">咖啡<span id="total">¥18</span><button id="plus">+</button><button id="next">确认</button></main>' +
      '<section id="order" hidden><span id="amount"></span><button id="back">返回</button></section>'],
    ["style.css", "button { padding: 12px }"],
    ["app.js", "let qty=1; plus.onclick=()=>total.textContent='¥'+18*(++qty);" +
      "next.onclick=()=>{amount.textContent=total.textContent;cart.hidden=true;order.hidden=false};" +
      "back.onclick=()=>{cart.hidden=false;order.hidden=true}"],
  ];
  let turn = 0, built = false, registered = false, rejected = false;
  const action = (name:string, args:unknown):ModelResponse => ({ content:"", finishReason:"tool_calls",
    toolCalls:[{ id:"call-"+ ++turn, name, arguments:args }] });
  const base = greetingModel();
  const models = modelPort({ ...base, async complete(request, signal) {
    const available = (name:string) => request.tools.some(t=>t.name===name);
    if (available("submit_first_decision")) return action("submit_first_decision", conversationDecisionArguments(request, {
      skillIds:["discovered:ui-ux-pro-max"], capabilityIds:["skill_operation:discovered%3Aui-ux-pro-max:prototype:build"],
      mode:"execute", taskIntent:{fileRequests:[{targetId:"art", purpose:goal, requestQuote:goal, kind:"html", format:"html"}]},
      evidenceStrategy:"none", userConstraints:[], memoryIntents:[], requiredCapabilityReferences:[],
    }));
    if (available("submit_review")) return base.complete(request,signal);
    if (turn === 1) return action("computer_write_file", {path:"broken.html",content:'<p id="total">¥18</p><p id="total">¥36</p>'});
    if (turn === 2) return action("register_artifacts", {files:[{path:"broken.html"}]});
    if (!rejected) {
      assert.match(JSON.stringify(request.messages), /重复 id/);
      rejected = true;
    }
    const file = sources.shift();
    if (file) return action("computer_write_file", {path:"src/"+file[0],content:file[1]});
    if (!built) {
      const tool = request.tools.find(t=>t.name.startsWith("skill_") && JSON.stringify(t.inputSchema).includes('"source"'));
      assert.ok(tool);
      built = true;
      return action(tool.name, {source:"src",output:"coffee.html"});
    }
    if (!registered) {
      registered = true;
      return action("register_artifacts", {files:[{path:"coffee.html"}]});
    }
    if (available("submit_step_candidate")) return action("submit_step_candidate",{output:"已交付咖啡原型。"});
    return {content:"已交付咖啡原型。",finishReason:"stop",toolCalls:[]};
  } });
  const app = await startDesktop({mode:"development",dataDirectory:join(root,"data"),models,cloudAuth:fixtureAuth(),
    openBrowser:false, ...await desktopAgentOptions("packaged")});
  assert.equal(app.existing,false);
  try {
    const call = client(app.origin,await session(app.origin));
    const scoped:ReturnType<typeof client> = (path,body)=>call(path+"?agentId=design-agent",body);
    const {run} = await jsonCall(scoped,"/api/runs",{requestId:crypto.randomUUID(),input:goal,modelKey:"local:test"});
    const done = await settled(scoped,run.id);
    assert.equal(done.status,"completed", JSON.stringify(done.error));
    assert.ok(rejected && built && registered);
    const path = "/api/runs/"+run.id+"/artifacts";
    const {artifacts} = await jsonCall(scoped,path);
    const final = artifacts.filter((item:{role:string}) => item.role==="final");
    assert.deepEqual(final.map((item:{name:string})=>item.name),["coffee.html"]);
    const download = path+"/"+final[0].id+"/download";
    const response = await scoped(download);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    const { createHash } = await import("node:crypto");
    const digest = createHash("sha256").update(bytes).digest("hex");
    assert.equal(bytes.length, final[0].bytes);
    assert.equal(digest, final[0].sha256);
    assert.equal(digest, final[0].registration.versionId);
    const html = bytes.toString("utf8");
    assert.match(html,/咖啡/);
    assert.match(html,/<\/script><\/body><\/html>\s*$/);
    assert.equal((await call(download)).status,404);
  } finally { await app.close(); }
});

test("Desktop Agent selection survives reopen and rejects stale scopes independently",async t=>{
  let revision=1;
  const mcp=createServer(async(req,res)=>{
    let raw="";for await(const part of req)raw+=part;
    const {method,id}=JSON.parse(raw);
    if(method==="notifications/initialized"){res.writeHead(202);res.end();return}
    const result=method==="tools/list"?{tools:["read","export","future"].map(name=>({name,inputSchema:{type:"object"}}))}:{protocolVersion:"2025-06-18"};
    res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({jsonrpc:"2.0",id,result}));
  });
  await new Promise<void>(resolve=>mcp.listen(0,"127.0.0.1",resolve));
  t.after(()=>{mcp.closeAllConnections();mcp.close()});
  const address=mcp.address();assert.ok(address && typeof address!=="string");
  const {app,reopen}=await fixture(t,modelPort(),{
    agents:()=>[{module:{manifest:{schema:"agentloop.agentManifest/v1",agentId:"studio",displayName:"Studio",description:"test",capabilities:[]},
      prepare:()=>({})},enabled:()=>true,releaseId:"r1"}],
    agentAccess:(_owner,_runtime,binding)=>binding.agentId==="studio"?
      {revision,mcpBindings:revision===1?[{key:"shared",toolAllowlist:["read"]}]:[]}:
      {revision:1,mcpBindings:[{key:"shared",toolAllowlist:["export"]}]}
  });
  const call=client(app.origin,await session(app.origin));
  await jsonCall(call,"/api/mcp",{server:{displayName:"Shared",key:"shared",transport:"http",url:"http://127.0.0.1:"+address.port+"/mcp",auth:{kind:"none"}}});
  const agents=async(c:typeof call)=>(await jsonCall(c,"/api/agents")).agents.sort((a:any,b:any)=>a.agentId.localeCompare(b.agentId));
  const before=await agents(call);
  assert.deepEqual(before.map((a:any)=>a.capabilities.mcp[0]?.operations),[["export"],["read"]]);
  assert.ok(before.every((a:any)=>a.runtimeId && a.releaseId && a.storageDomainId));
  revision++;
  const stale=await agents(call);
  assert.equal(stale[1].capabilities.reason,"access_changed");
  assert.deepEqual(stale[1].capabilities.mcp,[]);
  assert.deepEqual(stale[0],before[0]);
  const next=await reopen(),after=await agents(client(next.origin,await session(next.origin)));
  assert.deepEqual(after[1].capabilities.mcp,[]);
  assert.deepEqual(after[0],before[0]);
});

test("Desktop MCP catalog applies to every account Runtime and survives restart", async t => {
  const mcp = createServer((req, res) => {
    let data = ""; req.on("data", chunk => { data += chunk; }); req.on("end", () => {
      const message = JSON.parse(data);
      if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: message.method === "tools/list" ? { tools: [] } : { protocolVersion: "2025-06-18" } }));
    });
  });
  await new Promise<void>(resolve => mcp.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => mcp.close(() => resolve())));
  const address = mcp.address(); assert.ok(address && typeof address !== "string");
  const { app, reopen } = await fixture(t);
  const call = client(app.origin, await session(app.origin));
  const { runtime } = await jsonCall(call, "/api/runtimes", { displayName: "Second Runtime" });
  const { server } = await jsonCall(call, "/api/mcp", { server: {
    displayName: "Shared MCP", key: "shared-mcp", transport: "http", url: `http://127.0.0.1:${address.port}/mcp`, auth: { kind: "query_parameter", parameterName: "key", value: "synthetic-mcp-secret" },
  } });
  assert.equal(server.auth.credentialConfigured, true);
  assert.equal(JSON.stringify(server).includes("synthetic-mcp-secret"), false);
  const { credentialConfigured, ...auth } = server.auth;
  const { server: updated } = await jsonCall(call, "/api/mcp", { server: { ...server, displayName: "Updated MCP", auth } });
  assert.equal(updated.id, server.id); assert.equal(updated.auth.credentialConfigured, true);
  assert.equal((await call("/api/mcp", { server: { ...server, url: `http://127.0.0.1:${address.port}/other`, auth } })).status, 400);
  for (const id of [DEFAULT_RUNTIME_ID, runtime.id]) {
    const settings = await jsonCall(call, `/api/runtimes/${id}/configuration`);
    assert.deepEqual(settings.configuration.mcpServerIds, [server.id]);
  }
  const { runtime: later } = await jsonCall(call, "/api/runtimes", { displayName: "Later Runtime" });
  assert.deepEqual((await jsonCall(call, `/api/runtimes/${later.id}/configuration`)).configuration.mcpServerIds, [server.id]);
  const restored = await reopen(); const after = client(restored.origin, await session(restored.origin));
  assert.deepEqual((await jsonCall(after, `/api/runtimes/${runtime.id}/configuration`)).configuration.mcpServerIds, [server.id]);
  assert.deepEqual(await jsonCall(after, `/api/mcp/${server.id}/remove`, {}), { removed: true });
  assert.deepEqual((await jsonCall(after, `/api/runtimes/${later.id}/configuration`)).configuration.mcpServerIds, []);
});

test("Runtime startup survives an MCP failure and reports its sanitized diagnostic", async t => {
  const { app } = await fixture(t);
  const call = client(app.origin, await session(app.origin));
  const { server } = await jsonCall(call, "/api/mcp", { server: {
    displayName: "Unavailable MCP", key: "unavailable-mcp", transport: "http", url: "http://127.0.0.1:1/mcp",
    auth: { kind: "none" },
  } });
  const { profiles } = await jsonCall(call, "/api/agent-profiles");
  await jsonCall(call, "/api/agent-profiles", { ...profiles[0], mcpServerIds: [server.id] });
  await jsonCall(call, `/api/runtimes/${DEFAULT_RUNTIME_ID}/stop`, {});
  const response = await call(`/api/runtimes/${DEFAULT_RUNTIME_ID}/start`, {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.runtime.status, "ready");
  assert.deepEqual(body.runtime.mcpDiagnostics, [{ key: "unavailable-mcp", displayName: "Unavailable MCP", message: "fetch failed" }]);
});

test("legacy Runtime-scoped Connector accounts migrate to the device-wide catalog", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-connector-migration-")); const skills = join(root, "skills"); await mkdir(skills);
  const database = new DatabaseSync(join(root, "supervisor.db"));
  database.exec(`CREATE TABLE desktop_connector_settings (
    id TEXT PRIMARY KEY, runtime_id TEXT NOT NULL, owner_id TEXT NOT NULL, connector_key TEXT NOT NULL, display_name TEXT NOT NULL,
    enabled INTEGER NOT NULL, scopes TEXT NOT NULL, secret_ref TEXT, updated_at INTEGER NOT NULL
  )`);
  database.prepare("INSERT INTO desktop_connector_settings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("connection_legacy", "old-runtime", TEST_OWNER, "126-mail", "已有 126 邮箱", 0, "[]", null, Date.now()); database.close();
  await writeFile(join(root, ".desktop-data.json"), JSON.stringify({ schema: "agentloop.desktop.data/v1", mode: "development", installationId: "00000000-0000-4000-8000-000000000001" }));
  const app = await startDesktop({ mode: "development", dataDirectory: root, models: modelPort(), cloudAuth: fixtureAuth(), bundledSkillDirectories: [skills], connectorModules: builtinConnectorModules(), openBrowser: false });
  assert.equal(app.existing, false); t.after(async () => { if (!app.existing) await app.close(); await rm(root, { recursive: true, force: true }); });
  const { connections } = await jsonCall(client(app.origin, await session(app.origin)), "/api/connectors");
  assert.deepEqual(connections.map((connection: { id: string }) => connection.id), ["connection_legacy"]);
  const verified = new DatabaseSync(join(accountDataDirectory(root, TEST_OWNER), "supervisor.db"), { readOnly: true });
  const columns = verified.prepare("PRAGMA table_info(desktop_connector_settings)").all() as Array<{ name: string }>;
  verified.close();
  assert.equal(columns.some(column => column.name === "runtime_id"), false);
});

test("Desktop terminal logging summarizes operations without exposing submitted content", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-log-")); const skills = join(root, "skills"); await mkdir(skills);
  const entries: string[] = [];
  const app = await startDesktop({ mode: "development", dataDirectory: join(root, "desktop-data"), models: modelPort(), cloudAuth: fixtureAuth(), bundledSkillDirectories: [skills], openBrowser: false, log: entry => entries.push(entry) });
  assert.equal(app.existing, false); t.after(async () => { if (!app.existing) await app.close(); await rm(root, { recursive: true, force: true }); });
  const call = client(app.origin, await session(app.origin));
  const privateInput = "terminal logs must never expose this task";
  const { run } = await jsonCall(call, "/api/runs", { requestId: "terminal-log-run", input: privateInput, modelKey: "local:test" });
  await settled(call, run.id);
  assert.ok(entries.some(entry => /^POST \/api\/runs → 200 \(\d+ms\)$/.test(entry)));
  assert.ok(entries.some(entry => entry.includes("event=run.started")));
  assert.ok(entries.some(entry => entry.includes("event=model.request.completed")));
  assert.ok(entries.some(entry => entry.includes("event=run.completed")));
  assert.equal(entries.some(entry => entry.includes(privateInput) || entry.includes(run.id) || entry.includes("fixture-password-only")), false);
});

test("Desktop admits write and command tools into the Kernel and logs failed Runs", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-execution-")); const skills = join(root, "skills"); await mkdir(skills);
  const entries: string[] = []; let toolContext = "";
  const app = await startDesktop({ mode: "development", dataDirectory: join(root, "desktop-data"),
    models: modelPort({ ...greetingModel(), async complete(input) {
      toolContext = JSON.stringify(input);
      // Stop at the model boundary after inspecting the real admitted catalog.
      throw new AppError("MODEL_ERROR", "desktop_test_provider_unavailable", 502);
    } }), cloudAuth: fixtureAuth(), bundledSkillDirectories: [skills], openBrowser: false, log: entry => entries.push(entry) });
  assert.equal(app.existing, false); t.after(async () => { if (!app.existing) await app.close(); await rm(root, { recursive: true, force: true }); });
  const call = client(app.origin, await session(app.origin));
  const { run } = await jsonCall(call, "/api/runs", { requestId: "html-execution", input: "创建 HTML 项目周报", modelKey: "local:test" });
  assert.equal((await settled(call, run.id)).status, "failed");
  assert.match(toolContext, /Write UTF-8 workspace files/);
  assert.match(toolContext, /Run an executable without a shell/);
  const database = new DatabaseSync(join(accountDataDirectory(join(root, "desktop-data"), TEST_OWNER), "runtime.db"), { readOnly: true });
  try {
    assert.equal(database.prepare("SELECT allow_dangerous_tools FROM runs WHERE id = ?").get(run.id)?.allow_dangerous_tools, 1);
  } finally { database.close(); }
  assert.ok(entries.some(entry => entry.includes("event=run.failed") && entry.includes("MODEL_ERROR") && entry.includes("desktop_test_provider_unavailable")), entries.join("\n"));
});

test("Desktop general settings persist custom local storage and reload an idle Runtime", async t => {
  const { root, app, reopen } = await fixture(t);
  assert.equal((await fetch(`${app.origin}/api/device-storage`)).status, 401);
  const call = client(app.origin, await session(app.origin));
  const { storage } = await jsonCall(call, "/api/device-storage");
  const canonicalRoot = join(await realpath(accountDataDirectory(root, TEST_OWNER)), "storage");
  assert.deepEqual(storage, { workspaceRoot: join(canonicalRoot, "workspace"), uploadStorageRoot: join(canonicalRoot, "uploads") });
  const custom = { workspaceRoot: join(canonicalRoot, "custom-workspace"), uploadStorageRoot: join(canonicalRoot, "custom-uploads") };
  assert.deepEqual((await jsonCall(call, "/api/device-storage", custom)).storage, custom);
  const restarted = await reopen();
  assert.deepEqual((await jsonCall(client(restarted.origin, await session(restarted.origin)), "/api/device-storage")).storage, custom);
});
async function fixture(t: test.TestContext, models: LocalModelProviderPort | null = modelPort(), deployments:Pick<Parameters<typeof startDesktop>[0],"agentAccess"|"agents">={}) {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-test-"));
  const skills = join(root, "skills"); await mkdir(skills);
  const directory = join(root, "desktop-data");
  const options = { ...deployments, mode: "development" as const, dataDirectory: directory, cloudAuth: fixtureAuth(), models: models ?? undefined, bundledSkillDirectories: [skills], openBrowser: false };
  let app = await startDesktop(options); assert.equal(app.existing, false);
  t.after(async () => { if (!app.existing) await app.close(); await removeSkillPackage(root); });
  return { root: directory, options, app: app as OwnedApplication, reopen: async () => {
    if (!app.existing) await app.close(); app = await startDesktop(options); assert.equal(app.existing, false); return app as OwnedApplication;
  } };
}
async function session(origin: string) {
  const response = await fetch(`${origin}/api/auth/login`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ email: "test@example.test", password: "fixture-password-only" }) });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/); assert.doesNotMatch(cookie, /Domain=/i);
  const { csrfToken } = await response.json();
  return { cookie: cookie.split(";")[0]!, csrf: csrfToken as string };
}
function client(origin: string, auth: { cookie: string; csrf: string }) {
  return async (path: string, body?: unknown) => fetch(`${origin}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { Cookie: auth.cookie,
      ...(body === undefined ? {} : { Origin: origin, "Content-Type": "application/json", "X-Desktop-CSRF": auth.csrf }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function jsonCall(call: ReturnType<typeof client>, path: string, body?: unknown) {
  const response = await call(path, body); const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result)); return result;
}
async function settled(call: ReturnType<typeof client>, runId: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const { run } = await jsonCall(call, `/api/runs/${runId}`);
    if (run.status !== "running") { await setTimeout(10); return run; }
    await setTimeout(10);
  }
  throw new Error("deterministic_run_not_settled");
}
function raw(origin: string, path: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = request(`${origin}${path}`, { headers }, response => { response.resume(); response.on("end", () => resolve(response.statusCode!)); });
    req.on("error", reject); req.end();
  });
}

test("loopback HTTP enforces Host, Origin, Session, CSRF and trusted request fields", async t => {
  const { app } = await fixture(t); const origin = app.origin;
  const page = await fetch(origin); assert.equal(page.status, 200); assert.match(await page.text(), /正在确认云端账号/);
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(await raw(origin, "/", { Host: "evil.example.test" }), 403);
  assert.equal(await raw(origin, "/", { Host: new URL(origin).host, "X-Forwarded-Host": "evil.example.test" }), 200);
  assert.equal((await fetch(`${origin}/api/conversations`)).status, 401);
  assert.equal((await fetch(`${origin}/api/dev/session`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example.test" }, body: "{}" })).status, 403);
  assert.equal((await fetch(`${origin}/api/dev/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);
  const auth = await session(origin); const call = client(origin, auth);
  const input = { requestId: "security", input: "你好", modelKey: "local:test" };
  assert.equal((await fetch(`${origin}/api/runs`, { method: "POST", headers: { Cookie: auth.cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(input) })).status, 403);
  assert.equal((await fetch(`${origin}/api/runs`, { method: "POST", headers: { Cookie: auth.cookie, Origin: origin, "Content-Type": "application/json", "X-Desktop-CSRF": "é".repeat(43) }, body: JSON.stringify(input) })).status, 403);
  assert.equal((await fetch(`${origin}/api/conversations`, { headers: { Cookie: auth.cookie, Origin: "https://evil.example.test" } })).status, 403);
  assert.equal(await raw(origin, "/api/conversations", { Cookie: auth.cookie, "Sec-Fetch-Site": "cross-site" }), 403);
  for (const field of ["ownerUserId", "allowDangerousTools", "visibleDirectories", "connectorConnectionIds"]) {
    assert.equal((await call("/api/runs", { ...input, [field]: "untrusted" })).status, 400);
  }
  assert.equal((await fetch(`${origin}/api/runs`, { method: "POST", headers: { Cookie: auth.cookie, Origin: origin, "Content-Type": "text/plain", "X-Desktop-CSRF": auth.csrf }, body: JSON.stringify(input) })).status, 415);
  assert.equal((await fetch(`${origin}/api/runs`, { method: "POST", headers: { Cookie: auth.cookie, Origin: origin, "Content-Type": "application/json", "X-Desktop-CSRF": auth.csrf }, body: "{" })).status, 400);
  assert.equal((await call("/api/runs", { ...input, modelKey: "local:missing" })).status, 409);
  assert.deepEqual((await jsonCall(call, "/api/conversations")).conversations, []);
  assert.equal((await call("/api/runs/nonexistent/events?afterSeq=-1")).status, 400);
  const oversized = await call("/api/runs", { ...input, input: "x".repeat(1_500_000) }); assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get("access-control-allow-origin"), null);
});

test("Desktop serves its own Multi Runtime presentation without importing the cloud application", async t => {
  const { app } = await fixture(t);
  const page = await (await fetch(app.origin)).text();
  for (const className of ["app-shell", "sidebar", "conversation-scroll", "composer-box", "artifact-workspace"]) assert.ok(page.includes(className));
  assert.match(page, /account-identity/);
  assert.doesNotMatch(page, /details-toggle|产物与事件|持久化事件/);
  const settings = await fetch(app.origin + "/settings");
  assert.equal(settings.status, 200);
  assert.equal(await settings.text(), page);
  assert.match(page, /<main id="model-settings"/);
  assert.doesNotMatch(page, /<dialog id="model-settings"/);
  for (const label of ["返回对话", "常规", "模型配置", "浏览器控制", "联网搜索", "Skill 管理", "MCP 配置", "Agent 管理", "Connector 配置"]) assert.ok(page.includes(label), `settings navigation missing ${label}`);
  for (const path of ["/app.js", "/settings-page.js", "/browser-settings.js", "/runtime-picker.js", "/composer-preferences.js", "/artifact-workspace.js", "/model-settings.js", "/conversation.js", "/turn-projection.js", "/run-polling.js", "/conversation.css", "/markdown.js", "/markdown.css", "/reference/ui/scroll-follow.js", "/reference/ui/composer-input.js", "/reference/ui/message-selection.js", "/reference/presentation/assistant-message-presentation.js", "/reference/projections/assistant-event-projection.js", "/reference/projections/execution-detail-projection.js", "/styles.css", "/multi-runtime.css", "/assets/xuanwu-mascot-icon.png"]) {
    const response = await fetch(`${app.origin}${path}`); assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.match(response.headers.get("content-security-policy")!, /default-src 'none'/);
  }
  const icon = Buffer.from(await (await fetch(`${app.origin}/assets/xuanwu-mascot-icon.png`)).arrayBuffer());
  assert.deepEqual(icon, await readFile(new URL("../../agentloop-multi-runtime/web/shared/assets/xuanwu-mascot-icon.png", import.meta.url)));
  const script = await (await fetch(`${app.origin}/app.js`)).text();
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|runtime-config|\/router\/|https?:\/\//);
  assert.match(script, /textContent/);
  const settingsScript = await (await fetch(`${app.origin}/capability-settings.js`)).text();
  assert.match(settingsScript, /Memory 偏好与隐私沉淀/);
  assert.match(settingsScript, /绑定 126 邮箱/);
  assert.match(settingsScript, /客户端授权码/);
  assert.doesNotMatch(page, /Runtime 管理|data-settings-tab="runtimes"/);
  assert.doesNotMatch(settingsScript, /runtime-detail-modal|runtimeActionMenu|配置扩展 Skill/);
  assert.match(settingsScript, /MCP Servers/);
  assert.match(page, /data-settings-tab="browser"/);
  assert.match(page, /data-settings-tab="mcp"/);
  assert.match(settingsScript, /renderDeviceMcp/);
  assert.match(settingsScript, /api\('\/api\/connectors'\)/);
  assert.doesNotMatch(settingsScript, /runtimes\/\$\{target\}\/connectors/);
  assert.match(page, /data-settings-tab="agents"/);
  assert.match(settingsScript, /agent-settings\.js/);
  assert.match(script, /agentCatalog\.find\(a=>a\.hostId===id && a\.agentId===agentId\)/);
  assert.doesNotMatch(script, /api\('\/api\/connectors'\)/);
  assert.doesNotMatch(script, /runtimes\/\$\{encodeURIComponent\(runtimeId\)\}\/connectors/);
  // Only copied presentation bytes are exposed; other App and filesystem paths stay private.
  for (const path of ["/runtime-config.js", "/client/app.js", "/styles/runtime-overrides.css", "/assets/unknown.png"]) assert.equal((await fetch(`${app.origin}${path}`)).status, 401);
});

for (const protocol of ["chat-completions", "responses"] as const) test(`saved Desktop model settings run ordinary work without a graph over ${protocol}`, async t => {
  const base = greetingModel();
  const provider = await fixtureProvider(undefined, { ...base, async complete(request, signal) {
    const reply = await base.complete(request, signal);
    return { ...reply, toolCalls: reply.toolCalls.map(tool => {
      if (tool.name !== "submit_first_decision") return tool;
      const { inputs, relation, ...resolution } = tool.arguments as Record<string, unknown>;
      return { ...tool, arguments: { ...resolution, mode: "execute" } };
    }) };
  } });
  t.after(() => provider.close());
  const { app, reopen } = await fixture(t, null); const origin = app.origin;
  assert.equal((await fetch(`${origin}/api/model-configuration`)).status, 401);
  const auth = await session(origin); const call = client(origin, auth);
  const initial = await jsonCall(call, "/api/model-configuration"); assert.equal(initial.editable, true);
  assert.deepEqual((await jsonCall(call, "/api/memory-configuration")).memory, { enabled: false });
  assert.equal((await call("/api/memory-configuration", { enabled: true, settlementModelKey: "local:missing" })).status, 409, "Memory must not accept a model absent from the local catalog");
  const credential = "desktop-http-fixture-not-a-real-key";
  const input = { revision: initial.revision, configuration: { reuseCloudModels: false, providers: [{ key: "fixture", displayName: "本机测试服务", baseUrl: provider.baseUrl, apiKey: credential,
    models: [{ key: "fixture", displayName: "Fixture", providerModel: "test-upstream", protocol, contextWindowTokens: 128000, maxOutputTokens: 8192, maxAttempts: 1 }] }] } };
  assert.equal((await fetch(`${origin}/api/model-configuration`, { method: "POST", headers: { Cookie: auth.cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(input) })).status, 403);
  const stored = await jsonCall(call, "/api/model-configuration", input);
  assert.equal(JSON.stringify(stored).includes(credential), false); assert.equal(stored.configuration.providers[0].credentialConfigured, true);
  assert.equal(provider.calls.length, 0, "saving is not a provider connectivity test");
  assert.deepEqual((await jsonCall(call, "/api/models")).models, ["local:fixture"]);
  assert.deepEqual((await jsonCall(call, "/api/memory-configuration", { enabled: true, settlementModelKey: "local:fixture" })).memory, { enabled: true, settlementModelKey: "local:fixture" });
  assert.deepEqual((await jsonCall(call, "/api/memory-configuration", { enabled: false })).memory, { enabled: false });
  const { profiles } = await jsonCall(call, "/api/agent-profiles");
  await jsonCall(call, "/api/agent-profiles", { ...profiles[0], description: "HTTP 助手", knowledge: "# 口径索引\n参考资料-83251" });
  const { run } = await jsonCall(call, "/api/runs", { requestId: "saved-config", input: "你好", modelKey: "local:fixture" });
  assert.equal((await settled(call, run.id)).status, "completed"); assert.equal(provider.calls[0]?.authorization, `Bearer ${credential}`);
  const requests = provider.calls.map(({body})=>JSON.stringify(body));
  assert.match(requests[0]!, /口径索引/);
  assert.doesNotMatch(requests[0]!, /参考资料-83251/);
  assert.ok(requests.some(body=>body.includes("参考资料-83251")));
  assert.ok(requests.every(body=>body.split("参考资料-83251").length<=2));
  assert.ok(provider.calls.every(({ body }) => !(JSON.stringify(body.tools) ?? "").includes("submit_outcome_plan")));
  assert.equal(provider.calls.filter(({ body }) => (JSON.stringify(body.tools) ?? "").includes("submit_first_decision")).length, 1);
  assert.ok(provider.calls.every(request => request.path === (protocol === "responses" ? "/v1/responses" : "/v1/chat/completions")));
  assert.equal((await call("/api/model-configuration", input)).status, 409);
  const restored = await reopen(); const after = client(restored.origin, await session(restored.origin));
  assert.deepEqual((await jsonCall(after, "/api/models")).models, ["local:fixture"]);
  assert.equal((await jsonCall(after, "/api/model-configuration")).revision, stored.revision);
});

test("CLI/API model endpoint policy accepts HTTP gateways but not URL credentials or non-HTTP protocols", () => {
  for (const baseUrl of ["http://aigw.baocloud.cn/v1", "http://192.168.1.20:3000/v1", "http://127.0.0.1:3000/v1", "http://[fd00::20]:3000/v1", "https://models.example.test/v1"]) {
    assert.equal(modelEndpoint(baseUrl).href, baseUrl);
  }
  for (const baseUrl of ["http://user:password@models.example.test/v1", "https://user@example.test/v1", "http://models.example.test/v1?token=private", "http://models.example.test/v1#private", "file:///private/key", "ftp://example.test/v1", "ws://example.test/v1", "models.example.test/v1", null, {}]) assert.throws(() => modelEndpoint(baseUrl), /desktop_model_endpoint_invalid/);
});

test("non-loopback HTTP model settings persist through the public API and reopen without a provider request", async t => {
  const { app, reopen } = await fixture(t, null); const call = client(app.origin, await session(app.origin));
  const nativeFetch = globalThis.fetch; let remoteRequests = 0;
  // Only the test's local Desktop requests may leave fetch. Configuring an
  // external gateway must never issue a connectivity probe or send credentials.
  t.mock.method(globalThis, "fetch", ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1") { remoteRequests++; throw new Error("unexpected_remote_request"); }
    return nativeFetch(input, init);
  }) as typeof fetch);
  let settings = await jsonCall(call, "/api/model-configuration");
  for (const baseUrl of ["http://192.168.1.20:3000/v1", "http://models.example.test/v1", "http://aigw.baocloud.cn/v1"]) {
    settings = await jsonCall(call, "/api/model-configuration", { revision: settings.revision, configuration: { reuseCloudModels: false, providers: [{
      key: "http-gateway", displayName: "HTTP Gateway", baseUrl, apiKey: "http-policy-synthetic-key",
      models: [{ key: "http-chat", displayName: "Chat", providerModel: "test-model", protocol: "chat-completions" }, { key: "http-responses", displayName: "Responses", providerModel: "test-model", protocol: "responses" }],
    }] } });
    assert.equal(settings.configuration.providers[0].baseUrl, baseUrl);
    assert.equal(settings.configuration.providers[0].credentialConfigured, true);
    assert.equal(JSON.stringify(settings).includes("http-policy-synthetic-key"), false);
  }
  assert.deepEqual((await jsonCall(call, "/api/models")).models, ["local:http-chat", "local:http-responses"]);
  const restored = await reopen(); const after = client(restored.origin, await session(restored.origin));
  assert.deepEqual((await jsonCall(after, "/api/models")).displayNames, { "local:http-chat": "Chat", "local:http-responses": "Responses" });
  const saved = await jsonCall(after, "/api/model-configuration");
  assert.equal(saved.configuration.providers[0].baseUrl, "http://aigw.baocloud.cn/v1");
  assert.equal(saved.revision, settings.revision); assert.equal(remoteRequests, 0);
});

test("model settings reject URL credentials/non-HTTP endpoints/invalid parameters without reflecting secrets", async t => {
  const { app } = await fixture(t, null); const call = client(app.origin, await session(app.origin));
  const { revision } = await jsonCall(call, "/api/model-configuration"); const secret = "fixture-secret-never-reflected";
  const configuration = { reuseCloudModels: false, providers: [{ key: "provider", displayName: "Provider", baseUrl: "https://api.example.test/v1", apiKey: secret, models: [{ key: "one", displayName: "One", providerModel: "one", temperature: 0.5 }] }] };
  for (const baseUrl of ["http://user:pass@example.test/v1", "https://user:pass@example.test/v1", "http://example.test/v1?api_key=private", "https://example.test/v1?api_key=private", "http://example.test/v1#private", "https://example.test/v1#private", "file:///private/key", "ftp://example.test/v1", "ws://example.test/v1"]) {
    const response = await call("/api/model-configuration", { revision, configuration: { ...configuration, providers: [{ ...configuration.providers[0], baseUrl }] } });
    assert.equal(response.status, 400); assert.equal((await response.text()).includes(secret), false);
  }
  const invalid = await call("/api/model-configuration", { revision, configuration: { ...configuration, providers: [{ ...configuration.providers[0], models: [{ ...configuration.providers[0]!.models[0], temperature: 500 }] }] } });
  assert.equal(invalid.status, 400); assert.equal((await invalid.text()).includes(secret), false);
  assert.deepEqual((await jsonCall(call, "/api/models")).models, []);
  assert.equal((await jsonCall(call, "/api/model-configuration")).revision, revision);
  const readonly = await fixture(t); const readCall = client(readonly.app.origin, await session(readonly.app.origin));
  const host = await jsonCall(readCall, "/api/model-configuration"); assert.equal(host.editable, false);
  assert.equal((await readCall("/api/model-configuration", { revision: host.revision, configuration })).status, 409);
});

test("Desktop accepts attachments up to 4 MiB and rejects larger files", async t => {
  const { app } = await fixture(t); const call = client(app.origin, await session(app.origin));
  const upload = (size: number) => call("/api/sources", {
    conversationId: "upload-limit", originalName: "limit.txt", contentBase64: Buffer.alloc(size, "a").toString("base64"),
  });
  const accepted = await upload(4 * 1024 * 1024);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).source.byteSize, 4 * 1024 * 1024);
  assert.equal((await upload(4 * 1024 * 1024 + 1)).status, 400);
});

test("HTTP Run retries, attachment bindings and event cursors survive application restart", async t => {
  const { root, app, reopen } = await fixture(t);
  const auth = await session(app.origin); const call = client(app.origin, auth);
  assert.deepEqual((await jsonCall(call, "/api/models")).models, ["local:test"]);
  const input = { requestId: "same-request", input: "你好", modelKey: "local:test" };
  const results = await Promise.all(Array.from({ length: 4 }, () => jsonCall(call, "/api/runs", input)));
  const first = results[0].run; assert.equal(new Set(results.map(item => item.run.id)).size, 1);
  assert.equal(first.ownerUserId, TEST_OWNER);
  assert.equal((await settled(call, first.id)).status, "completed");
  assert.equal((await call("/api/runs", { ...input, input: "changed" })).status, 409);
  const { source } = await jsonCall(call, "/api/sources", { conversationId: first.conversationId, originalName: "notes.txt", contentBase64: Buffer.from("local evidence").toString("base64") });
  const { run: second } = await jsonCall(call, "/api/runs", { requestId: "attachment", input: "你好", modelKey: "local:test", conversationId: first.conversationId, uploadedSourceIds: [source.id] });
  await settled(call, second.id);
  const { events } = await jsonCall(call, `/api/runs/${first.id}/events`); assert.ok(events.length > 2);
  const cursor = events[Math.floor(events.length / 2)].seq;
  assert.deepEqual((await jsonCall(call, `/api/runs/${first.id}/events?afterSeq=${cursor}`)).events, events.filter((event: { seq: number }) => event.seq > cursor));
  const db = new DatabaseSync(join(accountDataDirectory(root, TEST_OWNER), "runtime.db"), { readOnly: true });
  try { assert.equal((db.prepare("SELECT COUNT(*) AS count FROM run_sources WHERE run_id = ? AND source_id = ?").get(second.id, source.id) as { count: number }).count, 1); } finally { db.close(); }
  const restored = await reopen();
  assert.equal((await client(restored.origin, auth)("/api/conversations")).status, 401, "Session is not persisted across restart");
  const restoredCall = client(restored.origin, await session(restored.origin));
  assert.equal((await jsonCall(restoredCall, "/api/runs", input)).run.id, first.id);
  assert.deepEqual((await jsonCall(restoredCall, `/api/runs/${first.id}/events`)).events, events);
  assert.equal((await jsonCall(restoredCall, `/api/sources/${source.id}`)).source.originalName, "notes.txt");
  assert.equal((await jsonCall(restoredCall, `/api/conversations/${first.conversationId}`)).runs.length, 2);
});

test("Desktop conversation deletion is authenticated, scoped and durable, including retry tombstones", async t => {
  const { app, reopen } = await fixture(t);
  const auth = await session(app.origin); const call = client(app.origin, auth);
  const input = { requestId: "delete-history", input: "你好", modelKey: "local:test" };
  const { run } = await jsonCall(call, "/api/runs", input); await settled(call, run.id);
  const { source } = await jsonCall(call, "/api/sources", { conversationId: run.conversationId, originalName: "notes.txt", contentBase64: Buffer.from("test source").toString("base64") });
  const path = `/api/conversations/${run.conversationId}/remove`;
  assert.equal((await fetch(`${app.origin}${path}`, { method: "POST", headers: { Origin: app.origin, "Content-Type": "application/json" } })).status, 401);
  assert.equal((await fetch(`${app.origin}${path}`, { method: "POST", headers: { Origin: app.origin, Cookie: auth.cookie, "Content-Type": "application/json" } })).status, 403);
  assert.equal((await fetch(`${app.origin}${path}`, { method: "POST", headers: { Origin: "https://evil.example.test", Cookie: auth.cookie, "X-Desktop-CSRF": auth.csrf } })).status, 403);
  assert.equal((await call(path, { ownerUserId: "someone-else" })).status, 400);
  const { runtime } = await jsonCall(call, "/api/runtimes", { displayName: "Other Runtime" });
  assert.equal((await call(`${path}?runtimeId=${runtime.id}`, {})).status, 404);
  assert.equal((await jsonCall(call, `/api/conversations/${run.conversationId}`)).runs.length, 1);
  await jsonCall(call, "/api/sources", { conversationId: "keep-draft", originalName: "keep.txt", contentBase64: Buffer.from("keep").toString("base64") });
  assert.deepEqual(await jsonCall(call, path, {}), { removed: true });
  assert.equal((await call(`/api/runs/${run.id}`)).status, 404);
  assert.equal((await call(`/api/sources/${source.id}`)).status, 404);
  assert.deepEqual((await jsonCall(call, "/api/conversations")).conversations.map((item: { id: string }) => item.id), ["keep-draft"]);
  assert.equal((await call(path, {})).status, 404);
  const restored = await reopen(); const after = client(restored.origin, await session(restored.origin));
  assert.equal((await after(`/api/conversations/${run.conversationId}`)).status, 404);
  const retry = await after("/api/runs", input); assert.equal(retry.status, 410);
  assert.equal((await retry.json()).error, "admission_run_deleted");
  await jsonCall(after, "/api/conversations/keep-draft/remove", {});
  assert.deepEqual((await jsonCall(after, "/api/conversations")).conversations, []);
});

test("Desktop rejects deleting an active conversation and retains its history", async t => {
  let release!: () => void; const blocked = new Promise<void>(resolve => { release = resolve; });
  let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; }); const base = greetingModel();
  const { app } = await fixture(t, modelPort({ ...base, async complete(input, signal) { enter(); await blocked; return base.complete(input, signal); } }));
  const call = client(app.origin, await session(app.origin));
  const { run } = await jsonCall(call, "/api/runs", { requestId: "delete-active", input: "你好", modelKey: "local:test" }); await entered;
  try {
    assert.equal((await call(`/api/conversations/${run.conversationId}/remove`, {})).status, 409);
    assert.equal((await jsonCall(call, `/api/conversations/${run.conversationId}`)).runs[0].id, run.id);
  } finally { release(); }
  await settled(call, run.id);
  await jsonCall(call, `/api/conversations/${run.conversationId}/remove`, {});
});

test("a new Desktop conversation accepts a local upload before its first Run", async t => {
  const { app, root } = await fixture(t); const call = client(app.origin, await session(app.origin));
  const conversationId = "draft-upload-conversation";
  const { source } = await jsonCall(call, "/api/sources", {
    conversationId, originalName: "before-first-run.txt", contentBase64: Buffer.from("uploaded before the first message").toString("base64"),
  });
  assert.equal(source.originalName, "before-first-run.txt");
  assert.equal((await jsonCall(call, "/api/conversations")).conversations[0]?.id, conversationId);
  const { run } = await jsonCall(call, "/api/runs", {
    requestId: "draft-upload-run", input: "请读取附件", modelKey: "local:test", conversationId, uploadedSourceIds: [source.id],
  });
  await settled(call, run.id);
  const db = new DatabaseSync(join(accountDataDirectory(root, TEST_OWNER), "runtime.db"));
  try {
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM run_sources WHERE run_id = ? AND source_id = ?").get(run.id, source.id) as { count: number }).count, 1);
  } finally { db.close(); }
});

test("Desktop v2 admits the first draft and reads the exact source before answering", async t => {
  const goal = "请根据上传的设计稿说明游戏的核心循环。";
  const content = "核心循环是探索 → 收集 → 建造。";
  let sourceId: string;
  let reads = 0;
  const base = greetingModel();
  const toolCall = (name: string, args: unknown): ModelResponse => ({
    content: "", finishReason: "tool_calls", toolCalls: [{ id: name, name, arguments: args }],
  });
  const { app } = await fixture(t, modelPort({ ...base, async complete(request, signal) {
    const tool = request.tools[0]?.name;
    if (tool === "resolve_conversation_turn") return toolCall(tool, {
      mode: "execute", relation: "new_goal", inputs: [{ id: sourceId }], effectiveGoal: goal,
      taskIntent: { operation: "analysis", fileRequests: [] },
      evidenceStrategy: "source_grounded", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
    });
    if (tool === "submit_outcome_plan") return toolCall(tool, {
      schema: "agentloop.planDraft/v2",
      leaves: [{ key: "answer", objective: goal, targetIds: ["answer"], role: "deliver",
        inputs: [{ kind: "uploaded_source", id: sourceId }],
        execution: { kind: "capabilities", capabilityIds: ["uploaded_source_read"] } }],
    });
    assert.notEqual(tool, "submit_plan_field_correction");
    if (tool === "submit_review") return base.complete(request, signal);
    if (tool === "select_methods") return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "methods", name: tool,
      arguments: Object.fromEntries(Object.keys((request.tools[0].inputSchema as any).properties).map(key => [key, []])) }] };
    if (reads === 0) {
      assert.ok(request.tools.some(item => item.name === "read_source"));
      reads++;
      return toolCall("read_source", {});
    }
    assert.match(JSON.stringify(request.messages), /探索 → 收集 → 建造/u);
    return { content, finishReason: "stop", toolCalls: [] };
  } }));
  const call = client(app.origin, await session(app.origin));
  const conversationId = "game-upload";
  const { source } = await jsonCall(call, "/api/sources", {
    conversationId, originalName: "design.md", contentBase64: Buffer.from(content).toString("base64"),
  });
  sourceId = source.id;
  const { run } = await jsonCall(call, "/api/runs", {
    requestId: "read-game-design", input: goal, modelKey: "local:test", conversationId, uploadedSourceIds: [sourceId],
  });
  const published = await settled(call, run.id);
  assert.equal(published.status, "completed", JSON.stringify(await jsonCall(call, `/api/runs/${run.id}/events`)).slice(-1500));
  assert.equal(published.output, content);
  assert.equal(reads, 1);
});

test("Desktop v2 exposes the write mode and carries the committed file into a full revision", async t => {
  const goal = "用 computer_write_file 在工作区的 chart.html 草稿中把外链图表改为内联 SVG，然后在对话中确认。";
  const base = greetingModel();
  let writes = 0;
  const draft = '<script src="https://example.test/chart.js"></script>';
  const revised = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
  const callTool = (name: string, args: unknown): ModelResponse => ({
    content: "", finishReason: "tool_calls", toolCalls: [{ id: name + writes, name, arguments: args }],
  });
  const { app } = await fixture(t, modelPort({ ...base, async complete(request, signal) {
    const tool = request.tools[0]?.name;
    if (tool === "submit_first_decision") return callTool(tool, conversationDecisionArguments(request, {
      mode: "execute", effectiveGoal: goal,
      taskIntent: { operation: "analysis", fileRequests: [] },
      evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [{ kind: "tool", reference: "computer_write_file", instructionQuote: "用 computer_write_file" }],
    }));
    if (tool === "submit_outcome_plan") return callTool(tool, {
      schema: "agentloop.planDraft/v2", leaves: [{ key: "revise", objective: goal, targetIds: ["answer"], role: "deliver",
        inputs: [], execution: { kind: "capabilities", capabilityIds: ["workspace_artifact_write"] } }],
    });
    if (tool === "submit_review") return base.complete(request, signal);
    if (tool === "select_methods") return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "methods", name: tool,
      arguments: Object.fromEntries(Object.keys((request.tools[0].inputSchema as any).properties).map(key => [key, []])) }] };
    const writer = request.tools.find(item => item.name === "computer_write_file");
    assert.ok(writer, JSON.stringify(request.tools.map(tool => tool.name)));
    assert.ok((writer.inputSchema.required as string[]).includes("mode"));
    if (writes === 2) return { content: "已改为内联 SVG。", finishReason: "stop", toolCalls: [] };
    if (writes === 1) {
      const context = request.runtimeContext!.content;
      assert.match(context, /"target":"chart\.html"/);
      assert.match(JSON.stringify(writer.inputSchema), /overwrite/);
    }
    const mode = writes++ === 0 ? "create" : "overwrite";
    return callTool("computer_write_file", { path: "chart.html", mode, content: mode === "create" ? draft : revised });
  } }));
  const call = client(app.origin, await session(app.origin));
  const { run } = await jsonCall(call, "/api/runs", { requestId: "revise-chart", input: goal, modelKey: "local:test" });
  const result = await settled(call, run.id);
  const { events } = await jsonCall(call, `/api/runs/${run.id}/events`);
  assert.equal(result.status, "completed", events.find((event: any) => event.type === "model.request.failed")?.data.message ?? result.errorCode);
  const writeEvents = events.filter((event: { data: { toolName?: string } }) => event.data.toolName === "computer_write_file");
  assert.equal(writeEvents.some((event: { type: string }) => event.type === "tool.failed"), false);
  const receipts = writeEvents.filter((event: { type: string }) => event.type === "tool.completed")
    .map((event: { data: { result: string } }) => JSON.parse(event.data.result));
  assert.deepEqual(receipts.map((receipt: { mode: string }) => receipt.mode), ["create", "overwrite"]);
  assert.equal(receipts[1].inspection.tail.content, revised);
});

test("repeated launch reuses the ready instance without initializing a second Runtime", async t => {
  const { root, app, options } = await fixture(t); let launches = 0;
  const noSecondRuntime: LocalModelProviderPort = { modelKeys() { throw new Error("second_runtime_opened"); }, create() { throw new Error("second_runtime_opened"); } };
  const second = await startDesktop({ ...options, dataDirectory: root, models: noSecondRuntime, openBrowser: true, browserLauncher: async origin => { assert.equal(origin, app.origin); launches++; } });
  assert.equal(second.existing, true); assert.equal(second.origin, app.origin); assert.equal(launches, 1);
  await app.close(); await app.close();
  await assert.rejects(access(join(root, ".desktop-instance.lock")), { code: "ENOENT" });
});

test("simultaneous processes elect one owner and a second process only reopens its page", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-process-")); const children: ReturnType<typeof fork>[] = [];
  t.after(async () => {
    for (const child of children) if (child.connected) {
      const ended = new Promise<void>(resolve => child.once("exit", () => resolve())); child.send("close"); await ended;
    }
    await rm(root, { recursive: true, force: true });
  });
  function launch() {
    const child = fork(new URL("./fixtures/child.ts", import.meta.url), [root], { stdio: ["ignore", "ignore", "pipe", "ipc"] }); children.push(child);
    return new Promise<{ existing: boolean; origin: string }>((resolve, reject) => {
      child.once("message", message => resolve(message as { existing: boolean; origin: string }));
      child.once("error", reject); child.once("exit", code => { if (code) reject(new Error("child_start_failed")); });
    });
  }
  const results = await Promise.all([launch(), launch()]);
  assert.equal(results.filter(item => !item.existing).length, 1);
  assert.equal(new Set(results.map(item => item.origin)).size, 1);
  const metadata = JSON.parse(await readFile(join(root, "desktop-data", ".desktop-instance.lock"), "utf8"));
  assert.equal(metadata.origin, results[0]!.origin); assert.equal("csrfToken" in metadata, false);
});

test("unknown instance locks are retained and never treated as safe to reclaim", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-stale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, ".desktop-instance.lock"); await writeFile(lock, "invalid metadata", { mode: 0o600 });
  await assert.rejects(startDesktop({ mode: "development", dataDirectory: root, models: modelPort(), openBrowser: false }), /desktop_instance_unavailable/);
  assert.equal(await readFile(lock, "utf8"), "invalid metadata");
  await assert.rejects(access(join(root, "runtime.db")), { code: "ENOENT" });
});

test("a published lock with a proven-dead owner is preserved then safely recovered", async t => {
  const { root, app, options } = await fixture(t); await app.close();
  const lock = join(root, ".desktop-instance.lock");
  await writeFile(lock, JSON.stringify({ version: 1, instanceId: "dead-instance", pid: 999_999_999, origin: "http://127.0.0.1:1" }), { mode: 0o600 });
  const recovered = await startDesktop({ ...options, dataDirectory: root, openBrowser: false });
  assert.equal(recovered.existing, false);
  const entries = await readdir(root);
  assert.ok(entries.some(entry => entry.startsWith(".desktop-instance.lock.recovered-")));
  if (!recovered.existing) await recovered.close();
});

test("port binding failure releases only its own lock and does not initialize a Runtime", async t => {
  const blocker = createServer(); await new Promise<void>(resolve => blocker.listen(0, "127.0.0.1", resolve));
  const address = blocker.address(); assert.ok(address && typeof address !== "string");
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-bind-"));
  t.after(async () => { await new Promise<void>(resolve => blocker.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  await assert.rejects(startDesktop({ mode: "development", dataDirectory: root, models: modelPort(), port: address.port, openBrowser: false }), { code: "EADDRINUSE" });
  await assert.rejects(access(join(root, ".desktop-instance.lock")), { code: "ENOENT" });
  await assert.rejects(access(join(root, "runtime.db")), { code: "ENOENT" });
});

test("a persisted artifact fixture is served as an attachment, never active same-origin HTML", async t => {
  const { root, app, reopen } = await fixture(t); const call = client(app.origin, await session(app.origin));
  const { run } = await jsonCall(call, "/api/runs", { requestId: "artifact-fixture", input: "你好", modelKey: "local:test" });
  await settled(call, run.id); await app.close();
  // Explicit persisted tool-receipt fixture: this test verifies read transport,
  // not a model-generated artifact or final-delivery acceptance.
  const workspace = new RuntimeWorkspaceService(join(accountDataDirectory(root, TEST_OWNER), "storage", "workspace"), { ownerScoped: true });
  await writeFile(join(workspace.forConversation(TEST_OWNER, run.conversationId), "fixture.html"), "<script>throw new Error('must not execute')</script>");
  const database = new DatabaseSync(join(accountDataDirectory(root, TEST_OWNER), "runtime.db"));
  try {
    const { seq } = database.prepare("SELECT MAX(seq) + 1 AS seq FROM run_events WHERE run_id = ?").get(run.id) as { seq: number };
    database.prepare("INSERT INTO run_events(run_id, seq, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(run.id, seq, "tool.completed", JSON.stringify({ toolName: "computer_write_file", isError: false, result: JSON.stringify({ path: "fixture.html" }) }), Date.now());
  } finally { database.close(); }
  const restored = await reopen(); const read = client(restored.origin, await session(restored.origin));
  const { artifacts } = await jsonCall(read, `/api/runs/${run.id}/artifacts`); assert.equal(artifacts.length, 1); assert.equal(artifacts[0].role, "process");
  const download = await read(`/api/runs/${run.id}/artifacts/${artifacts[0].id}/download`);
  assert.equal(download.status, 200); assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.match(download.headers.get("content-disposition")!, /^attachment;/); assert.match(download.headers.get("content-security-policy")!, /sandbox/);
  assert.match(await download.text(), /must not execute/);
  assert.equal((await read(`/api/runs/${run.id}/artifacts/missing/download`)).status, 404);
  const endpoint = `/api/runs/${run.id}/artifacts/${artifacts[0].id}`;
  const content = await read(`${endpoint}/content`);
  assert.equal(content.status, 200); assert.match(content.headers.get("content-type")!, /text\/html/);
  assert.equal(content.headers.get("content-disposition"), "inline");
  const policy = content.headers.get("content-security-policy")!;
  assert.match(policy, /sandbox allow-scripts;/); assert.doesNotMatch(policy, /allow-same-origin/);
  assert.match(policy, /frame-ancestors 'self'/); assert.match(policy, /default-src 'none'/);
  assert.match(await content.text(), /must not execute/);
  const preview = await jsonCall(read, `${endpoint}/preview`);
  assert.equal(preview.kind, "text"); assert.match(preview.text, /must not execute/);
  for (const action of ["content", "preview", "download"]) {
    assert.equal((await fetch(`${restored.origin}${endpoint}/${action}`)).status, 401);
    assert.equal((await read(`/api/runs/${run.id}/artifacts/missing/${action}`)).status, 404);
    assert.equal((await read(`${endpoint}/${action}?runtimeId=missing`)).status, 409);
  }

});

test("close refuses a cancelled-but-unwinding Run and keeps the local API usable", async t => {
  let release!: () => void; const blocked = new Promise<void>(resolve => { release = resolve; });
  let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; }); const base = greetingModel();
  const { app } = await fixture(t, modelPort({ ...base, async complete(input, signal) { enter(); await blocked; return base.complete(input, signal); } }));
  const call = client(app.origin, await session(app.origin));
  const { run } = await jsonCall(call, "/api/runs", { requestId: "blocked", input: "你好", modelKey: "local:test" }); await entered;
  try {
    await assert.rejects(app.close(), /runtime_active_runs_prevent_close/);
    await jsonCall(call, `/api/runs/${run.id}/cancel`, {});
    await assert.rejects(app.close(), /runtime_active_runs_prevent_close/);
    assert.equal((await jsonCall(call, `/api/runs/${run.id}`)).run.status, "cancelled");
  } finally { release(); }
  await setTimeout(30); await app.close();
});

test("development mode must be explicit and browser failure does not tear down a ready host", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-mode-"));
  const skills = join(root, "skills"); await mkdir(skills);
  let owned: OwnedApplication | undefined;
  t.after(async () => { await owned?.close(); await rm(root, { recursive: true, force: true }); });
  await assert.rejects(startDesktop({ mode: "production" as "development", dataDirectory: root, models: modelPort() }), /desktop_production_auth_not_implemented/);
  await assert.rejects(access(join(root, ".desktop-instance.lock")), { code: "ENOENT" });
  const app = await startDesktop({ mode: "development", dataDirectory: join(root, "desktop-data"), models: modelPort(), bundledSkillDirectories: [skills], browserLauncher: async () => { throw new Error("browser_error"); } });
  assert.equal(app.existing, false); if (app.existing) throw new Error();
  owned = app; assert.equal(app.browserOpened, false); assert.equal((await fetch(app.origin)).status, 200);
});

test("Desktop refuses to adopt unrelated nonempty data directories", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentloop-desktop-unrelated-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const existing = join(root, "existing-agent.db"); await writeFile(existing, "not-desktop-owned");
  await assert.rejects(startDesktop({ mode: "development", dataDirectory: root, models: modelPort(), openBrowser: false }), /desktop_data_directory_not_empty/);
  assert.equal(await readFile(existing, "utf8"), "not-desktop-owned");
  await assert.rejects(access(join(root, "runtime.db")), { code: "ENOENT" });
  await assert.rejects(access(join(root, ".desktop-instance.lock")), { code: "ENOENT" });
});

test("Runtime initialization failure releases the listener and lock without replacing damaged data", async t => {
  const { root, app, options } = await fixture(t); await app.close();
  const path = join(root, "supervisor.db"); await writeFile(path, "explicit_corrupt_database_fixture");
  await assert.rejects(startDesktop({ ...options, port: Number(new URL(app.origin).port) }));
  await assert.rejects(access(join(root, ".desktop-instance.lock")), { code: "ENOENT" });
  await assert.rejects(fetch(app.origin, { signal: AbortSignal.timeout(500) }));
  assert.equal(await readFile(path, "utf8"), "explicit_corrupt_database_fixture");
});


test("Desktop Human Loop validates, persists and resumes the same real Run through its authenticated API", async t => {
  let resumedContext = '';
  const { app, root } = await fixture(t, modelPort(humanLoopModel(selectionRequirement, context => { resumedContext = context; })));
  const auth = await session(app.origin), call = client(app.origin, auth);
  const { run } = await jsonCall(call, '/api/runs', { requestId: 'hil', input: '请让我选择后继续回答', modelKey: 'local:test' });
  const currentPath = `/api/runs/${run.id}/human-loop/current`;
  let request;
  for (let attempt = 0; attempt < 200; attempt++) {
    request = (await jsonCall(call, currentPath)).request;
    if (request) break;
    await setTimeout(10);
  }
  assert.ok(request, JSON.stringify(await jsonCall(call, `/api/runs/${run.id}`)));
  assert.deepEqual(request.responseSchema, selectionRequirement.responseSchema);
  const path = `/api/runs/${run.id}/human-loop/${request.id}/respond`;
  const answer = { expectedRevision: request.revision, value: ['summary'] };
  assert.equal((await fetch(`${app.origin}${currentPath}`)).status, 401);
  assert.equal((await fetch(`${app.origin}${path}`, { method: 'POST', headers: { Origin: app.origin, Cookie: auth.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(answer) })).status, 403);
  assert.equal((await call(`${currentPath}?runtimeId=missing`)).status, 409);
  assert.equal((await call(path, { ...answer, ownerUserId: 'another-user' })).status, 400);
  assert.equal((await call(path, { value: ['summary'] })).status, 400);
  assert.equal((await call(path, { ...answer, value: ['unknown'] })).status, 400);
  assert.equal((await call(path, { ...answer, expectedRevision: 100 })).status, 409);
  const { runtime } = await jsonCall(call, '/api/runtimes', { displayName: 'Isolated runtime' });
  assert.equal((await call(`${path}?runtimeId=${runtime.id}`, answer)).status, 404);
  // Re-login/reload can discover the durable open question without old events.
  const reconnected = client(app.origin, await session(app.origin));
  assert.equal((await jsonCall(reconnected, currentPath)).request.id, request.id);
  const responses = await Promise.all([reconnected(path, answer), call(path, answer)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const completed = await settled(call, run.id);
  assert.equal(completed.id, run.id); assert.equal(completed.status, 'completed');
  assert.match(completed.output, /已收到用户回答/);
  assert.match(resumedContext, /summary/);
  assert.equal((await jsonCall(call, currentPath)).request, undefined);
  const { events } = await jsonCall(call, `/api/runs/${run.id}/events`);
  assert.equal(events.filter((event: { type: string }) => event.type === 'human_loop.answered').length, 1);
  assert.equal(events.some((event: { type: string }) => event.type === 'human_loop.resume_failed'), false);
  assert.equal((await jsonCall(call, `/api/conversations/${run.conversationId}`)).runs.length, 1);
  const database = new DatabaseSync(join(accountDataDirectory(root, TEST_OWNER), 'runtime.db'), { readOnly: true });
  try {
    const saved = database.prepare('SELECT actor_user_id, response_json FROM human_loop_responses WHERE run_id = ?').all(run.id) as Array<{ actor_user_id: string; response_json: string }>;
    assert.equal(saved.length, 1); assert.equal(saved[0]!.actor_user_id, TEST_OWNER); assert.deepEqual(JSON.parse(saved[0]!.response_json), ['summary']);
  } finally { database.close(); }
});

test("Desktop execution HIL uploads become readable sources in the same Run", async t => {
  const requirement = { kind: 'input' as const, title: '补充资料', prompt: '上传资料后继续', rationale: '需要原始资料', evidenceRefs: [],
    responseSchema: { type: 'form' as const, fields: [{ id: 'files', label: '附件', valueType: 'source_files' as const, required: true }] },
    resume: { mode: 'continue_step' as const } };
  const base = humanLoopModel(requirement);
  let sourceId = '', read = false, observed = false;
  const model: typeof base = { limits: base.limits, async complete(input, signal) {
    const response = await base.complete(input, signal);
    if (response.content === '已收到用户回答并完成原任务。') {
      if (!read) {
        assert.match(input.runtimeContext?.content ?? '', new RegExp(sourceId));
        read = true;
        return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'read-upload', name: 'read_source', arguments: { chunkIndex: 0 } }] };
      }
      assert.match(JSON.stringify(input.messages), /desktop uploaded value 83/); observed = true;
    }
    return response;
  } };
  const { app } = await fixture(t, modelPort(model));
  const call = client(app.origin, await session(app.origin));
  const { run } = await jsonCall(call, '/api/runs', { requestId: 'hil-upload', input: '请让我补充资料后继续回答', modelKey: 'local:test' });
  let request;
  for (let attempt = 0; attempt < 200; attempt++) {
    request = (await jsonCall(call, `/api/runs/${run.id}/human-loop/current`)).request;
    if (request) break;
    await setTimeout(10);
  }
  assert.ok(request);
  const { source } = await jsonCall(call, '/api/sources', { conversationId: run.conversationId, originalName: 'source.txt',
    contentBase64: Buffer.from('desktop uploaded value 83').toString('base64') });
  sourceId = source.id;
  await jsonCall(call, `/api/runs/${run.id}/human-loop/${request.id}/respond`, { expectedRevision: request.revision, value: { files: [sourceId] } });
  assert.equal((await settled(call, run.id)).status, 'completed');
  assert.equal(observed, true);
  const { events } = await jsonCall(call, `/api/runs/${run.id}/events`);
  assert.ok(events.some((event: { type: string; data: { toolName?: string } }) => event.type === 'tool.completed' && event.data.toolName === 'read_source'));
});

test("a cancelled Desktop Run cannot accept an old Human Loop answer", async t => {
  const { app } = await fixture(t, modelPort(humanLoopModel()));
  const call = client(app.origin, await session(app.origin));
  const { run } = await jsonCall(call, '/api/runs', { requestId: 'cancel-hil', input: '等待用户选择', modelKey: 'local:test' });
  const path = `/api/runs/${run.id}/human-loop`;
  let request;
  for (let attempt = 0; attempt < 200; attempt++) {
    request = (await jsonCall(call, `${path}/current`)).request;
    if (request) break;
    await setTimeout(10);
  }
  assert.ok(request);
  await jsonCall(call, `/api/runs/${run.id}/cancel`, {});
  assert.equal((await jsonCall(call, `${path}/current`)).request, undefined);
  assert.equal((await call(`${path}/${request.id}/respond`, { expectedRevision: request.revision, value: ['summary'] })).status, 409);
  assert.equal((await jsonCall(call, `/api/runs/${run.id}`)).run.status, 'cancelled');
});


test("model editor schema and draft probe use account auth, CSRF and the persisted configuration revision", async t => {
  const { app } = await fixture(t, null); const auth = await session(app.origin); const call = client(app.origin, auth);
  const schema = await jsonCall(call, "/api/model-configuration/schema");
  assert.deepEqual(schema.providers.map((provider: { id: string }) => provider.id), ["openai-compatible", "openai", "deepseek", "alibaba"]);
  assert.equal((await fetch(`${app.origin}/api/model-configuration/schema`)).status, 401);
  const initial = await jsonCall(call, "/api/model-configuration");
  const upstream = await fixtureProvider(); t.after(() => upstream.close());
  const configuration = { reuseCloudModels: false, providers: [{ key: "bailian", displayName: "百炼", kind: "alibaba", baseUrl: upstream.baseUrl, apiKey: "fixture-probe-key", models: [{ key: "qwen", displayName: "Qwen", providerModel: "qwen3-max", reasoning: "medium" }] }] };
  const input = { revision: initial.revision, configuration, modelKey: "qwen" };
  assert.equal((await fetch(`${app.origin}/api/model-configuration/test`, { method: "POST", headers: { Cookie: auth.cookie, Origin: app.origin, "Content-Type": "application/json" }, body: JSON.stringify(input) })).status, 403);
  const result = await jsonCall(call, "/api/model-configuration/test", input);
  assert.equal(result.ok, true); assert.equal(JSON.stringify(result).includes("fixture-probe-key"), false);
  assert.equal(upstream.calls.length, 1); assert.equal(upstream.calls[0]?.body.enable_thinking, true);
  assert.deepEqual(await jsonCall(call, "/api/model-configuration"), initial);
  assert.equal((await call("/api/model-configuration/test", { ...input, modelKey: "missing" })).status, 400);
  const stored = await jsonCall(call, "/api/model-configuration", { revision: initial.revision, configuration });
  assert.equal((await call("/api/model-configuration/test", input)).status, 409);
  assert.equal((await jsonCall(call, "/api/model-configuration")).revision, stored.revision);
});

for (const resume of [false, true]) test(resume
  ? "Desktop resumes an interrupted first resolution and serves the originally requested file"
  : "Desktop admits ordinary delivery once and serves the authored file with an unrelated attachment present", async t => {
  const goal = "写一份 HTML 项目周报案例。";
  const html = "<!doctype html><html lang='zh'><title>周报案例</title><h1>项目周报</h1><p>本周完成数据目录上线。</p></html>";
  let resolverSawAttachment = false;
  let resolverAttempts = 0;
  let executionTurns = 0;
  const toolCall = (name: string, args: unknown): ModelResponse => ({
    content: "", finishReason: "tool_calls", toolCalls: [{ id: name, name, arguments: args }],
  });
  const base = greetingModel();
  const { app } = await fixture(t, modelPort({ ...base, async complete(request, signal) {
    const tool = request.tools[0]?.name;
    if (tool === "resolve_conversation_turn") {
      resolverAttempts++;
      resolverSawAttachment ||= request.messages.some(message => message.role === "user"
        && message.content.includes("unrelated.md") && message.content.includes(goal));
      if (resume && resolverAttempts === 1) throw new AppError("MODEL_ERROR", "provider unavailable", 502);
      if (resume) assert.ok(request.runtimeContext?.content.includes(goal));
      return toolCall(tool, {
        mode: "execute", relation: resume ? "continue_prior" : "new_goal", inputs: [], effectiveGoal: goal,
        taskIntent: { fileRequests: [{ targetId: "report", purpose: goal, requestQuote: goal, format: "html" }] },
        evidenceStrategy: "none", userConstraints: [], memoryAction: "none", memoryIntents: [], requiredCapabilityReferences: [],
      });
    }
    assert.notEqual(tool, "submit_outcome_plan");
    assert.notEqual(tool, "submit_plan_field_correction");
    if (tool === "submit_review") return base.complete(request, signal);
    if (tool === "select_methods") return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "methods", name: tool,
      arguments: Object.fromEntries(Object.keys((request.tools[0].inputSchema as any).properties).map(key => [key, []])) }] };
    executionTurns++;
    if (executionTurns === 1) return toolCall("computer_write_file", { path: "weekly.html", mode: "create", content: html, deliveryTargetId: "report" });
    assert.ok(request.tools.every(tool => tool.name !== "bind_delivery_target"));
    return { content: "周报案例已写入 weekly.html。", finishReason: "stop", toolCalls: [] };
  } }));
  const call = client(app.origin, await session(app.origin));
  const conversationId = "direct-delivery";
  const { source } = await jsonCall(call, "/api/sources", { conversationId, originalName: "unrelated.md",
    contentBase64: Buffer.from("An unrelated attachment").toString("base64") });
  const { run: original } = await jsonCall(call, "/api/runs", { requestId: "weekly", input: goal,
    modelKey: "local:test", conversationId, uploadedSourceIds: [source.id] });
  if (resume) assert.equal((await settled(call, original.id)).status, "failed");
  const run = resume ? (await jsonCall(call, "/api/runs", { requestId: "weekly-resume", input: "继续",
    modelKey: "local:test", conversationId })).run : original;
  const result = await settled(call, run.id);
  const { events } = await jsonCall(call, `/api/runs/${run.id}/events`);
  assert.equal(result.status, "completed", JSON.stringify(events.filter((e: { type: string }) => /failed|rejected/.test(e.type))).slice(-1500));
  assert.ok(resolverSawAttachment);
  assert.equal(resolverAttempts, resume ? 2 : 1);
  assert.ok(!events.some((e: { type: string }) => e.type === "conversation.turn.resolution_rejected"));
  assert.equal(events.filter((e: { type: string }) => e.type === "plan.admitted").length, 1);
  const resolution = events.find((e: { type: string }) => e.type === "conversation.turn.resolved").data;
  assert.equal(resolution.evidenceStrategy, "none");
  if (resume) assert.equal(resolution.targetRunId, original.id);
  assert.equal(resolution.schema, "agentloop.conversationTurnResolution/v3");
  assert.deepEqual(resolution.inputs, []);
  assert.equal(resolution.taskIntent.deliverables[0].targetId, "report");
  assert.ok(!events.some((e: { data: { toolName?: string } }) => e.data.toolName === "read_source"));
  const { artifacts } = await jsonCall(call, `/api/runs/${run.id}/artifacts`);
  const delivered = artifacts.find((item: { name: string; role: string }) => item.name === "weekly.html" && item.role === "final");
  assert.ok(delivered, JSON.stringify(artifacts));
  const download = await call(`/api/runs/${run.id}/artifacts/${delivered.id}/download`);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), html);
});

test("verified agent packages coexist on Desktop, retain ownership after restart and reject cross-agent reads",async t=>{
  const {pathToFileURL}=await import("node:url");
  const {execFileSync}=await import("node:child_process");
  const {packageDesignAgent}=await import("../../../agents/design-agent/package.ts");
  const {packageReportAgent}=await import("../../../agents/report-agent/package.ts");
  const {verifyExternalModule}=await import("@zhujun/agentloop-agent");
  const root=await mkdtemp(join(tmpdir(),"desktop-packages-"));
  let app:OwnedApplication|undefined;
  t.after(async()=>{
    await app?.close();
    execFileSync("chmod",["-R","u+w",root]);await rm(root,{recursive:true,force:true});
  });
  // Host peers live outside the immutable release inventory.
  const {symlink}=await import("node:fs/promises");
  const hostModules=new URL("../../../node_modules/",import.meta.url);
  await mkdir(join(root,"node_modules","@zhujun"),{recursive:true});
  for(const peer of ["sharp","playwright-core","@zhujun/agentloop"])await symlink(new URL(peer,hostModules),join(root,"node_modules",peer),"dir");
  const packages=await Promise.all([packageDesignAgent(join(root,"design")),packageReportAgent(join(root,"report"))]);
  const deployments=await Promise.all(packages.map(async(pkg,i)=>({
    module:(await import(pathToFileURL(await verifyExternalModule(pkg.inventoryPath,pkg.inventorySha256)).href)).default,
    releaseId:pkg.inventorySha256,enabled:()=>true,moduleRoot:join(root,i?"report":"design"),python:i?process.env.REPORT_MODULE_PYTHON:undefined,
  })));
  const open=async()=>{
    const next=await startDesktop({mode:"development",dataDirectory:join(root,"profile"),cloudAuth:fixtureAuth(),models:modelPort(),
      agents:()=>deployments,openBrowser:false});
    assert.equal(next.existing,false);app=next;
    return client(next.origin,await session(next.origin));
  };
  const call=await open();
  const available=(await jsonCall(call,"/api/agents")).agents;
  for (const {capabilities} of available) {
    assert.equal(capabilities.executor.nodeVersion, process.versions.node);
    assert.match(capabilities.executor.pythonVersion, /^3\./);
    assert.deepEqual(capabilities.executor.databaseDrivers, ["sqlite3"]);
  }
  assert.deepEqual(available.map((a:any)=>a.agentId),["general-agent","design-agent",...process.env.REPORT_MODULE_PYTHON?["report-agent"]:[]]);
  const results=[];
  for(const agent of available.slice(1)) {
    const suffix="?agentId="+agent.agentId;
    const scoped:ReturnType<typeof client>=(path,body)=>call(path+suffix,body);
    const input={requestId:"run-"+agent.agentId,input:"你好",modelKey:"local:test"};
    const {run}=await jsonCall(scoped,"/api/runs",input);
    assert.equal((await settled(scoped,run.id)).status,"completed");
    assert.notEqual((await call("/api/runs/"+run.id)).status,200);
    results.push({suffix,id:run.id,input});
  }
  await app!.close();app=undefined;
  const restored=await open();
  for(const {suffix,id,input} of results) {
    assert.equal((await jsonCall(restored,"/api/runs"+suffix,input)).run.id,id);
    assert.equal((await jsonCall(restored,"/api/runs/"+id+suffix)).run.status,"completed");
  }
});
