import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { AppDatabase, RedisRuntimeRecords, RuntimeRedisClient, runtimePersistence, removeSkillPackage, type ModelAdapter, type ModelInvocation } from "@zhujun/agentloop";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import type { AgentModule } from "@zhujun/agentloop-agent";

import { model } from "./fixtures/platform-synthetic-model.ts";

for (const storage of ["sqlite", ...(process.env.AGENTLOOP_TEST_REDIS_URL ? ["redis"] : [])])
test(`${storage} Host preserves a required user decision and current protocol when reopened`, async () => {
  const root = await mkdtemp(join(tmpdir(), "host-waiting-input-")), db = new AppDatabase(":memory:");
  const state = storage === "redis"
    ? await RedisRuntimeRecords.open(new RuntimeRedisClient(process.env.AGENTLOOP_TEST_REDIS_URL!), { prefix: `host-input:{${createHash("sha256").update(root).digest("hex")}}` })
    : runtimePersistence(db);
  const binding = { agentId: "input-agent", releaseId: "r1", runtimeId: "input-host", storageDomainId: "input-domain", protocolVersion: 2 as const };
  let resolverCalls = 0;
  const adapter: ModelAdapter = { limits: model.limits, complete: async input => {
    const intentControl = input.tools.find(tool => tool.name === "submit_first_decision" || tool.name === "resolve_conversation_turn");
    if (intentControl && ++resolverCalls === 1) return {
      content: "", finishReason: "tool_calls", toolCalls: [{ id: "question", name: intentControl.name === "submit_first_decision" ? intentControl.name : "clarify_goal", arguments: {
        subject: "确认开始", question: "现在开始问候吗？",
        rationale: "用户要求先确认再开始。", responseFormat: { acceptLabel: "开始问候", rejectLabel: "取消" },
      } }],
    };
    return model.complete(input);
  } };
  const create = (capabilityRevision="original") => createAgentRuntime({ capabilityRevision, runtimeId: binding.runtimeId, state, catalogue: db, namespace: "host-input",
    workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") },
    runOptions: { modelFactory: () => adapter, modelKeys: ["fixture"], requireExplicitModel: true },
    // Reconciliation uses hot Run records, independently of SQL history export.
    ...(storage === "redis" ? { historyConfig: { url: "postgresql://127.0.0.1:1/unavailable", timeoutMs: 30 } } : {}),
    maxConcurrentRuns: 1, attachmentToken: "unused", resourceImporter: () => ({ importForRun: async () => [] }),
    module: { manifest: { schema: "agentloop.agentManifest/v1", agentId: binding.agentId, displayName: "Input Agent", description: "Input boundary", capabilities: [] }, prepare: () => ({}) },
    deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
    authorize: async () => {},
  });
  let runtime: Awaited<ReturnType<typeof create>> | undefined;
  try {
    runtime = await create();
    assert.equal(runtime.executorVerification.executorId, binding.runtimeId);
    assert.equal(runtime.executorVerification.backend, "sandbox");
    assert.deepEqual(runtime.runs.executorBinding, { id: binding.runtimeId, backend: "sandbox" });
    await runtime.history.worker?.close();
    const question = (id: string) => ({ schema: "agentloop.runtimeDispatch/v2" as const, binding,
      subject: { tenantId: "tenant", userId: "user" }, assignmentId: `${id}-assignment`, dispatchKey: `${id}-dispatch`,
      conversationId: `${id}-conversation`, input: "先问我是否开始，再给我一句问候。", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
    const accepted = await runtime.host.dispatch(question("question"));
    await runtime.runs.whenRunIdle(accepted.remoteRunId);
    const owner = (await state.records.find("runs", { id: accepted.remoteRunId }))[0]!.owner_user_id;
    const request = await runtime.host.currentHumanLoop(accepted.remoteRunId); assert.ok(request);
    assert.equal(await runtime.canRetire(), false);
    assert.equal(await runtime.runs.reconcileInterruptedRuns(await runtime.ledger.ownedRunIds()), 0);
    assert.equal((await runtime.runs.get(owner, accepted.remoteRunId)).status, "running");
    // Restart the composition root with its durable HIL and executor ledger.
    await runtime.runs.closeRunEvents(); await runtime.maintenance.close(); await runtime.history.close();
    runtime = await create("rotated");
    await assert.rejects(runtime.host.respondHumanLoop(accepted.remoteRunId, request.id, {value:true,expectedRevision:request.revision}),/run_capability_binding_changed/);
    assert.equal((await runtime.host.currentHumanLoop(accepted.remoteRunId))?.id,request.id);
    assert.equal(resolverCalls,1);
    await runtime.runs.closeRunEvents(); await runtime.maintenance.close(); await runtime.history.close();
    // Real startup ledger can contain both terminal and interrupted retired Runs.
    for (const id of ["retired-live", "retired-finished"]) {
      await state.records.insert("runs", { id, owner_user_id: owner, depth: 0, allow_dangerous_tools: 0, input: "old development request",
        output: "old evidence", status: id === "retired-live" ? "running" : "completed", created_at: 1 });
      await state.records.insert("runtime_executors", { remote_run_id: id, runtime_id: binding.runtimeId, dispatch_key: id, owner_user_id: owner, accepted_at: 1 });
    }
    runtime = await create();
    await runtime.history.worker?.close();
    // Missing dispatch evidence cannot authorize even protocol retirement.
    assert.equal((await runtime.runs.get(owner, "retired-live")).status, "running");
    assert.equal(await runtime.ledger.ownerForRun("retired-live"), undefined);
    assert.equal((await runtime.runs.get(owner, "retired-live")).output, "old evidence");
    assert.equal((await runtime.runs.get(owner, "retired-finished")).status, "completed");
    assert.equal(await runtime.ledger.activeRunCount(), 0); // HIL releases its slot; retired work also holds none.
    assert.equal((await runtime.host.currentHumanLoop(accepted.remoteRunId))?.id, request.id);
    assert.equal((await runtime.runs.get(owner, accepted.remoteRunId)).status, "running");
    assert.equal(await runtime.runs.reconcileInterruptedRuns(await runtime.ledger.ownedRunIds()), 0);
    await runtime.host.respondHumanLoop(accepted.remoteRunId, request.id, { value: true, expectedRevision: request.revision });
    await runtime.runs.whenRunIdle(accepted.remoteRunId);
    assert.equal((await runtime.runs.get(owner, accepted.remoteRunId)).status, "completed");
    const canonical = (await state.records.find("canonical_run_states", { run_id: accepted.remoteRunId }))[0];
    assert.equal(JSON.parse(canonical.state_json).executionProtocol.planningDraft, "v2");
    const events = await runtime.runs.events(owner, accepted.remoteRunId);
    assert.ok(!events.some(event => ["action.interrupted", "run.failed", "run.checkpoint_created"].includes(event.type)));
    assert.equal((await state.records.find("runs")).length, 3);

    // Cancelling while a question is pending leaves its original request in history.
    resolverCalls = 0;
    const { remoteRunId } = await runtime.host.dispatch(question("cancel"));
    await runtime.runs.whenRunIdle(remoteRunId);
    const pending = await runtime.host.currentHumanLoop(remoteRunId);
    assert.ok(pending);
    runtime.drain();
    assert.equal(await runtime.canRetire(), false);
    assert.equal((await runtime.host.cancelRun(remoteRunId)).status, "cancelled");
    assert.equal(await runtime.host.currentHumanLoop(remoteRunId), undefined);
    assert.equal(await runtime.canRetire(), true, "a terminal Run has no answerable question");
    assert.ok((await runtime.runs.humanLoopHistory(owner, remoteRunId)).some(item => item.id === pending.id));
    await runtime.close();
    runtime = undefined;
  } finally {
    await runtime?.runs.closeRunEvents(); await runtime?.maintenance.close(); await runtime?.history.close();
    if (storage === "redis") await (state as RedisRuntimeRecords).close();
    await db.close(); await rm(root, { recursive: true, force: true });
  }
});

test("public factory assembles a third module on the real Kernel, isolates tenant actors and drains", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-platform-factory-")); const db = new AppDatabase(":memory:");
  const binding = { agentId: "third-module", releaseId: "r1", runtimeId: "third-host", storageDomainId: "private-domain", protocolVersion: 2 as const };
  let prepares = 0;
  const module: AgentModule = { manifest: { schema: "agentloop.agentManifest/v1", agentId: binding.agentId, displayName: "Synthetic third", description: "Synthetic test", capabilities: [] },
    prepare: () => { prepares++; return { runOptions: { systemPrompt: "Reply to synthetic fixtures truthfully." } }; } };
  const runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: "fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
    skillOptions: { skillDirectories: [], packageStoreRoot: join(root, "skills") }, runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true, promptLayout: "history-prefix-v1" }, maxConcurrentRuns: 2, attachmentToken: "fixture-unused", module, deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] },
    release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: "r1", module: { specifier: "fixture", sha256: "1".repeat(64) }, kernel: "fixture", skills: "none", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] }, authorize: async () => {}, resourceImporter: () => ({ importForRun: async () => [] }),
  });
  try {
    assert.equal(prepares, 1);
    const envelope = (tenantId: string, id: string) => ({ schema: "agentloop.runtimeDispatch/v2" as const, binding, subject: { tenantId, userId: "same-user" }, assignmentId: id, dispatchKey: id, conversationId: id, input: "Hello", allowDangerousTools: false, requestedModelKey: "fixture", resourceRefs: [] });
    const [a, b] = await Promise.all([runtime.host.dispatch(envelope("tenant-a", "a")), runtime.host.dispatch(envelope("tenant-b", "b"))]);
    assert.notEqual(a.remoteRunId, b.remoteRunId);
    const state = runtimePersistence(db);
    let rows = await state.records.find("runs");
    for (let i = 0; i < 100 && rows.some(r => r.status === "running"); i++) { await new Promise(resolve => setTimeout(resolve, 20)); rows = await state.records.find("runs"); }
    assert.equal(rows.length, 2); assert.notEqual(rows[0].owner_user_id, rows[1].owner_user_id);
    assert.ok(rows.every(r => r.status === "completed"), JSON.stringify(rows.map(r => ({ status: r.status, error: r.error_code }))));
    assert.equal((await runtime.host.getRun(a.remoteRunId)).output, "Synthetic greeting.");
    assert.equal(await runtime.canRetire(), true);
    await state.records.insert("run_checkpoints", { id: "pending-checkpoint", run_id: a.remoteRunId, reason: "execution_authority_lost", snapshot_json: "{}", created_at: Date.now() });
    assert.equal(await runtime.canRetire(), false);
    await assert.rejects(runtime.close(), /runtime_not_drained/);
    await state.records.update("run_checkpoints", { id: "pending-checkpoint" }, () => ({ consumed_at: Date.now() }));
    assert.equal(await runtime.canRetire(), true);
    runtime.drain(); await assert.rejects(runtime.host.dispatch(envelope("tenant-a", "c")), /runtime_draining/);
  } finally { await runtime.close(); await db.close(); await rm(root, { recursive: true, force: true }); }
});


test("Agent inventory contains only the selected module Skill across three package locations", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-catalog-runtime-"));
  const db = new AppDatabase(":memory:");
  const packageRoot = join(root, "packages");
  const writeSkill = async (parent: string, name: string) => {
    await mkdir(join(root, parent, name), { recursive: true });
    await writeFile(join(root, parent, name, "SKILL.md"), `---\nname: ${name}\ndescription: Synthetic ${name} capability\n---\nPrivate instructions never included in the public inventory.\n`);
    return join(root, parent, name);
  };
  const core = await writeSkill("kernel", "core-skill"), business = await writeSkill("business", "business-skill"), explicit = await writeSkill("explicit", "explicit-skill");
  const binding = { agentId: "third-module", releaseId: "r1", runtimeId: "catalog-host", storageDomainId: "private", protocolVersion: 2 as const };
  const module: AgentModule = {
    manifest: { schema: "agentloop.agentManifest/v1", agentId: "third-module", displayName: "Synthetic", description: "Synthetic", capabilities: [] },
    prepare: () => ({ skillSelection:[{name:"business-skill",origin:"agent"}], skillOptions: { skillDirectories: [join(root, "business")], skillPackageRoots: [explicit] } }),
  };
  let runtime: Awaited<ReturnType<typeof createAgentRuntime>> | undefined;
  try {
    runtime = await createAgentRuntime({ runtimeId: binding.runtimeId, state: runtimePersistence(db), catalogue: db, namespace: "fixture", workspaceRoot: join(root, "workspace"), archiveRoot: join(root, "archive"),
      // The Host directory and extra module package are physical candidates only.
      skillOptions: { skillDirectories: [join(root, "kernel")], packageStoreRoot: packageRoot },
      runOptions: { modelFactory: () => model, modelKeys: ["fixture"], requireExplicitModel: true, promptLayout: "stable-prefix-v1" },
      maxConcurrentRuns: 1, attachmentToken: "fixture-unused", module,
      deployment: { ...binding, endpoint: "http://fixture", serviceTokenEnv: "FIXTURE_TOKEN", modelKeys: ["fixture"], capabilities: [] },
      release: { schema: "agentloop.agentRelease/v1", agentId: binding.agentId, releaseId: "r1", module: { specifier: "synthetic", sha256: "1".repeat(64) }, kernel: "fixture", skills: "fixture", python: "none", executionConfig: "fixture", modelKeys: ["fixture"] },
      authorize: async () => {}, resourceImporter: () => ({ importForRun: async () => [] }),
    });
    assert.deepEqual(runtime.skillCatalog.map(skill => skill.name), ["business-skill"]);
    assert.deepEqual(runtime.skillCatalog.map(skill => skill.name), runtime.skills.discovered().map(skill => skill.name).sort());
    assert.ok(!JSON.stringify(runtime.skillCatalog).includes(root));
    assert.ok(!JSON.stringify(runtime.skillCatalog).includes("Private instructions"));
    assert.deepEqual(runtime.skillSync.diagnostics, []);
  } finally {
    await runtime?.close(); await db.close();
    for (const name of await readdir(join(packageRoot, "discovered")).catch(() => [])) await removeSkillPackage(join(packageRoot, "discovered", name));
    await rm(root, { recursive: true, force: true });
  }
});

test("same node interleaves two real RunServices, drains and revokes independently",async t=>{
  const {HostDispatchStore}=await import("../src/runtime-host/persistence/host-dispatch-store.ts");
  const {NodeAdmission}=await import("../src/runtime-host/service/runtime-host-service.ts");
  const root=await mkdtemp(join(tmpdir(),"shared-instance-")),db=new AppDatabase(":memory:");
  const state=runtimePersistence(db),node=new NodeAdmission(2,new HostDispatchStore(state,"R1"));
  let revoked=false;
  const create=(agentId:string,shared?:Awaited<ReturnType<typeof createAgentRuntime>>)=>{
    const binding={agentId,runtimeId:"R1",releaseId:"v1",storageDomainId:"domain",protocolVersion:2 as const};
    const dispatch={schema:"agentloop.runtimeDispatch/v2" as const,binding,assignmentId:agentId,dispatchKey:agentId,conversationId:agentId,
      subject:{tenantId:"test",userId:"user"},input:"hello",allowDangerousTools:false,requestedModelKey:"fixture",resourceRefs:[]};
    return createAgentRuntime({state,node,shared,runtimeId:"R1",catalogue:db,namespace:"fixture",workspaceRoot:root,archiveRoot:join(root,"archive"),
      skillOptions:{skillDirectories:[],packageStoreRoot:join(root,"skills")},maxConcurrentRuns:1,attachmentToken:"unused",
      runOptions:{modelFactory:()=>model,modelKeys:["fixture"]},resourceImporter:()=>({importForRun:async()=>[]}),
      module:{manifest:{schema:"agentloop.agentManifest/v1",agentId,displayName:agentId,description:"fixture",capabilities:[]},prepare:()=>({})},
      deployment:{...binding,endpoint:"http://fixture",serviceTokenEnv:"FIXTURE",modelKeys:["fixture"],capabilities:[]},
      release:{schema:"agentloop.agentRelease/v1",agentId,releaseId:"v1",module:{specifier:"fixture",sha256:"1".repeat(64)},kernel:"fixture",skills:"none",python:"none",executionConfig:"fixture",modelKeys:["fixture"]},
      authorize:async()=>{if(revoked && agentId==="report") throw Error("revoked")}
    }).then(runtime=>({...runtime,dispatch}));
  };
  const a=await create("general"),b=await create("report",a);
  t.after(async()=>{await Promise.all([a.close(),b.close()]);await a.maintenance.close();await a.history.close();await db.close();await rm(root,{recursive:true,force:true})});
  const [x,y]=await Promise.all([a.host.dispatch(a.dispatch),b.host.dispatch(b.dispatch)]);
  await Promise.all([a.runs.whenRunIdle(x.remoteRunId),b.runs.whenRunIdle(y.remoteRunId)]);
  assert.deepEqual(await a.ledger.ownedRunIds(),[x.remoteRunId]);
  assert.deepEqual(await b.ledger.ownedRunIds(),[y.remoteRunId]);
  await assert.rejects(a.host.getRun(y.remoteRunId),/binding/);
  await assert.rejects(b.host.cancelRun(x.remoteRunId),/binding/);
  b.drain();
  assert.deepEqual(await b.host.dispatch(b.dispatch),y);
  await assert.rejects(b.host.dispatch({...b.dispatch,assignmentId:"new",dispatchKey:"new"}),/draining/);
  revoked=true;
  await assert.rejects(b.host.getRun(y.remoteRunId),/revoked/);
  assert.equal((await a.host.getRun(x.remoteRunId)).status,"completed");
});

test("packaged Report across R1/R2 and General on R1 keep HIL, lost acknowledgement and revocation isolated",
  {skip:!process.env.REPORT_MODULE_PYTHON},async t=>{
  const {packageReportAgent}=await import("../scripts/package-report-agent.ts");
  const {verifyExternalModule}=await import("../src/platform/module-package.ts");
  const {generalAgentModule}=await import("@zhujun/agentloop-agent");
  const {controlBinding}=await import("../src/shared/runtime-binding.ts");
  const {HostDispatchStore}=await import("../src/runtime-host/persistence/host-dispatch-store.ts");
  const {NodeAdmission}=await import("../src/runtime-host/service/runtime-host-service.ts");
  const {pathToFileURL}=await import("node:url");
  const {execFileSync}=await import("node:child_process");
  const root=await mkdtemp(join(tmpdir(),"multi-report-"));
  const pkg=await packageReportAgent(join(root,"report"));
  const report:AgentModule=(await import(pathToFileURL(await verifyExternalModule(pkg.inventoryPath,pkg.inventorySha256)).href)).default;
  const db=new AppDatabase(":memory:"),state=runtimePersistence(db);
  const nodes=["R1","R2"].map(id=>new NodeAdmission(2,new HostDispatchStore(state,id)));
  let prompted=false,denied=false;
  const adapter:ModelAdapter={limits:model.limits,complete:async request=>{
    const first=request.tools.find(tool=>["submit_first_decision","resolve_conversation_turn"].includes(tool.name));
    if(first && !prompted) {
      prompted=true;
      return {content:"",finishReason:"tool_calls",toolCalls:[{id:"ask",name:first.name==="submit_first_decision"?first.name:"clarify_goal",
        arguments:{subject:"确认开始",question:"开始问候吗？",rationale:"用户要求先确认",responseFormat:{acceptLabel:"开始",rejectLabel:"取消"}}}]};
    }
    return model.complete(request);
  }};
  type Runtime=Awaited<ReturnType<typeof createAgentRuntime>>;
  const create=async (module:AgentModule,index:number,shared?:Runtime)=>{
    const runtimeId=index?"R2":"R1",agentId=module.manifest.agentId;
    const releaseId=module===report?pkg.inventorySha256:"builtin-v1";
    const binding={agentId,releaseId,storageDomainId:"domain",runtimeId,protocolVersion:2 as const};
    const id=runtimeId+agentId;
    const envelope={schema:"agentloop.runtimeDispatch/v2" as const,binding,assignmentId:id,dispatchKey:id,conversationId:id,
      subject:{tenantId:"tenant",userId:module===report?"account1":"account2"},input:"你好",allowDangerousTools:false,requestedModelKey:"fixture",resourceRefs:[]};
    const runtime=await createAgentRuntime({state,node:nodes[index],shared,runtimeId,catalogue:db,namespace:"test",workspaceRoot:join(root,"workspace"),archiveRoot:join(root,"archive"),
      skillOptions:{skillDirectories:[],packageStoreRoot:join(root,"skills")},maxConcurrentRuns:1,attachmentToken:"unused",
      runOptions:{modelFactory:()=>module===report?adapter:model,modelKeys:["fixture"]},resourceImporter:()=>({importForRun:async()=>[]}),
      module,moduleRoot:join(root,"report"),moduleConfig:module===report?{python:process.env.REPORT_MODULE_PYTHON}:{},
      deployment:{...binding,endpoint:"http://"+runtimeId,serviceTokenEnv:"FIXTURE",modelKeys:["fixture"],capabilities:module.manifest.capabilities},
      release:{schema:"agentloop.agentRelease/v1",agentId,releaseId,module:{specifier:agentId,sha256:releaseId},kernel:"test",skills:"test",python:"test",executionConfig:"test",modelKeys:["fixture"]},
      moduleAccess:async()=>({skillNames:["*"]}),authorize:async()=>{if(index && denied)throw Error("revoked")}});
    return {...runtime,envelope};
  };
  const general=await create(generalAgentModule,0);
  let one=await create(report,0,general);
  const two=await create(report,1,general);
  t.after(async()=>{
    for(const r of [general,one,two])await r.runs.closeRunEvents();
    await general.maintenance.close();await general.history.close();await db.close();
    execFileSync("chmod",["-R","u+w",root]);await rm(root,{recursive:true,force:true});
  });
  const [a,b]=await Promise.all([general.host.dispatch(general.envelope),one.host.dispatch(one.envelope)]);
  await Promise.all([general.runs.whenRunIdle(a.remoteRunId),one.runs.whenRunIdle(b.remoteRunId)]);
  const question=await one.host.currentHumanLoop(b.remoteRunId);assert.ok(question);
  assert.equal(await one.ledger.activeRunCount(),0);
  assert.equal(await one.canRetire(),false);
  await one.runs.closeRunEvents();
  one=await create(report,0,general);
  one.drain();
  assert.deepEqual(await one.host.dispatch(one.envelope),b);
  assert.deepEqual(await two.ledger.ownedRunIds(),[]);
  await assert.rejects(one.host.assertControlBinding(b.remoteRunId,controlBinding(general.envelope)),/mismatch/);
  assert.deepEqual(await one.host.currentHumanLoop(b.remoteRunId),question);
  await one.host.respondHumanLoop(b.remoteRunId,question.id,{value:true,expectedRevision:question.revision});
  await one.runs.whenRunIdle(b.remoteRunId);
  assert.equal((await one.host.getRun(b.remoteRunId)).status,"completed");
  await one.close();
  const c=await two.host.dispatch(two.envelope);await two.runs.whenRunIdle(c.remoteRunId);
  assert.equal((await two.host.getRun(c.remoteRunId)).status,"completed");
  denied=true;
  await assert.rejects(two.host.getRun(c.remoteRunId),/revoked/);
  assert.equal((await general.host.getRun(a.remoteRunId)).status,"completed");
  assert.equal((await state.records.find("runs")).length,3);
});
