import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertAgentContributions, generalAgentModule, partitionProviders } from "@zhujun/agentloop-agent";
import { verifyExternalModule } from "../apps/agentloop-multi-runtime/src/platform/module-package.ts";

const root=resolve(import.meta.dirname,"..");
const read=async file=>readFile(resolve(root,file));
const delivery=JSON.parse(await read("delivery.json"));
assert.equal(delivery.packages.length,5);
for(const pkg of delivery.packages) {
  assert.equal(createHash("sha256").update(await read(pkg.file)).digest("hex"),pkg.sha256);
  const installed=JSON.parse(await read("node_modules/"+pkg.name+"/package.json"));
  assert.equal(installed.version,pkg.version);
  await import(pkg.name);
}
assertAgentContributions(await generalAgentModule.prepare({}),"general-agent");
const modules=JSON.parse(await read("modules.json"));
assert.deepEqual(Object.keys(modules).sort(),["data-module","design","report"]);
for(const [folder,{agentId,inventorySha256}] of Object.entries(modules)) {
  assert.equal(agentId,folder==="data-module"?"data-agent":folder+"-agent");
  const entry=await verifyExternalModule(resolve(root,folder,"module-inventory.json"),inventorySha256);
  const loaded=await import(pathToFileURL(entry).href);
  const mod=loaded.default;
  assert.equal(mod.manifest.agentId,agentId);
  if(agentId==="data-agent") {
    assert.throws(()=>mod.prepare({}),/authorized_data_services_required/);
    let allowed=true;
    const service=loaded.dataAgentModule({
      facts:{}, domainResultHandoff:true,
      skills:{resolveForConversation:async()=>[{name:"data-analysis",id:"s",contentHash:"v"}]},
      scenarioForOwner:owner=>owner==="test"?{}:undefined,hostStateFor:()=>({}),
      capabilities:()=>({toolEnabled:()=>allowed,skillEnabled:()=>allowed}),
      toolsForRun:async()=>[{name:"semantic_test"}],
    });
    const contribution=await service.prepare({});
    assertAgentContributions(contribution,agentId);
    const [semantic]=mod.manifest.capabilities;
    const provider=partitionProviders([{owns:id=>id===semantic,provider:contribution.runToolProvider},
      {owns:id=>id==="connector",provider:{resolve:async()=>[{name:"connector_test"}]}}]);
    const request={runId:"test-run",actorUserId:"test",connectionIds:[semantic,"connector"]};
    const tools=await provider.resolve(request);
    assert.deepEqual(tools.map(t=>t.name),["semantic_test","connector_test"]);
    const grant={actorUserId:"test",allowedSkillIds:new Set(["s"])};
    assert.equal(tools[0].isAvailableInGrant(grant),true);
    assert.equal(tools[0].isAvailableInGrant({...grant,actorUserId:"other"}),false);
    allowed=false;
    assert.equal(tools[0].isAvailableInGrant(grant),false);
    assert.deepEqual((await provider.resolve(request)).map(t=>t.name),["connector_test"]);
  } else {
    const contribution=await mod.prepare({});
    assertAgentContributions(contribution,agentId);
    assert.ok(contribution.skillSelection.length);
    await contribution.close?.();
  }
  console.log(agentId,"ok",inventorySha256);
}
