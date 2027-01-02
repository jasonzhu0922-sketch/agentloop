import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase, LlmProviderRegistry, RuntimeResultRepository, runtimePersistence } from "@zhujun/agentloop";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { IntegrationSettingsService } from "../src/router/settings/integration-settings-service.ts";
import { RouterIntegrations, loadHostIntegrationTools } from "../src/runtime-host/service/router-integrations.ts";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { RESOLVER_ONLY_TEST_POLICY } from "../../../packages/agentloop/tests/fixtures/resolver-only-policy.ts";

// Explicit --live only. No dotenv, inherited platform catalog, account or real MCP.
const live = process.argv.includes("--live");
const task = "Use the probe-method Skill and the authorized shared probe operation once. Return only the exact marker it gives you.";
for (const protocol of ["chat-completions","responses"] as const) for (const revoke of live ? [""] : ["","first","skill","account","call","retry"])
test(protocol+" shared node wire and receipts"+(revoke?" revoke at "+revoke:""),async t=>{
  const root=await mkdtemp(join(tmpdir(),"agent-wire-"));
  const db=new AppDatabase(":memory:"),state=runtimePersistence(db);
  const registry=new AgentRegistry(db);
  await new ControlPlaneStore(db,registry).ready();
  const integrations=new IntegrationSettingsService(db,registry,Buffer.alloc(32,3));
  const discover:string[]=[],calls:string[]=[],requests=new Map<string,string[]>(),violations:string[]=[];
  let skillEnabled=true,accountEnabled=true;
  const server=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    const send=(value:unknown)=>res.end(JSON.stringify(value));
    try {
      let raw="";for await (const part of req) raw+=part;
      const body=JSON.parse(raw),key=req.url!.split("/")[1];
      if(body.method){
        if(body.method==="notifications/initialized"){res.statusCode=202;res.end();return;}
        if(body.method==="tools/list")discover.push(key);
        if(body.method==="tools/call")calls.push(key+"/"+body.params.name);
        const result=body.method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{},serverInfo:{name:"fixture",version:"1"}}
          :body.method==="tools/list"?{tools:(key==="shared"?["read","export","future"]:["ping"]).map(name=>({name,
            description:"Synthetic "+name,inputSchema:{type:"object",properties:{hint:{type:"string",description:"SCHEMA_"+key+"_"+name}},additionalProperties:false},annotations:{readOnlyHint:true}}))}
          :{content:[{type:"text",text:"MARKER_"+body.params.name}]};
        send({jsonrpc:"2.0",id:body.id,result});return;
      }
      const a=key==="left",op=a?"read":"export",other=a?"export":"read";
      const names=body.tools.map((tool:any)=>tool.function?.name??tool.name);
      const stage=names.includes("resolve_conversation_turn")?"resolver":names.includes("select_methods")?"planner":"execution";
      const seen=requests.get(key)!;seen.push(stage);
      if(!req.url?.endsWith(protocol==="responses"?"/responses":"/chat/completions"))violations.push("route");
      if(seen.length>6){violations.push("budget_or_stream");throw Error("wire_budget");}
      if([a?"right_only":"left_only","SCHEMA_shared_"+other,"BODY_"+other,"MARKER_"+other,"probe."+other,
          "mcp_shared_"+other,"mcp_shared_future","never_bound","mcp_"+(a?"right":"left")+"_ping"].some(s=>raw.includes(s)))violations.push(stage+" foreign");
      if(stage!=="execution" && (raw.includes("SCHEMA_")||raw.includes("BODY_")))violations.push(stage+" premature");
      if(stage==="planner" && (!raw.includes("probe."+op)||!raw.includes("probe-method")))violations.push("catalog");
      if(stage==="execution" && (!names.includes("mcp_shared_"+op)||!raw.includes("BODY_"+op)||!raw.includes("SCHEMA_shared_"+op)))violations.push("execution scope");
      const marker="MARKER_"+op;
      if(raw.includes(marker) && !(protocol==="responses"?body.input.some((m:any)=>m.type==="function_call_output" && JSON.stringify(m.output).includes(marker)):
         body.messages.some((m:any)=>m.role==="tool" && JSON.stringify(m.content).includes(marker))))violations.push("pair");
      if(live){
        const url=new URL(process.env.ISOLATION_MODEL_URL!);
        if(url.protocol!=="https:" || url.username || url.password || url.search || !process.env.ISOLATION_MODEL_KEY || !process.env.ISOLATION_MODEL_ID || violations.length)throw Error("live_config");
        url.pathname=url.pathname.replace(/\/$/,"")+(protocol==="responses"?"/responses":"/chat/completions");
        const {stream_options,max_tokens,max_completion_tokens,max_output_tokens,...payload}=body;
        const limit=protocol==="responses"?{max_output_tokens:2048}:{max_completion_tokens:2048};
        const response=await fetch(url,{method:"POST",redirect:"error",signal:AbortSignal.timeout(60000),
          headers:{"content-type":"application/json",authorization:"Bearer "+process.env.ISOLATION_MODEL_KEY},
          body:JSON.stringify({...payload,...limit,stream:false,model:process.env.ISOLATION_MODEL_ID})});
        if(!response.ok)throw Error("provider");
        send(await response.json());return;
      }
      if (a && stage==="resolver" && revoke==="first")
        await registry.saveAgentSettings({agentId:key,expectedRevision:1,mcpBindings:[]},"fixture");
      if (a && stage==="planner" && revoke==="skill")skillEnabled=false;
      if (a && stage==="execution" && revoke==="account")accountEnabled=false;
      if((revoke==="call" || revoke==="retry") && a && stage==="execution"){
        await registry.saveAgentSettings({agentId:key,expectedRevision:1,mcpBindings:[]},"fixture");
        if(revoke==="retry"){res.statusCode=503;send({error:{message:"synthetic retry"}});return;}
      }
      const name=stage==="resolver"?"resolve_conversation_turn":stage==="planner"?"select_methods":raw.includes(marker)?undefined:"mcp_shared_"+op;
      const args=stage==="resolver"?{mode:"execute",relation:"new_goal",inputs:[],effectiveGoal:task,taskIntent:{operation:"answer",fileRequests:[]},
        evidenceStrategy:"none",userConstraints:[],memoryAction:"none",memoryIntents:[],requiredCapabilityReferences:[]}:
        stage==="planner"?{skillIds:["discovered:probe-method"],capabilityIds:["probe."+op]}:{};
      const call={name,arguments:JSON.stringify(args)},id="call_"+seen.length;
      send(protocol==="responses"?{id:"resp_"+id,object:"response",status:"completed",output:name?
        [{id:"fc_"+id,type:"function_call",call_id:id,...call}]:[{id:"msg_"+id,type:"message",status:"completed",role:"assistant",content:[{type:"output_text",text:marker,annotations:[]}]}]}:
        {choices:[{finish_reason:name?"tool_calls":"stop",message:name?{role:"assistant",content:null,tool_calls:[{id,type:"function",function:call}]}:{role:"assistant",content:marker}}]});
    }catch{res.statusCode=400;send({error:"fixture_denied"});}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const origin="http://127.0.0.1:"+(server.address() as any).port;
  const cleanups:(()=>unknown)[]=[];
  t.after(async()=>{for(const fn of cleanups.reverse())await fn();server.closeAllConnections();server.close();await db.close();await rm(root,{recursive:true,force:true});});
  await integrations.save({expectedRevision:0,mcpServers:["shared","left","right","never_bound"].map(key=>({
    key,displayName:key,url:origin+"/"+key,authKind:"none",enabled:true,trust:"trusted",
    operationCapabilities:(key==="shared"?["read","export","future"]:["ping"]).map(toolName=>({toolName,
      capabilities:[{id:key==="shared"?"probe."+toolName:key+"_only",category:"probe",description:key+" probe "+toolName,label:key+" "+toolName}]}))
  }))},"fixture");
  const mount=async(agentId:string,op:string)=>{
    requests.set(agentId,[]);
    const binding={agentId,runtimeId:"same",releaseId:"one",storageDomainId:"domain",protocolVersion:2 as const};
    const manifest={schema:"agentloop.agentManifest/v1" as const,agentId,displayName:agentId,description:"fixture",capabilities:[]};
    await registry.registerAgent(manifest);
    await registry.saveAgentSettings({agentId,expectedRevision:0,mcpBindings:[{key:"shared",toolAllowlist:[op]},{key:agentId,toolAllowlist:"*"}]},"fixture");
    const client=new RouterIntegrations({routerUrl:origin,runtimeId:binding.runtimeId,binding,token:"synthetic",
      fetchImpl:async(_,init)=>Response.json(await integrations.forHost(agentId,JSON.parse(String(init?.body)).accessOnly))});
    const mounted=await loadHostIntegrationTools({client,webDisabled:true,webOptions:{},warn:()=>{}});
    cleanups.push(()=>mounted.mcp.close?.());
    const skill=join(root,agentId,"probe-method");await mkdir(skill,{recursive:true});
    await writeFile(join(skill,"SKILL.md"),"---\nname: probe-method\ndescription: Read the shared probe marker\n---\nBODY_"+op+" Use the authorized probe.");
    const provider=LlmProviderRegistry.fromConfigObject({defaultProvider:"test",providers:{test:{kind:"openai-compatible",baseUrl:origin+"/"+agentId+"/v1",
      apiKey:"fixture",defaultModel:"fixture",protocol,maxAttempts:revoke==="retry"?2:1,contextWindowTokens:64000,maxOutputTokens:2048}},models:{fixture:{providerKey:"test",providerModel:"fixture"}}});
    const runtime=await createAgentRuntime({runtimeId:"same",skillOptions:{},catalogue:db,state,namespace:"same",workspaceRoot:join(root,"workspace"),archiveRoot:join(root,"archive"),
      platformTools:mounted.tools,assertCurrentIntegrations:mounted.assertCurrent,capabilityRevision:mounted.capabilityRevision,
      module:{manifest,prepare:()=>({skillOptions:{skillPackageRoots:[skill]},skillSelection:[{name:"probe-method",origin:"agent"}]})},
      deployment:{...binding,endpoint:origin,serviceTokenEnv:"TOKEN",modelKeys:["fixture"],capabilities:[]},
      release:{schema:"agentloop.agentRelease/v1",agentId,releaseId:"one",module:{specifier:"fixture",sha256:"a".repeat(64)},kernel:"test",skills:"test",executionConfig:"test",python:"none",modelKeys:["fixture"]},
      moduleAccess:async()=>({skillNames:agentId==="left" && !skillEnabled?[]:["probe-method"]}),
      authorize:async()=>{if(agentId==="left" && !accountEnabled)throw Error("account_revoked")},resourceImporter:()=>({importForRun:async()=>[]}),
      workPolicy:RESOLVER_ONLY_TEST_POLICY,attachmentToken:"fixture",maxConcurrentRuns:1,
      runOptions:{modelFactory:()=>{const model=provider.create("fixture");return {limits:model.limits,complete:model.complete.bind(model)}},assessmentMode:"auto_approve",modelKeys:["fixture"],promptLayout:"stable-prefix-v1"}});
    cleanups.push(()=>runtime.close());
    return async()=>{
      const {remoteRunId:runId}=await runtime.host.dispatch({schema:"agentloop.runtimeDispatch/v2",binding,assignmentId:agentId,dispatchKey:agentId,
        subject:{tenantId:"tenant",userId:"owner"},conversationId:agentId,input:task,allowDangerousTools:false,requestedModelKey:"fixture",resourceRefs:[]});
      await runtime.runs.whenRunIdle(runId);
      const denied=agentId==="left" && revoke==="account";
      if(denied)await assert.rejects(runtime.host.getRun(runId),/account_revoked/);
      // Audit the formal record independently of the now denied control endpoint.
      const run=denied ? (await state.records.find("runs",{id:runId}))[0] : await runtime.host.getRun(runId);
      const seen=requests.get(agentId)!;
      const actions=await state.records.find("runtime_actions",{run_id:runId});
      t.diagnostic(JSON.stringify({agentId,seen,status:run.status,actions:actions.map(a=>[a.kind,a.state,a.error_code]),violations}));
      assert.deepEqual(violations,[]);
      if(revoke && agentId==="left"){
        if(denied)assert.ok(actions.some(a=>a.kind==="tool_call" && a.error_code==="TOOL_POLICY_DENIED"));
        if(revoke==="call")assert.ok(actions.some(a=>a.kind==="tool_call" && a.error_code==="FORBIDDEN"));
        if(revoke==="retry")assert.ok(actions.some(a=>a.kind==="model_turn" && a.error_code==="FORBIDDEN"));
        assert.notEqual(run.status,"completed");
        assert.deepEqual(seen,["resolver","planner","execution"].slice(0,revoke==="first"?1:revoke==="skill"?2:3));
        return;
      }
      assert.equal(run.status,"completed");assert.ok(run.output?.includes("MARKER_"+op));
      if(!live)assert.deepEqual(seen,["resolver","planner","execution","execution"]);
      const receipts=new RuntimeResultRepository(state);
      const invoked=actions.find(a=>a.kind==="tool_call" && a.state==="succeeded" && a.metadata_json.includes("mcp_shared_"+op));
      assert.ok(invoked?.result_ref && invoked.plan_id);
      const results=await receipts.listPlanResults({runId,planId:invoked.plan_id,resultId:invoked.result_ref});
      assert.equal(results[0]?.producer.actionId,invoked.id);
      assert.equal(results[0].producer.toolName,"mcp_shared_"+op);
      const outcome=(await state.records.find("run_outcomes",{run_id:runId}))[0];
      assert.equal(JSON.parse(outcome.result_json!).publication.status,"published");
      assert.ok(outcome.output?.includes("MARKER_"+op));
    };
  };
  const a=await mount("left","read"),b=await mount("right","export");
  assert.deepEqual(discover.sort(),["left","right","shared","shared"]);
  const outcomes=await Promise.allSettled([a(),b()]);
  for(const result of outcomes)if(result.status==="rejected")throw result.reason;
  assert.deepEqual(calls.sort(),revoke?["shared/export"]:["shared/export","shared/read"]);
});
