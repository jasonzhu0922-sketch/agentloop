import {builtinRelease} from "../src/platform/builtin-general.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,writeFile,rm,stat,rename,symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {migrateAgentConfig} from "../scripts/migrate-agent-config.ts";
import {readPlatformConfig,readHostEntries} from "../src/platform/deployment-config.ts";
import {materializeExternalModule,verifyExternalModule} from "@zhujun/agentloop-agent";

test("configuration migration requires complete evidence, rolls back and retries without overwriting",async t=>{
  const root=await mkdtemp(join(tmpdir(),"migration-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const pkg=await materializeExternalModule({sourceRoot:root,destination:join(root,"report"),files:[],entry:{path:"index.mjs",content:"throw Error('preview must not execute code')"}});
  const agents=["general-agent","report-agent"].map(agentId=>({schema:"agentloop.agentManifest/v1",agentId,displayName:agentId,description:"test",capabilities:[]}));
  const builtin=await builtinRelease();
  const releases=agents.map(({agentId},i)=>({schema:"agentloop.agentRelease/v1",agentId,releaseId:"one",module:i?{specifier:"report",sha256:pkg.inventorySha256}:builtin.module,kernel:"k",skills:"s",python:"none",executionConfig:"e",modelKeys:[]}));
  const deployments=agents.map(({agentId})=>({runtimeId:"r1",agentId,releaseId:"one",storageDomainId:"s",protocolVersion:2,endpoint:"http://r1",serviceTokenEnv:"HOST_TOKEN",maxConcurrentRuns:3,modelKeys:[],capabilities:[]}));
  const config={schema:"agentloop.platformConfig/v2",legacyGeneral:false,agents,releases,deployments,initialActive:[]};
  const platform=join(root,"old.json"),out=join(root,"new");
  const hosts=await Promise.all(deployments.map(async(deployment,i)=>{
    const path=join(root,String(i)+".json");
    await writeFile(path,JSON.stringify({schema:"agentloop.agentHost/v1",deployment,release:releases[i],modulePath:i?"report/module-inventory.json":undefined,serviceConnectionIds:i?["trusted"]:undefined}));
    return path;
  }));
  const original=JSON.stringify(config);
  await writeFile(platform,original);
  await assert.rejects(migrateAgentConfig(platform,hosts.slice(0,1),out,true),/missing/);
  assert.equal((await migrateAgentConfig(platform,hosts,out)).state,"preview");
  await assert.rejects(stat(out),{code:"ENOENT"});
  assert.equal((await migrateAgentConfig(platform,hosts,out,true)).state,"created");
  assert.equal((await migrateAgentConfig(platform,hosts.reverse(),out,true)).state,"unchanged");
  assert.equal((await readPlatformConfig(join(out,"platform.json"))).runtimes.length,1);
  const path=join(out,"host-r1.json"),entries=await readHostEntries(path,"r1");
  assert.equal(entries.length,2);
  assert.deepEqual(entries.find(e=>e.deployment.agentId==="report-agent")?.serviceConnectionIds,["trusted"]);
  const local = join(root,"local.json"), localHost = join(root,"local-host.json"), localOut = join(root,"local");
  await writeFile(local, JSON.stringify({...config,legacyGeneral:true,agents:agents.slice(1),
    deployments:deployments.slice(1),releases:releases.slice(1)}));
  const environment = {RUNTIME_PYTHON:"/private/python"};
  await writeFile(localHost,JSON.stringify({...JSON.parse(await readFile(join(root,"1.json"),"utf8")),
    environment,localSourceRefresh:false}));
  assert.equal((await migrateAgentConfig(local,[localHost],localOut,true)).state,"created");
  assert.equal((await readPlatformConfig(join(localOut,"platform.json"))).legacyGeneral,true);
  const localNode=JSON.parse(await readFile(join(localOut,"host-r1.json"),"utf8"));
  assert.deepEqual(localNode.environment,environment);
  assert.equal(localNode.instances[0].localSourceRefresh,false);
  await assert.rejects(migrateAgentConfig(platform,[localHost,join(root,"0.json")],join(root,"conflict")),/conflicting_host_environment/);
  const oldMcp=join(root,"mcp.json");
  await writeFile(oldMcp,JSON.stringify({servers:[{key:"probe",transport:"http",url:"https://hidden.invalid/mcp"}]}));
  const preview=await previewHostCapabilities(path,oldMcp);
  assert.equal(preview.bindings.length,2);
  assert.deepEqual(preview.services,[{key:"probe",action:"register_in_router_and_confirm_operations_per_agent"}]);
  assert.ok(!JSON.stringify(preview).includes("hidden"));
  await writeFile(join(out,"platform.json"),"drift");
  await assert.rejects(migrateAgentConfig(platform,hosts,out,true),/conflict/);
  await rename(out,join(root,"quarantine"));
  assert.equal(await readFile(platform,"utf8"),original);
  deployments[1].maxConcurrentRuns=2;
  await writeFile(platform,JSON.stringify(config));
  await assert.rejects(migrateAgentConfig(platform,hosts,out,true),/conflicting/);
  await writeFile(platform,original);
  assert.equal((await migrateAgentConfig(platform,hosts,out,true)).state,"created");
  await symlink(platform,join(root,"report","unlisted"));
  await assert.rejects(verifyExternalModule(pkg.inventoryPath,pkg.inventorySha256),/unverified/);
});

import {AppDatabase} from "@zhujun/agentloop";
import {AgentRegistry} from "../src/platform/registry.ts";
import {ControlPlaneStore} from "../src/router/persistence/control-plane-store.ts";
import {migrateAgentMcpBindings} from "../src/router/persistence/state-migrations.ts";
import {previewHostCapabilities} from "../scripts/preview-host-capabilities.ts";

test("agent settings migration previews, rolls back a second write, rejects ambiguous policy and is idempotent", async t=>{
  const db=new AppDatabase(":memory:"),registry=new AgentRegistry(db);
  t.after(()=>db.close());
  await new ControlPlaneStore(db,registry).ready();
  const legacy=(agentId:string)=>({agentId,revision:3,skillNames:["*"],storageDomainId:"original",mcpServerKeys:agentId==="a"?["shared"]:[]});
  for (const id of ["a","b"]) await registry.put("agent-settings",id,legacy(id));
  await registry.put("skill-catalog","old",{agentId:"a",releaseId:"old",skills:[{name:"method"}]});
  assert.deepEqual((await migrateAgentMcpBindings(db)).reviewSkills,[{agentId:"a",releaseId:"old",names:["method"]}]);
  const apply=()=>db.transaction(()=>migrateAgentMcpBindings(db,true));
  assert.deepEqual((await migrateAgentMcpBindings(db)).affected.sort(),["a","b"]);
  assert.deepEqual(await registry.agentSettings("a"),legacy("a"));
  await registry.put("agent-settings","b",{...legacy("b"),mcpBindings:[]});
  await assert.rejects(apply,/agent_mcp_migration_conflict/);
  await registry.put("agent-settings","b",legacy("b"));
  await db.prepare(`CREATE TRIGGER stop_second BEFORE UPDATE ON mr_platform_records
    WHEN OLD.kind='agent-settings' AND EXISTS(SELECT 1 FROM mr_platform_records WHERE kind='agent-settings' AND payload LIKE '%mcpBindings%')
    BEGIN SELECT RAISE(ABORT,'second_write'); END`).run();
  await assert.rejects(apply,/second_write/);
  for(const id of ["a","b"])assert.deepEqual(await registry.agentSettings(id),legacy(id));
  await db.prepare("DROP TRIGGER stop_second").run();
  await apply();
  assert.deepEqual(await registry.agentSettings("a"),{agentId:"a",skillNames:["*"],storageDomainId:"original",revision:4,mcpBindings:[{key:"shared",toolAllowlist:"*"}]});
  assert.deepEqual((await registry.agentSettings("b")).mcpBindings,[]);
  assert.deepEqual((await apply()).affected,[]);
});
