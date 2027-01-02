import {builtinRelease} from "../src/platform/builtin-general.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, lstat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import JSZip from "jszip";
import { AppDatabase, runtimePersistence, removeSkillPackage, inspectSkillPackage } from "@zhujun/agentloop";
import { AgentRegistry } from "../src/platform/registry.ts";
import { ControlPlaneStore } from "../src/router/persistence/control-plane-store.ts";
import { SkillAssetService } from "../src/platform/skills/skill-assets.ts";
import { createAgentRuntime } from "../src/platform/runtime-factory.ts";
import { platformAdminRequest } from "../src/router/admin/service/platform-admin-service.ts";
import { model } from "./fixtures/platform-synthetic-model.ts";
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "platform-skill-assets-")), db = new AppDatabase(":memory:"), registry = new AgentRegistry(db, false), store = new ControlPlaneStore(db, registry); await store.ready();
  const assets = new SkillAssetService(db, registry, join(root, "assets")), cleanups: (()=>Promise<void>)[] = [];
  t.after(async () => { for(const cleanup of cleanups.reverse()) await cleanup(); await db.close(); await removeSkillPackage(root); });
  async function upload(name = "example", instructions = "Use this method for a synthetic task.") { const zip = new JSZip(); zip.file("SKILL.md", `---\nname: ${name}\ndescription: Synthetic ${name}\n---\n${instructions}\n`); const result = await assets.upload({ archiveName: "skill.zip", archiveBase64: (await zip.generateAsync({type:"nodebuffer"})).toString("base64") }, "admin"); assert.deepEqual(result.diagnostics, []); return result.drafts[0]; }
  return { root, db, registry, store, assets, upload, cleanups };
}
test("Adopting general-agent preserves existing pool scope while current user and Agent revocation still apply", async t => {
  const f=await fixture(t), registry=new AgentRegistry(f.db,true), {LEGACY_GENERAL_SCOPE}=await import("../src/platform/contracts.ts");
  await registry.registerBuiltinGeneral(["old-host"]);
  const release={schema:"agentloop.agentRelease/v2" as const,agentId:"general-agent",releaseId:"managed",module:(await builtinRelease()).module,kernel:"fixture",skills:"fixture",python:"host",executionConfig:"fixture",modelKeys:[],skillBindings:[]};
  await registry.registerRelease(release);await registry.activate("general-agent","managed","admin");
  await registry.authorize("tenant","user",LEGACY_GENERAL_SCOPE);
  await registry.setUserAgents({tenantId:"tenant",userId:"user",agentIds:[]},"admin");await assert.rejects(registry.authorize("tenant","user",LEGACY_GENERAL_SCOPE),/agent_not_authorized/);
  await registry.authorize("tenant","other-user",LEGACY_GENERAL_SCOPE);await registry.disable("general-agent","admin");await assert.rejects(registry.authorize("tenant","other-user",LEGACY_GENERAL_SCOPE),/agent_not_authorized/);
});
test("Immutable package inspection does not modify cache files and preserves the canonical package identity", async t => {
  const f=await fixture(t), source=join(f.root,"readonly-source");await mkdir(source);await writeFile(join(source,"SKILL.md"),"---\nname: readonly-example\ndescription: Read-only inspection\n---\nExample");await writeFile(join(source,".DS_Store"),"transient");
  const readonly=await inspectSkillPackage(source,{normalize:false});assert.equal(await readFile(join(source,".DS_Store"),"utf8"),"transient");
  const normalized=await inspectSkillPackage(source);assert.equal(readonly.packageHash,normalized.packageHash);await assert.rejects(readFile(join(source,".DS_Store")),{code:"ENOENT"});
});
test("Skill upload, declaration editing and publication freeze one exact version without overwriting", async t => {
  const f = await fixture(t), draft = await f.upload(); assert.ok(draft); const declaration = { ...draft.declaration, activation: { semanticTags: ["example"], intentExamples: ["Synthetic example"] } };
  const edited = await f.assets.updateDraft(draft.draftId, { expectedRevision: 0, declaration }, "admin");
  await assert.rejects(f.assets.updateDraft(draft.draftId, { expectedRevision: 0, declaration }, "admin"), /skill_revision_conflict/);
  const version = await f.assets.publish(draft.draftId, { expectedRevision: edited.revision, version: "1.0.0" }, "admin");
  assert.deepEqual((await inspectSkillPackage(f.assets.blob(version.packageHash))).declaration, declaration);
  assert.equal((await f.assets.publish(draft.draftId, { expectedRevision: edited.revision, version: "1.0.0" }, "admin")).versionId, version.versionId);
  const second = await f.upload("example", "Changed instructions.");
  assert.equal((await f.assets.currentSkill(version.skillId)).versionId,version.versionId);
  const next = await f.assets.publish(second.draftId, { expectedRevision: 0, version: "1.0.1" }, "admin"); assert.notEqual(next.packageHash, version.packageHash);
  assert.equal((await f.assets.version(version.versionId)).packageHash, version.packageHash);
  assert.ok((await readFile(join(f.assets.blob(version.packageHash),"SKILL.md"),"utf8")).includes("Use this method"));
});
test("Skill binding reports exact dependency, duplicate and same-name conflicts without selecting a version", async t => {
  const f = await fixture(t), draft = await f.upload("parent");
  const declaration = { ...draft.declaration, workflow: { ...draft.declaration.workflow, requiredSkills:["child"] } };
  const updated = await f.assets.updateDraft(draft.draftId, { expectedRevision:0,declaration },"admin"); const parent = await f.assets.publish(draft.draftId,{expectedRevision:updated.revision,version:"1.0.0"},"admin");
  let result = await f.assets.check({agentId:"example",baseReleaseId:"r1",revision:0,bindings:[{versionId:parent.versionId}]}); assert.ok(result.diagnostics.some(d=>d.code==="skill_dependency_missing"));
  const childDraft=await f.upload("child"), child=await f.assets.publish(childDraft.draftId,{expectedRevision:0,version:"1.0.0"},"admin");
  result=await f.assets.check({agentId:"example",baseReleaseId:"r1",revision:0,bindings:[{versionId:parent.versionId},{versionId:child.versionId}]}); assert.equal(result.valid,true);
  result=await f.assets.check({agentId:"example",baseReleaseId:"r1",revision:0,bindings:[{versionId:child.versionId},{versionId:child.versionId}]}); assert.ok(result.diagnostics.some(d=>d.code==="skill_name_conflict"));
  await f.assets.route("POST",`/v1/platform/admin/skill-versions/${child.versionId}/policy`,{expectedRevision:0,status:"revoked"},"admin");
  await assert.rejects(f.assets.prepared([{versionId:child.versionId}]),/skill_version_revoked/);
});
test("Skill admin authority precedes all asset mutations and concurrent binding writes do not lose changes", async t => {
  const f=await fixture(t), admin={tenantId:"test",userId:"admin",email:"admin@example.test",displayName:"Admin"};
  const call=(principal: typeof admin,method:string,path:string,body?:unknown)=>platformAdminRequest(f.registry,principal,[admin],method,path,body,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,f.assets);
  await assert.rejects(call({...admin,userId:"user"},"POST","/v1/platform/admin/skill-drafts",{}),/platform_admin_required/);
  await f.registry.registerAgent({schema:"agentloop.agentManifest/v1",agentId:"example",displayName:"Example",description:"Synthetic",capabilities:[]});
  const draft=await f.upload(), version=await f.assets.publish(draft.draftId,{expectedRevision:0,version:"1.0.0"},"admin");
  const writes=await Promise.allSettled([f.assets.saveBinding("example",{baseReleaseId:"",expectedRevision:0,bindings:[{versionId:version.versionId}]},"one"),f.assets.saveBinding("example",{baseReleaseId:"",expectedRevision:0,bindings:[]},"two")]);
  assert.equal(writes.filter(r=>r.status==="fulfilled").length,1);
  const snapshot=await call(admin,"GET","/v1/platform/admin/skills") as any; assert.equal(snapshot.versions.length,1); assert.ok(snapshot.editorSchema.groups.length);
});
test("A managed Runtime consumes only its exact Release packages and rechecks current revocation", async t => {
  const f=await fixture(t), draft=await f.upload(), version=await f.assets.publish(draft.draftId,{expectedRevision:0,version:"1.0.0"},"admin");
  const manifest={schema:"agentloop.agentManifest/v1" as const,agentId:"example",displayName:"Example",description:"Synthetic",capabilities:[]}; await f.registry.registerAgent(manifest);
  const release={schema:"agentloop.agentRelease/v2" as const,agentId:"example",releaseId:"r1",module:{specifier:"synthetic",sha256:"1".repeat(64)},kernel:"fixture",skills:"fixture",python:"none",executionConfig:"fixture",modelKeys:["fixture"],skillBindings:[{versionId:version.versionId}]};
  const deployment={agentId:"example",releaseId:"r1",runtimeId:"host",storageDomainId:"private",protocolVersion:2 as const,endpoint:"http://fixture",serviceTokenEnv:"HOST_TOKEN",modelKeys:["fixture"],capabilities:[]};
  await f.registry.registerRelease(release);await f.registry.registerDeployment(deployment);await f.registry.activate("example","r1","admin");await f.registry.setUserAgents({tenantId:"test",userId:"user",agentIds:["example"]},"admin");
  const hostDb=new AppDatabase(":memory:");
  const runtime=await createAgentRuntime({runtimeId:"host",state:runtimePersistence(hostDb),catalogue:hostDb,namespace:"fixture",workspaceRoot:join(f.root,"workspace"),archiveRoot:join(f.root,"archive"),skillOptions:{packageStoreRoot:join(f.root,"runtime-packages")},preparedSkills:await f.assets.prepared(release.skillBindings),module:{manifest,prepare:()=>({})},deployment,release,runOptions:{modelFactory:()=>model,modelKeys:["fixture"],requireExplicitModel:true},maxConcurrentRuns:1,attachmentToken:"fixture",authorize:async()=>{},moduleAccess:subject=>f.registry.moduleAccess(subject.tenantId,subject.userId,deployment),resourceImporter:()=>({importForRun:async()=>[]})});f.cleanups.push(async()=>{await runtime.close();await hostDb.close();});
  assert.deepEqual(runtime.skillCatalog.map(s=>[s.name,s.versionId,s.packageHash]),[["example",version.versionId,version.packageHash]]);
  await f.registry.registerRuntimeSkills({agentId:deployment.agentId,releaseId:deployment.releaseId,runtimeId:deployment.runtimeId,storageDomainId:deployment.storageDomainId,protocolVersion:2},runtime.skillCatalog);
  await assert.rejects(f.registry.registerRuntimeSkills({agentId:deployment.agentId,releaseId:deployment.releaseId,runtimeId:deployment.runtimeId,storageDomainId:deployment.storageDomainId,protocolVersion:2},runtime.skillCatalog.map(s=>({...s,packageHash:"0".repeat(64)}))),/runtime_package_hash_mismatch/);
  assert.deepEqual((await f.registry.moduleAccess("test","user",deployment)).skillNames,["example"]);
  assert.ok(runtime.runs.configuredToolCatalog().some(tool=>tool.capabilityIds?.includes("runtime_result_json_materialization")));
  await f.registry.saveAgentSettings({agentId:"example",expectedRevision:0,suspendedSkillIds:[version.skillId]},"admin");assert.deepEqual((await f.registry.moduleAccess("test","user",deployment)).skillNames,[]);
  await assert.rejects(f.registry.saveAgentSettings({agentId:"example",expectedRevision:1,skillNames:["*"]},"admin"),/skill_names_protocol_retired/);
  await f.registry.saveAgentSettings({agentId:"example",expectedRevision:1,suspendedSkillIds:[]},"admin");assert.deepEqual((await f.registry.moduleAccess("test","user",deployment)).skillNames,["example"]);

  await f.assets.route("POST",`/v1/platform/admin/skill-versions/${version.versionId}/policy`,{expectedRevision:0,status:"revoked"},"admin");assert.deepEqual((await f.registry.moduleAccess("test","user",deployment)).skillNames,[]);
  await f.registry.put("skill-version-policy",version.versionId,{versionId:version.versionId,status:"unknown",revision:2,reason:"synthetic corruption"});await assert.rejects(f.registry.moduleAccess("test","user",deployment),/skill_version_policy_unavailable/);
});
test("portable Skill ZIP runs through the Multi Runtime managed binding and Host", async t => {
  const { contrastFixture } = await import("../../../examples/skills/contrast-fixture.ts");
  const { loadCurrentAgents } = await import("../src/platform/current-agents.ts");
  const { pkg, model, input, verify } = await contrastFixture();
  const f = await fixture(t);
  const registry = new AgentRegistry(f.db,true);
  const assets = new SkillAssetService(f.db,registry,join(f.root,"assets"));
  const node = { id:"general-01", endpoint:"http://127.0.0.1:8791", profile:"general" as const, capabilities:[], maxConcurrentRuns:1 };
  const start = async () => (await loadCurrentAgents(assets,[node])).generalPool[0];
  const first = await start();
  const upload = await assets.upload({ archiveName:pkg.name+".zip", archiveBase64:pkg.bytes.toString("base64") }, "admin");
  assert.deepEqual(upload.diagnostics, []);
  const version = await assets.publish(upload.drafts[0].draftId,{expectedRevision:0},"admin");
  const agentId = "general-agent";
  await assets.saveBinding(agentId,{baseReleaseId:first.release.releaseId,expectedRevision:0,bindings:[{versionId:version.versionId}]},"admin");
  const { deployment, release, preparedSkills } = await start();
  const { releaseId, runtimeId, storageDomainId, protocolVersion } = deployment;
  const binding = { agentId, releaseId, runtimeId, storageDomainId, protocolVersion };
  const subject = { tenantId:"test", userId:"user" };
  await registry.setUserAgents({...subject,agentIds:[agentId]},"admin");
  const db = new AppDatabase(":memory:");
  f.cleanups.push(async () => { await db.close(); });
  const runtime = await createAgentRuntime({
    runtimeId, deployment, release, preparedSkills, state:runtimePersistence(db), catalogue:db, namespace:"contrast",
    workspaceRoot:join(f.root,"workspace"), archiveRoot:join(f.root,"archive"),
    skillOptions:{packageStoreRoot:join(f.root,"runtime-packages")},
    runOptions:{modelFactory:()=>model,modelKeys:["fixture"],stepCandidateControl:true,assessmentMode:"auto_approve"},
    maxConcurrentRuns:1, attachmentToken:"fixture", modelKeys:()=>["fixture"],
    authorize:async () => { await registry.authorize(subject.tenantId,subject.userId,binding); },
    moduleAccess:actor=>registry.moduleAccess(actor.tenantId,actor.userId,binding),
    resourceImporter:()=>({importForRun:async()=>[]}),
  });
  f.cleanups.push(async () => { await runtime.close(); });
  await registry.registerRuntimeSkills(binding,runtime.skillCatalog);
  assert.deepEqual(runtime.skillCatalog.map(s=>s.packageHash),[version.packageHash]);
  const envelope = { schema:"agentloop.runtimeDispatch/v2" as const, binding, subject, assignmentId:"contrast",
    dispatchKey:"contrast", conversationId:"contrast", input, requestedModelKey:"fixture", allowDangerousTools:true, resourceRefs:[] };
  // A package binding cannot grant command execution. The model proposes the same action.
  const restricted = { ...envelope, assignmentId:"restricted", dispatchKey:"restricted",
    conversationId:"restricted", allowDangerousTools:false };
  const denied = await runtime.host.dispatch(restricted);
  await runtime.runs.whenRunIdle(denied.remoteRunId);
  const deniedEvents = await runtime.runs.events(await runtime.ledger.actorFor(restricted),denied.remoteRunId);
  assert.ok(deniedEvents.some(e=>e.type==="conversation.turn.resolution_rejected"));
  assert.ok(!deniedEvents.some(e=>e.type==="tool.dispatched"));
  const { remoteRunId } = await runtime.host.dispatch(envelope);
  await runtime.runs.whenRunIdle(remoteRunId);
  verify((await runtime.host.getRun(remoteRunId)).status, await runtime.runs.events(await runtime.ledger.actorFor(envelope),remoteRunId));
});

test("Skill selection changes only at normal startup, keeps node identity and refreshes content", async t => {
  const f=await fixture(t);
  const {loadCurrentAgents}=await import("../src/platform/current-agents.ts");
  const registry=new AgentRegistry(f.db,true), assets=new SkillAssetService(f.db,registry,join(f.root,"assets"));
  const node={id:"general-01",endpoint:"http://127.0.0.1:8791",profile:"general" as const,capabilities:[],maxConcurrentRuns:2};
  const start=async()=> (await loadCurrentAgents(assets,[node])).generalPool[0];
  const first=await start(), again=await start();
  assert.deepEqual(again.deployment,first.deployment);
  const agentId="general-agent";
  const draft=await f.upload();
  const v=await assets.publish(draft.draftId,{expectedRevision:0},"admin");
  await assets.saveBinding(agentId,{baseReleaseId:first.release.releaseId,expectedRevision:0,bindings:[{versionId:v.versionId}]},"admin");
  assert.deepEqual(await registry.list("deployment"),[first.deployment]);
  const changed=await start();
  assert.equal(changed.deployment.runtimeId,node.id);
  assert.equal(changed.deployment.endpoint,node.endpoint);
  assert.deepEqual(changed.release.skillBindings,[{versionId:v.versionId}]);
  const updated=await f.upload("example","new content");
  const fresh=await assets.publish(updated.draftId,{expectedRevision:0},"admin");
  const last=await start();
  assert.deepEqual(last.release.skillBindings,[{versionId:fresh.versionId}]);
  assert.deepEqual(await registry.list("deployment"),[last.deployment]);
  assert.equal((await registry.release(agentId,changed.release.releaseId)).skillBindings![0].versionId,v.versionId);
  await assert.rejects(registry.authorize("tenant","user",changed.deployment),/agent_not_authorized/);
  assert.equal((await registry.currentScope("tenant","user",changed.deployment)).releaseId,last.release.releaseId);
  await registry.setDeploymentState(last.deployment,"draining","admin");
  await assets.route("POST","/v1/platform/admin/skill-versions/"+fresh.versionId+"/policy",{expectedRevision:0,status:"revoked"},"admin");
  const revoked=await start();
  assert.deepEqual(revoked.preparedSkills,[]);
  assert.equal(await registry.deploymentEnabled(revoked.deployment),false);
  assert.deepEqual((await assets.snapshot()).versions.filter(s=>s.skillId===v.skillId).map(s=>s.versionId),[fresh.versionId]);
  await registry.disable(agentId,"admin"); await start();
  await assert.rejects(registry.currentScope("tenant","user",changed.deployment),/agent_not_authorized/);
});
