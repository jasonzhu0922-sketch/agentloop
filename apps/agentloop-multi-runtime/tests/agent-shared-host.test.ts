import assert from "node:assert/strict";
import {migrateDeploymentKeys} from "../src/router/persistence/state-migrations.ts";
import test from "node:test";
import { AppDatabase } from "@zhujun/agentloop";
import { HostDispatchStore } from "../src/runtime-host/persistence/host-dispatch-store.ts";
import type { RuntimeDispatchEnvelope } from "../src/shared/contracts.ts";
import { deployment, fixture } from "./agent-platform.test.ts";

const target = (agentId: string) => ({ runtimeId:"shared", agentId, releaseId:"r1", storageDomainId:"domain", protocolVersion:2 as const });

test("two deployments share one endpoint", async () => {
  const f = await fixture();
  try {
    for (const id of ["third","report"]) await f.registry.registerDeployment(deployment(id,"shared"));
    assert.equal((await f.registry.list<{runtimeId:string}>("deployment")).filter(d=>d.runtimeId==="shared").length,2);
  } finally { await f.db.close(); }
});

test("shared node restart reconciles General without Report or its continuation", async () => {
  const db = new AppDatabase(":memory:");
  try {
    const store = new HostDispatchStore(db,"shared");
    await store.ready();
    for (const id of ["general","report"]) {
      const envelope = {binding:target(id),dispatchKey:id,assignmentId:id} as RuntimeDispatchEnvelope;
      const claim = {dispatchKey:id,assignmentId:id,ownerUserId:"user",now:100,leaseMs:1,envelope};
      await store.claim(claim);
      assert.equal((await store.claim({...claim,now:200})).kind,"in_flight");
      await db.prepare("INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,created_at) VALUES (?, ?, 0, 0, ?, ?, 100)").run(id,"user","running","task");
      await store.accept(id,id);
      assert.equal((await store.claim(claim)).kind,"accepted");
    }
    await store.recordContinuation("report","child");
    const reopened = new HostDispatchStore(db,"shared");
    assert.deepEqual(await reopened.ownedRunIds(target("general")),["general"]);
    assert.deepEqual(await reopened.ownedRunIds(target("report")),["report","child"]);
  } finally { await db.close(); }
});

test("deployment migration preview, collision refusal, transactional retry and idempotence",async()=>{
  const {db,registry}=await fixture();
  try {
    const old=deployment("report","old");
    await registry.put("deployment","old",old);
    assert.equal((await migrateDeploymentKeys(db)).changes,1);
    await registry.put("deployment","bad",{...old,runtimeId:"bad"});
    await assert.rejects(migrateDeploymentKeys(db,true),/conflict/);
    assert.ok(await registry.get("deployment","old"));
    await db.prepare("DELETE FROM mr_platform_records WHERE kind='deployment' AND id='bad'").run();
    await assert.rejects(db.transaction(async()=>{await migrateDeploymentKeys(db,true); throw Error("rollback")}));
    assert.equal((await migrateDeploymentKeys(db,true)).changes,1);
    assert.equal((await migrateDeploymentKeys(db,true)).changes,0);
  } finally {await db.close()}
});
