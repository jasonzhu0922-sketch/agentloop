import assert from "node:assert/strict";
import {migrateDeploymentKeys, normalizeDeploymentCapacity} from "../src/router/persistence/state-migrations.ts";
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
    await assert.rejects(store.recordContinuation("report","general"),/lineage/);
    await db.prepare("INSERT INTO runs(id,owner_user_id,parent_run_id,depth,allow_dangerous_tools,status,input,created_at) VALUES ('child','user','report',1,0,'running','task',101)").run();
    await db.prepare("INSERT INTO run_checkpoints(id,run_id,child_run_id,reason,snapshot_json,created_at) VALUES ('checkpoint','report','child','execution_authority_lost','{}',101)").run();
    await store.recordContinuation("report","child");
    const unknown={dispatchKey:"old",assignmentId:"old",ownerUserId:"user",now:100,leaseMs:1};
    assert.equal((await store.claim(unknown)).kind,"claimed");
    assert.equal((await store.claim({...unknown,now:200})).kind,"in_flight");
    const reopened = new HostDispatchStore(db,"shared");
    assert.deepEqual(await reopened.ownedRunIds(target("general")),["general"]);
    assert.deepEqual(await reopened.ownedRunIds(target("report")),["report","child"]);
  } finally { await db.close(); }
});

test("deployment migration preview, collision refusal, transactional retry and idempotence",async()=>{
  const {db,registry}=await fixture();
  try {
    const old=deployment("report","old");
    await registry.put("deployment","old",{...old,maxConcurrentRuns:3});
    assert.equal((await migrateDeploymentKeys(db)).changes,1);
    await registry.put("deployment","bad",{...old,runtimeId:"bad"});
    await assert.rejects(migrateDeploymentKeys(db,true),/conflict/);
    assert.ok(await registry.get("deployment","old"));
    await db.prepare("DELETE FROM mr_platform_records WHERE kind='deployment' AND id='bad'").run();
    await assert.rejects(db.transaction(async()=>{await migrateDeploymentKeys(db,true); throw Error("rollback")}));
    assert.equal((await migrateDeploymentKeys(db,true)).changes,1);
    assert.equal((await migrateDeploymentKeys(db,true)).changes,0);
    await normalizeDeploymentCapacity(db);
    await normalizeDeploymentCapacity(db);
    await registry.registerDeployment(old);
  } finally {await db.close()}
});

test("instance missing, draining, stale and exhausted snapshots cannot admit on a healthy node",async()=>{
  const {store,db,registry,task}=await fixture();
  try {
    const a=deployment("third","shared"), b=deployment("report","shared");
    for (const item of [a,b]) await registry.registerDeployment(item);
    for (const id of ["third-a","report-a","report-b"]) await registry.setRuntimeState(id,"offline","test");
    await store.seedRuntimes([{id:"shared",profile:"general",endpoint:a.endpoint,status:"ready",maxConcurrentRuns:2,activeRunCount:0,capabilities:a.capabilities}],100);
    const general={binding:a,status:"ready" as const,activeRunCount:0,maxConcurrentRuns:1};
    const report={...general,binding:b};
    const snapshot={runtimeId:"shared",status:"ready" as const,activeRunCount:0,queuedRunCount:0,generation:1,sequence:1,observedAt:100,instances:[general]};
    const options={heartbeatTtlMs:1000,reservationTtlMs:100,now:101};
    await store.heartbeat(snapshot);
    assert.equal(await store.deploymentReady(b,101),false);
    await assert.rejects(store.reserve(task("missing"),options),/capacity/);
    await store.heartbeat({...snapshot,sequence:2,instances:[general,{...report,status:"draining"}]});
    await assert.rejects(store.heartbeat(snapshot),/stale/);
    await assert.rejects(store.reserve(task("drained"),options),/capacity/);
    const accepted=await store.reserve(task("one","third"),options);
    assert.equal(accepted.runtimeId,"shared");
    await assert.rejects(store.reserve(task("two","third"),options),/capacity/);
    await store.heartbeat({...snapshot,sequence:3,instances:[general,report]});
    await assert.rejects(registry.setDeploymentState({...b,storageDomainId:"unknown"},"draining","admin"),/unknown_deployment/);
    await registry.setDeploymentState(b,"draining","admin");
    assert.equal(await store.deploymentReady(b,101),false);
    assert.equal(await store.deploymentReady(a,101),true);
    await assert.rejects(store.reserve(task("paused"),options),/capacity/);
    await registry.setDeploymentState(b,"ready","admin");
    // The Host accepted the first reservation before its HTTP acknowledgement arrived.
    await store.heartbeat({...snapshot,sequence:4,activeRunCount:1,activeAssignmentIds:[accepted.id],
      instances:[{...general,activeRunCount:1},report]});
    await assert.rejects(store.reserve(task("full","third"),options),/capacity/);
    assert.equal((await store.reserve(task("three"),options)).runtimeId,"shared");
    assert.equal((await store.reserve(task("one","third"),options)).id,accepted.id);
  }finally{await db.close()}
});
