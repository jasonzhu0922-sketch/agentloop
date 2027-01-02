import test from "node:test";
import assert from "node:assert/strict";
import {chmod,mkdir,mkdtemp,readdir,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {AppDatabase,SkillService} from "@zhujun/agentloop";
import {bindAgentSkills,generalAgentModule,mergeAgentTools,selectMcpServers,verifyAgentDependencies} from "../dist/index.js";

test("one installed source per selected origin, independent copies and no shared catalog pruning",async t=>{
  const root=await mkdtemp(join(tmpdir(),"scope-")),db=new AppDatabase(":memory:");
  const store=join(root,"store");
  t.after(async()=>{
    await db.close();
    const dir=join(store,"discovered");
    for(const hash of await readdir(dir).catch(()=>[]))await chmod(join(dir,hash),0o700);
    await rm(root,{recursive:true,force:true});
  });
  const dirs=["kernel","host","agent","other"].map(id=>join(root,id));
  const roots=dirs.map(dir=>join(dir,"same"));
  const body=(id:string)=>"---\nname: same\ndescription: test\n---\n"+id;
  for(const [i,path] of roots.entries()){
    await mkdir(path,{recursive:true});
    await writeFile(join(path,"SKILL.md"),body("version-"+i));
  }
  const bind=(origin:"host"|"agent"|"kernel",paths=[roots[2]])=>bindAgentSkills({
    kernelDirectories:[dirs[0]],host:{skillDirectories:dirs.slice(0,2)},
    contribution:{skillOptions:{skillPackageRoots:paths},skillSelection:[{name:"same",origin}]}});
  const bindings=await Promise.all([bind("kernel"),bind("host"),bind("agent")]);
  assert.equal(new Set(bindings.map(b=>b[0].packageHash)).size,3);
  await assert.rejects(bind("agent",roots.slice(2)),/duplicate_agent_skill/);
  await assert.rejects(bind("agent",[roots[0]]),/unavailable/);
  await assert.rejects(bind("agent",[join(root,"missing")]),/unavailable/);
  const services=bindings.map(packageBindings=>new SkillService(db,{packageBindings,packageStoreRoot:store}));
  for(const [i,service] of services.entries()){
    await service.syncSkillDirectories();
    const [skill]=await service.resolveForConversation("user");
    assert.ok(skill.instructions.includes("version-"+i));

  }
  const first=await services[0].resolveForConversation("user");
  await writeFile(join(roots[0],"SKILL.md"),body("replaced"));
  await assert.rejects(services[0].refreshSkillDirectory(),/bound_skill_package_changed/);
  await services[0].assertIntegrity(first);
  const copy=first[0].package!.root;
  await chmod(copy,0o700);await chmod(join(copy,"SKILL.md"),0o600);
  await writeFile(join(copy,"SKILL.md"),body("tampered"));
  await assert.rejects(services[0].assertIntegrity(first),/no longer matches/);
  for(const service of services.slice(1)){
    await service.syncSkillDirectories();
    const skills=await service.resolveForConversation("user");
    await service.assertIntegrity(skills);
    await chmod(skills[0].package!.root,0o700);
  }
});

test("native operation and capability requirements are independent, optional dependencies do not block",()=>{
  const op={key:"shared",toolName:"read"};
  const tool={name:"probe",source:{id:"shared",transport:"mcp",toolName:"read"}} as any;
  const module={...generalAgentModule,requirements:{mcpOperations:[op]}};
  const skills=[{name:"method",declaration:{requirements:{mcpServers:["shared"],mcpOperations:[op]},
    workflow:{requiredToolCapabilities:["lookup"],optionalToolCapabilities:["other"]}}}] as any;
  const catalog=[{capabilityIds:["lookup"]}];
  assert.throws(()=>verifyAgentDependencies(module,[],[],catalog),/mcp_operation_missing/);
  assert.match(verifyAgentDependencies(generalAgentModule,skills,[],catalog).get("method")!,/skill_mcp_missing/);
  assert.match(verifyAgentDependencies(generalAgentModule,skills,[{...tool,source:{...tool.source,toolName:"export"}}],catalog).get("method")!,/mcp_operation_missing/);
  assert.match(verifyAgentDependencies(module,skills,[tool],[]).get("method")!,/skill_tool_capability_missing/);
  assert.equal(verifyAgentDependencies(module,skills,[tool],catalog).size,0);
  assert.throws(()=>mergeAgentTools([tool],[tool]),/duplicate_agent_tool/);
  const installed=[{key:"shared",transport:"http" as const,url:"https://test.invalid",toolAllowlist:["read","export"],toolBlocklist:["export"]}];
  for(const toolAllowlist of [[],["export"],["future"]])assert.deepEqual(selectMcpServers(installed,[{key:"shared",toolAllowlist}]),[]);
  assert.deepEqual(selectMcpServers(installed,[{key:"shared",toolAllowlist:"*"}])[0].toolAllowlist,["read"]);
});
