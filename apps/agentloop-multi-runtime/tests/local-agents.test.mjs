import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp,writeFile } from "node:fs/promises";
import { join,resolve } from "node:path";
import { AppDatabase, removeSkillPackage } from "@zhujun/agentloop";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { SkillAssetService } from "../src/platform/skills/skill-assets.ts";
import { loadCurrentAgents } from "../src/platform/current-agents.ts";
import { loadAgentInstance,readHostEntries } from "../src/platform/deployment-config.ts";
import { prepareLocalAgents } from "../scripts/local-agents.mjs";
import { convert } from "../scripts/convert-local-agents.mjs";

test("current sources keep stable nodes, independent Agent bindings and no historical Host",async t=>{
  const root=await mkdtemp(resolve(".startup-test-")), db=new AppDatabase(":memory:");
  t.after(async()=>{await db.close();await removeSkillPackage(root)});
  const registry=new AgentRegistry(db),store=new ControlPlaneStore(db,registry);
  await store.ready();
  const assets=new SkillAssetService(db,registry,join(root,"assets"));
  const agents=["design-agent","report-agent"].map(agentId=>({agentId,storageDomainId:agentId,capabilities:[],
    moduleConfig:{kernelSkillNames:agentId==="design-agent"?["frontend-design"]:[]}}));
  const runtimes=[["design-agent","report-agent"],["report-agent"]].map((agents,i)=>({
    runtimeId:"node-"+i,endpoint:"http://127.0.0.1:"+(8800+i),serviceTokenEnv:"TEST_TOKEN",maxConcurrentRuns:2,agents}));
  const local=join(root,"local.json");
  async function boot(){
    await writeFile(local,JSON.stringify({agents,runtimes}));
    const dir=await mkdtemp(join(root,"boot-"));
    const config=await prepareLocalAgents(process.cwd(),dir,local,"127.0.0.1");
    const {deployments}=await loadCurrentAgents(assets,[],config.path);
    for(const host of config.hosts) {
      const instances=await readHostEntries(host.configPath,host.runtimeId);
      for(const entry of instances) {
        const loaded=await loadAgentInstance(host.configPath,host.runtimeId,entry);
        assert.equal(loaded.module.manifest.agentId,entry.deployment.agentId);
        assert.equal(entry.preparedSkills.some(s=>s.name==="design-export"),entry.deployment.agentId==="design-agent");
      }
    }
    return deployments;
  }
  const first=await boot();
  assert.deepEqual(await boot(),first);
  assert.equal((await registry.list("release")).length,2);
  agents[0].moduleConfig.kernelSkillNames=[];
  const next=await boot();
  assert.notEqual(first[0].releaseId,next[0].releaseId);
  assert.deepEqual(first.slice(1),next.slice(1));
  assert.equal((await registry.list("deployment")).length,3);
  assert.deepEqual(next.map(d=>[d.runtimeId,d.endpoint]),first.map(d=>[d.runtimeId,d.endpoint]));
  const old=first.map(d=>({runtimeId:d.runtimeId,instances:[{deployment:d,release:d}]}));
  const migrated=await convert({runtimes,currentReleases:next.slice(1)},old);
  assert.deepEqual(migrated.agents.map(a=>a.agentId),["report-agent"]);
});
