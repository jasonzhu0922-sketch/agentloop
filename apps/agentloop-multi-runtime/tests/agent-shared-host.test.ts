import assert from "node:assert/strict";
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
