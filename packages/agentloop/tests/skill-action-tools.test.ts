import { readLoopStepFrame } from "./fixtures/prompt-context.ts";
import { artifactProgressPolicyForTest } from "./runtime-test-helpers.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { createSkillLoader } from "../src/tools/skill-loader.ts";
import { formatLoadedSkill } from "../src/skills/skill-context.ts";
import { createSkillActionTools } from "../src/tools/skill-action-tools.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { ComputerExecutor, type ComputerExecutorOptions } from "../src/computer/computer-executor.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { resolveSkillWorkflowEvidenceBindings, resolveOperationBindings } from "../src/runtime/decision-binding.ts";
import { createDecisionCommit } from "../src/runtime/decision-ledger.ts";
import { actionFailedBeforeExecution } from "../src/runtime/action-effect.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { inspectSkillPackage } from "../src/skills/skill-package.ts";
import { projectCommandResult } from "../src/runtime/command-result-projection.ts";
import { AppError } from "../src/shared/errors.ts";
import type { PrivateSkill } from "../src/skills/skill-service.ts";
import type { ToolExecutionPlugin } from "../src/tools/tool-execution-plugin.ts";

const scope = { actorUserId: "owner", runId: "run", planId: "plan", stepId: "step" };
function manifest(producesEvidenceKinds = ["source_summary"], readSafe = false) {
  return { schema: "agentloop.skillExecutors/v2", executors: [{
    id: "package-task", description: "A bounded package operation", command: "fixture-node", script: "scripts/task.mjs",
    actions: [{ id: "execute", description: "Preserve declared inputs and publish package facts", effect: readSafe ? "read" : "write", replayPolicy: readSafe ? "safe" : "never",
      inputs: [
        { name: "request", description: "A nested request", required: true, serialization: "json", schema: {
          type: "object", additionalProperties: false, required: ["tags", "limit", "enabled"], properties: {
            tags: { type: "array", maxItems: 5, items: { type: "string", maxLength: 100 } },
            limit: { type: "integer", minimum: 0, maximum: 9007199254740991 }, enabled: { type: "boolean" },
          },
        } },
        { name: "text", description: "Exact literal text", required: true, serialization: "text", schema: { type: "string", maxLength: 4096 } },
        { name: "source", description: "Immutable task data", required: true, serialization: "text", schema: { type: "string" }, evidenceInput: "immutable_workspace_artifact" },
        { name: "optional", description: "Optional trailing text", required: false, serialization: "text", schema: { type: "string" } },
      ], args: ["execute", "{{request}}", "{{text}}", "{{source}}", "{{optional}}"], result: "Exact producer arguments with source evidence", producesEvidenceKinds }],
  }] };
}
async function setup(t: test.TestContext, options: ComputerExecutorOptions = {}, plugins: ToolExecutionPlugin[] = [], fixture: { optionalSource?: boolean; script?: string; timeoutMs?: number; delivery?: boolean; bundle?: boolean; deliveryTargets?: import("../src/planning/contracts.ts").ArtifactTarget[]; deliverySlots?: NonNullable<import("../src/skills/skill-execution-manifest.ts").SkillExecutionAction["deliveryOutputs"]>; partialEvidence?: boolean; computation?: boolean; readSafe?: boolean } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "skill-actions-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"); await fs.mkdir(workspace);
  await fs.writeFile(join(workspace, "source.txt"), "immutable input bytes");
  const skills: PrivateSkill[] = [];
  for (const name of ["text-indexer", "image-catalog"]) {
    const packageRoot = join(root, name); await fs.mkdir(join(packageRoot, "scripts"), { recursive: true });
    await fs.writeFile(join(packageRoot, "SKILL.md"), `---\nname: ${name}\ndescription: A package for ${name}\n---\nUse the declared execute action.\n`);
    const declared = manifest(fixture.partialEvidence
      ? ["source_summary", "record_counts", "explicit_caveats"] : ["source_summary"], fixture.readSafe);
    if (fixture.optionalSource) {
      const action = declared.executors[0]!.actions[0]!;
      action.inputs[2]!.required = false;
      Reflect.deleteProperty(action, "producesEvidenceKinds");
    }
    if (fixture.delivery) (declared.executors[0]!.actions[0] as any).deliveryOutputs = [{ id: "report", pathInputs: ["text"] }];
    if (fixture.bundle) {
      declared.executors[0]!.actions[0]!.inputs[3]!.required = true;
      (declared.executors[0]!.actions[0] as any).deliveryOutputs = [{ id: "report", pathInputs: ["text", "optional"] }];
    }
    if (fixture.deliverySlots) (declared.executors[0]!.actions[0] as any).deliveryOutputs = fixture.deliverySlots;
    if (fixture.timeoutMs !== undefined) (declared.executors[0]!.actions[0] as any).timeoutMs = fixture.timeoutMs;
    if (fixture.computation) (declared.executors[0]!.actions[0] as any).computationInputs = ["source"];
    await fs.writeFile(join(packageRoot, "agentloop.executors.json"), JSON.stringify(declared));
    await fs.writeFile(join(packageRoot, "scripts/task.mjs"), fixture.script ?? `import fs from 'node:fs';import path from 'node:path';
const argv = process.argv.slice(2); fs.writeFileSync(path.join(process.env.AGENTLOOP_WORKSPACE_ROOT,'generated.txt'),'same artifact');
process.stdout.write(JSON.stringify({domainReceipt:{argv, fixtureKind:'${name}'},evidenceReceipt:{schema:'agentloop.toolEvidenceReceipt/v1',sourceRefs:[{uri:'https://example.test/fixture'}],evidenceKinds:${fixture.partialEvidence ? "{satisfied:['source_summary'],caveated:['explicit_caveats'],failed:['record_counts']}" : "{satisfied:['source_summary'],caveated:[],failed:[]}"}}})); process.stderr.write('producer diagnostic');`);
    const inspected = await inspectSkillPackage(packageRoot);
    skills.push({ id: name, ownerUserId: "owner", name, description: inspected.description, instructions: inspected.instructions,
      version: 1, sourceKind: "package", contentHash: inspected.packageHash, updatedAt: 0,
      package: { root: packageRoot, entrypointPath: "SKILL.md", packageHash: inspected.packageHash, fileCount: inspected.fileCount, totalBytes: inspected.totalBytes } });
  }
  const manifests = new Map(await Promise.all(skills.map(async skill => [skill.id, await readSkillExecutionManifest(skill.package!.root)] as const)));
  const base = new ToolRegistry(createComputerTools(new ComputerExecutor(workspace, { executableAliases: { "fixture-node": process.execPath }, ...options })), { plugins });
  const deliveryTargets = fixture.deliveryTargets ?? (fixture.delivery || fixture.bundle ? [{ id: "report", kind: "document" as const }] : []);
  const actions = createSkillActionTools({ commandTool: base.getTool("computer_run_command"), skills, manifests, scope, deliveryTargets });
  const grant = createCapabilityGrant({ ...scope, depth: 0, workspaceRoot: workspace, allowedSkillIds: skills.map(skill => skill.id),
    ...(deliveryTargets.length ? { artifactTargetIds: deliveryTargets.map(target => target.id) } : {}),
    allowedToolNames: ["load_skill", "computer_run_command", ...actions.map(tool => tool.name)],
    workflowEvidenceBindings: resolveSkillWorkflowEvidenceBindings({ skills, manifests }),
    skillExecutionRoots: skills.map(skill => ({ id: `skill:${skill.id}`, skillId: skill.id, name: skill.name, path: skill.package!.root, cwd: `@skills/${skill.name}` })),
  });
  const registry = base.withTools([...actions, createSkillLoader(skills)]);
  const activations = skills.map(skill => ({ ...scope, skillId: skill.id, contentHash: skill.contentHash, packageHash: skill.package!.packageHash }));
  return { root, workspace, skills, manifests, base, actions, grant, registry, activations, tools: registry.materialize(grant, { skillActivations: activations }) };
}
const parameters = () => ({ request: { tags: ["中文", "", 'quote" and \\ slash', "$(no-shell);`literal`"], limit: Number.MAX_SAFE_INTEGER, enabled: false }, text: "", source: "@workspace/source.txt" });

test("workspace receipt paths and explicit references resolve to identical inputs without rewriting literals", async t => {
  const f = await setup(t);
  const invoke = async (source: string) => {
    const args = { ...parameters(), source, text: "source.txt" };
    const prepared = f.tools.prepare({ id: "source", name: f.actions[0]!.name, arguments: args });
    assert.equal(args.source, source);
    const result = await prepared.execute({ grant: f.grant }) as Record<string, any>;
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout).domainReceipt.argv.slice(-2), ["source.txt", join(f.workspace, "source.txt")]);
    return result.workflowEvidenceReceipt.sourceRefs;
  };
  assert.deepEqual(await invoke("source.txt"), await invoke("@workspace/source.txt"));
});

test("preparation can start without a bundle and consume a receipt path on the next invocation", async t => {
  const f = await setup(t, {}, [], { optionalSource: true, script: `import fs from "node:fs";
    const source = process.argv[5]; process.stdout.write(source ? fs.readFileSync(source, "utf8") : "select");` });
  const { source, ...args } = parameters();
  const prepare = (path?: string) => f.tools.prepare({ id: "prepare", name: f.actions[0]!.name,
    arguments: path === undefined ? args : { ...args, source: path } });
  for (const path of [undefined, "source.txt", source]) {
    const result = await prepare(path).execute({ grant: f.grant }) as Record<string, any>;
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, path ? "immutable input bytes" : "select");
    assert.equal(result.workflowEvidenceReceipt, undefined);
  }
  for (const path of ["@workspace/../secret.txt", "@skills/other/file", "/etc/passwd", "C:/file", "../source.txt", "a\\b", "", "a//b"]) {
    assert.throws(() => prepare(path), /workspace-relative/);
  }
});

test("ordinary evidence-input actions preserve byte lineage without opting into computation", async t => {
  const f = await setup(t);
  const published = f.tools.definitions.find(tool => tool.name === f.actions[0]!.name)!;
  assert.deepEqual(published.inputSchema, f.actions[0]!.inputSchema, "the provider receives the exact schema that ToolRegistry prepares");
  assert.notEqual(f.actions[0]!.name, f.actions[1]!.name);
  assert.equal(f.actions[0]!.name.length, 46);
  assert.equal(f.actions[0]!.replaySafe, false);
  assert.equal(f.actions[0]!.executionMode, "exclusive");
  for (const text of ["", " 中文 \\ \" $(ignored); `literal` ", "x".repeat(4096)]) {
    const args = { ...parameters(), text };
    await fs.rm(join(f.workspace, "generated.txt"), { force: true });
    const prepared = f.tools.prepare({ id: "action", name: f.actions[0]!.name, arguments: args });
    const result = await prepared.execute({ grant: f.grant }) as Record<string, any>;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).domainReceipt.argv, ["execute", JSON.stringify(args.request), text, join(f.workspace, "source.txt")]);
    assert.equal(result.stderr, "producer diagnostic");
    assert.equal(result.skillAction.packageHash, f.skills[0]!.package!.packageHash);
    assert.equal(result.workflowEvidenceReceipt.skill.actionId, "execute");
    assert.deepEqual(result.workflowEvidenceReceipt.sourceRefs, [{ path: "source.txt", sha256: result.workflowEvidenceReceipt.sourceRefs[0].sha256, bytes: Buffer.byteLength("immutable input bytes") }]);
    assert.equal(result.computationReceipt, undefined);
    assert.equal(result.computationEvidenceError, undefined);
    assert.equal(result.computationEvidenceFailure, undefined);
    assert.ok(JSON.stringify(result.workflowEvidenceReceipt).includes("source_summary"));
    await fs.rm(join(f.workspace, "generated.txt"), { force: true });
    const { skillActionBinding, ...commandInput } = prepared.input as Record<string, unknown>;
    const direct = f.tools.prepare({ id: "direct", name: "computer_run_command", arguments: commandInput });
    const same = await direct.execute({ grant: f.grant }) as Record<string, any>;
    for (const field of ["stdout", "stderr", "exitCode", "timedOut", "fileChanges", "computationReceipt", "workflowEvidenceReceipt"]) {
      if (field.endsWith("Receipt")) {
        // Runtime receipt IDs/timestamps are per invocation; source hashes and facts must agree.
        assert.equal(Boolean(result[field]), Boolean(same[field]));
        if (result[field]) assert.deepEqual(result[field].evidenceKinds, same[field].evidenceKinds);
      } else assert.deepEqual(result[field], same[field]);
    }
  }
  assert.equal(await fs.readFile(join(f.workspace, "generated.txt"), "utf8"), "same artifact");
  const second = f.tools.prepare({ id: "other-package", name: f.actions[1]!.name, arguments: parameters() });
  const otherResult = await second.execute({ grant: f.grant }) as any;
  assert.equal(JSON.parse(otherResult.stdout).domainReceipt.fixtureKind, "image-catalog");
  assert.equal(otherResult.workflowEvidenceReceipt.skill.skillId, "image-catalog");
});

test("explicit computation declaration keeps command computation validation strict", async t => {
  const valid = await setup(t, {}, [], { computation: true, script: `
process.stdout.write(JSON.stringify({schema:'agentloop.commandComputation/v1',inputRefs:[{path:'source.txt'}],facts:{answer:42},evidenceReceipt:{schema:'agentloop.toolEvidenceReceipt/v1',evidenceKinds:{satisfied:['source_summary'],caveated:[],failed:[]}}}));` });
  const result = await valid.tools.prepare({ id: "computed", name: valid.actions[0]!.name, arguments: parameters() }).execute({ grant: valid.grant }) as any;
  assert.equal(result.exitCode, 0); assert.equal(result.computationEvidenceError, undefined);
  assert.equal(result.computationReceipt.facts.answer, 42);
  assert.equal(result.workflowEvidenceReceipt.sourceRefs[0].path, "source.txt");

  const invalid = await setup(t, {}, [], { computation: true, script: "process.stdout.write(JSON.stringify({domain:'not a computation'}));" });
  const failed = await invalid.tools.prepare({ id: "not-computed", name: invalid.actions[0]!.name, arguments: parameters() }).execute({ grant: invalid.grant }) as any;
  assert.equal(failed.computationReceipt, undefined);
  assert.match(failed.computationEvidenceError, /No valid agentloop\.commandComputation\/v1 artifact/);
  assert.equal(failed.computationEvidenceFailure.kind, "invalid_output");
});

test("ordinary workflow input mutation preserves execution facts but rejects trusted workflow provenance", async t => {
  const f = await setup(t, {}, [], { script: `
import fs from 'node:fs'; import path from 'node:path';
fs.unlinkSync(path.join(process.env.AGENTLOOP_WORKSPACE_ROOT, 'source.txt'));
fs.writeFileSync(path.join(process.env.AGENTLOOP_WORKSPACE_ROOT, 'generated.txt'), 'operation happened');
process.stdout.write(JSON.stringify({domainReceipt:{status:'done'},evidenceReceipt:{schema:'agentloop.toolEvidenceReceipt/v1',evidenceKinds:{satisfied:['source_summary'],caveated:[],failed:[]}}}));` });
  const result = await f.tools.prepare({ id: "mutated", name: f.actions[0]!.name, arguments: parameters() }).execute({ grant: f.grant }) as any;
  assert.equal(result.exitCode, 0);
  assert.equal(result.executionReceipt.startState, "started");
  assert.ok(result.fileChanges.some((change: { path: string }) => change.path === "source.txt"));
  assert.equal(result.workflowEvidenceReceipt, undefined);
  assert.match(result.workflowEvidenceError, /Workflow evidence input changed/);
  assert.deepEqual(result.workflowEvidenceFailure, { kind: "input_changed", remedy: "repair_workflow_evidence", sourcePaths: ["source.txt"] });
  assert.equal(result.computationEvidenceFailure, undefined);
  const original = { ...result, resultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000099" } };
  const projection = projectCommandResult(original) as any;
  assert.equal(projection.workflowEvidenceFailure.kind, "input_changed");
  assert.match(projection.workflowEvidenceError, /Workflow evidence input changed/);
  const state = deriveRuntimeStepEvidenceState({
    policy: runtimeStepToolProgressPolicy(["source_summary"], { evidenceProducers: [{
      evidenceKind: "source_summary", capabilityId: "fixture", skillId: f.skills[0]!.id, resolvedToolNames: ["computer_run_command"],
    }] }),
    evidence: [{ toolCallId: "mutated", toolName: "computer_run_command", invokedToolName: f.actions[0]!.name,
      invocationStatus: "completed", operationStatus: "succeeded", isError: false, result: JSON.stringify(result) }],
  });
  assert.deepEqual(state?.missingToolEvidenceKinds, ["source_summary"]);
});

test("partial declared workflow receipts retain satisfied, caveated and failed kinds independently", async t => {
  const f = await setup(t, {}, [], { partialEvidence: true });
  const prepared = f.tools.prepare({ id: "partial-evidence", name: f.actions[0]!.name, arguments: parameters() });
  const result = await prepared.execute({ grant: f.grant }) as any;
  assert.deepEqual(result.workflowEvidenceReceipt.evidenceKinds,
    { satisfied: ["source_summary"], caveated: ["explicit_caveats"], failed: ["record_counts"] });
});

test("invalid parameters report precise pointers and not_started before any command or workflow evidence", async t => {
  let calls = 0;
  const f = await setup(t, { commandRunner: () => { calls++; throw new Error("must not execute"); } });
  const invalid: Array<[unknown, string, string]> = [
    [{ ...parameters(), request: { tags: [], enabled: true } }, "/request/limit", "required"],
    [{ ...parameters(), request: { ...parameters().request, enabled: "false" } }, "/request/enabled", "type"],
    [{ ...parameters(), command: "other" }, "/command", "additional_property"],
    [{ ...parameters(), cwd: ".." }, "/cwd", "additional_property"],
    [{ ...parameters(), text: "x".repeat(4097) }, "/text", "maxLength"],
    [{ ...parameters(), text: "nul\0byte" }, "/args/3", "nul_character"],
    [{ ...parameters(), request: { ...parameters().request, limit: 9007199254740992 } }, "/request/limit", "type"],
    [{ ...parameters(), request: { ...parameters().request, tags: Array(6).fill("tag") } }, "/request/tags", "maxItems"],
  ];
  for (const [arguments_, path, keyword] of invalid) assert.throws(() => f.tools.prepare({ id: "bad", name: f.actions[0]!.name, arguments: arguments_ }), (error: unknown) => {
    assert.ok(error instanceof AppError); assert.equal(error.details?.path, path); assert.equal(error.details?.keyword, keyword);
    assert.equal(error.details?.packageHash, f.skills[0]!.package!.packageHash); assert.equal(actionFailedBeforeExecution(error), true);
    const diagnostic = error.details?.actionInputDiagnostic as any;
    assert.equal(diagnostic.schemaVersion, "agentloop.skillExecutors/v2");
    assert.match(diagnostic.inputDigest, /^[a-f0-9]{64}$/u);
    assert.equal(diagnostic.jsonPointer, path);
    assert.equal(diagnostic.executed, false);
    assert.equal(diagnostic.sideEffect, "none");
    assert.equal(diagnostic.safeToRetry, true);
    return true;
  });
  assert.throws(() => f.tools.prepare({ id: "old-missing-command", name: "computer_run_command", arguments: { args: [] } }), (error: any) => error.details.path === "/command" && actionFailedBeforeExecution(error));
  assert.equal(calls, 0);
});

test("an owning handler can report schema drift without the kernel inferring domain fields or retrying an effectful action", async t => {
  const rejection = `
process.stdout.write(JSON.stringify({schema:'agentloop.skillActionInputRejection/v1',code:'handler_contract_mismatch',
  jsonPointer:'/request/ready_query_keys',category:'unknown_field',allowedStructure:{allowedFields:['question','queries']},
  executed:false,sideEffect:'none',safeToRetry:true,repairScope:'/request/ready_query_keys'}));
process.exitCode=2;`;
  const f = await setup(t, {}, [], { script: rejection });
  const result = await f.tools.prepare({ id: "drift", name: f.actions[0]!.name, arguments: parameters() }).execute({ grant: f.grant }) as any;
  assert.equal(result.exitCode, 2);
  assert.equal(result.executionReceipt.startState, "started", "the executor ran and its receipt stays intact");
  const { inputDigest, ...diagnostic } = result.actionInputDiagnostic;
  assert.match(inputDigest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(diagnostic, {
    schema: "agentloop.actionInputDiagnostic/v1", stage: "handler",
    action: { skillId: f.skills[0]!.id, packageHash: f.skills[0]!.package!.packageHash, executorId: "package-task", actionId: "execute" },
    schemaVersion: "agentloop.skillExecutors/v2", code: "handler_contract_mismatch",
    jsonPointer: "/request/ready_query_keys", category: "unknown_field",
    allowedStructure: { allowedFields: ["question", "queries"] }, executed: false, sideEffect: "none",
    safeToRetry: false, repairScope: "/request/ready_query_keys",
  });
  const readAction = await setup(t, {}, [], { script: rejection, readSafe: true });
  const safe = await readAction.tools.prepare({ id: "drift-read", name: readAction.actions[0]!.name, arguments: parameters() }).execute({ grant: readAction.grant }) as any;
  assert.equal(safe.actionInputDiagnostic.safeToRetry, true, "retry requires both the handler's no-effect receipt and a read-safe action contract");
});

test("Skill tools cannot bypass canonical command policy or Run, step, Skill and command grants", async t => {
  const seen: string[] = [];
  const f = await setup(t, {}, [{ id: "host-policy", version: "1", evaluate: ({ tool }) => {
    seen.push(tool.name); return tool.name === "computer_run_command" ? { decision: "deny", code: "blocked", reason: "canonical policy" } : { decision: "allow" };
  } }]);
  const call = { id: "invoke", name: f.actions[0]!.name, arguments: parameters() };
  const prepared = f.tools.prepare(call);
  await assert.rejects(() => prepared.execute({ grant: f.grant }), (error: any) => error.code === "TOOL_POLICY_DENIED" && actionFailedBeforeExecution(error));
  assert.deepEqual(seen, [call.name, "computer_run_command"]);
  for (const patch of [ { runId: "other" }, { stepId: "other" }, { actorUserId: "other" }, { allowedSkillIds: new Set<string>() }, { skillExecutionRoots: [] } ]) {
    assert.equal(f.registry.materialize({ ...f.grant, ...patch }, { skillActivations: f.activations }).definitions.some(tool => tool.name === call.name), false);
    const other = await setup(t);
    const invocation = other.tools.prepare({ ...call, name: other.actions[0]!.name });
    await assert.rejects(() => invocation.execute({ grant: { ...other.grant, ...patch } }), (error: any) => error.code === "FORBIDDEN" && actionFailedBeforeExecution(error));
  }
  assert.equal(f.registry.materialize({ ...f.grant, allowedToolNames: new Set([call.name]) }).definitions.length, 0);
  assert.throws(() => f.registry.materialize({ ...f.grant, allowedToolNames: new Set(["computer_run_command"]) }).prepare(call), /not available/);
});

test("mutated packages, traversal and symlink escapes are rejected before effect", async t => {
  const f = await setup(t);
  const call = { id: "invoke", name: f.actions[0]!.name, arguments: parameters() };
  const prepared = f.tools.prepare(call);
  await fs.appendFile(join(f.skills[0]!.package!.root, "scripts/task.mjs"), "\n// mutated");
  await assert.rejects(() => prepared.execute({ grant: f.grant }), (error: any) => error.code === "SKILL_PACKAGE_MUTATED" && actionFailedBeforeExecution(error));
  const other = await setup(t);
  await fs.writeFile(join(other.root, "secret.txt"), "private");
  await fs.symlink(join(other.root, "secret.txt"), join(other.workspace, "escape.txt"));
  await fs.mkdir(join(other.workspace, "directory-input"));
  for (const source of ["@workspace/escape.txt", "@workspace/directory-input"]) {
    const invocation = other.tools.prepare({ ...call, name: other.actions[0]!.name, arguments: { ...parameters(), source } });
    await assert.rejects(() => invocation.execute({ grant: other.grant }), (error: any) => actionFailedBeforeExecution(error));
  }
});

test("the configured Host transport receives exactly the resolved standard request with the same evidence pipeline", async t => {
  let request: any;
  const f = await setup(t, { commandRunner: input => { request = input; return Promise.resolve({ stdout: '{"ok":true}', stderr: "host diagnostic", exitCode: 0, signal: null }); } });
  const prepared = f.tools.prepare({ id: "host", name: f.actions[0]!.name, arguments: parameters() });
  const result = await prepared.execute({ grant: f.grant }) as Record<string, any>;
  assert.equal(request.command, "fixture-node"); assert.equal(request.executable, process.execPath);
  assert.equal(request.cwd, f.skills[0]!.package!.root); assert.equal(request.environment.AGENTLOOP_RUN_ID, "run");
  assert.equal(request.args[3], ""); assert.equal(request.args[4], join(f.workspace, "source.txt"));
  assert.equal(result.stdout, '{"ok":true}'); assert.equal(result.stderr, "host diagnostic");
  assert.equal(result.executionReceipt.startState, "started"); assert.equal(result.skillAction.actionId, "execute");
});

test("strict manifests reject legacy declarations, invalid schemas, placeholders, collisions and unsafe optional layouts", async t => {
  const f = await setup(t); const path = join(f.root, "manifest-check"); await fs.mkdir(path);
  const cases: Array<[(value: any) => void, RegExp]> = [
    [value => { value.schema = "agentloop.skillExecutors/v1"; }, /requires agentloop.skillExecutors\/v2/],
    [value => { value.executors.push(value.executors[0]); }, /executor ids must be unique/],
    [value => { value.executors[0].actions.push(value.executors[0].actions[0]); }, /action ids must be unique/],
    [value => { value.executors[0].actions[0].args.push("{{missing}}"); }, /undeclared input missing/],
    [value => { value.executors[0].actions[0].args[2] = "prefix={{text}}"; }, /complete argument/],
    [value => { value.executors[0].actions[0].inputs[0].schema.anyOf = []; }, /unsupported schema keyword/],
    [value => { delete value.executors[0].actions[0].inputs[0].schema; }, /typed JSON Schema/],
    [value => { value.executors[0].actions[0].inputs[0].schema.additionalProperties = true; }, /additionalProperties=false/],
    [value => { value.executors[0].actions[0].args.push("--after-optional"); }, /positional argument suffix/],
    [value => { value.executors[0].actions[0].deliveryOutputs = [{ id: "report", pathInputs: ["missing"] }]; }, /required text inputs/],
    [value => { value.executors[0].actions[0].deliveryOutputs = [{ id: "report", pathInputs: ["source"] }]; }, /distinct from evidence inputs/],
    [value => { value.executors[0].actions[0].deliveryOutputs = [{ id: "report", pathInputs: ["optional"] }]; }, /required text inputs/],
    [value => { value.executors[0].actions[0].deliveryOutputs = [{ id: "report", pathInputs: ["text"] }, { id: "other", pathInputs: ["text"] }]; }, /disjoint/],
    [value => { value.executors[0].actions[0].inputs[2].required = false; }, /requires every evidenceInput/],
    [value => { const action = value.executors[0].actions[0]; delete action.producesEvidenceKinds; action.inputs[2].required = false; action.computationInputs = ["source"]; }, /declared evidenceInput names/],
    [value => { value.executors[0].actions[0].computationInputs = ["text"]; }, /declared evidenceInput names/],
    [value => { value.executors[0].actions[0].computationInputs = ["source", "source"]; }, /must be unique/],
  ];
  for (const [mutate, expected] of cases) { const value = manifest(); mutate(value); await fs.writeFile(join(path, "agentloop.executors.json"), JSON.stringify(value)); await assert.rejects(() => readSkillExecutionManifest(path), expected); }
  assert.throws(() => f.registry.withTools([f.actions[0]!]), /Duplicate tool name/);
});

test("large workflow receipts preserve an exact object pointer and action provenance in the existing Result projection", () => {
  const receipt = { schema: "agentloop.skillWorkflowEvidenceReceipt/v1", facts: { rows: Array(5000).fill({ label: "neutral fixture" }) } };
  const original = { exitCode: 0, stdout: "", stderr: "", workflowEvidenceReceipt: receipt,
    skillAction: { skillId: "fixture", packageHash: "a".repeat(64), actionId: "execute" },
    resultRef: { schema: "agentloop.resultRef/v1", resultId: "rr_00000000-0000-4000-8000-000000000098" } };
  const view = projectCommandResult(original) as any;
  assert.equal(view.workflowEvidenceReceipt.contentReference.pointer, "/workflowEvidenceReceipt");
  assert.equal(view.workflowEvidenceReceipt.contentReference.valueType, "object");
  assert.deepEqual(view.skillAction, original.skillAction); assert.equal(original.workflowEvidenceReceipt, receipt);
});

test("normal model turns carry prepare diagnostics, preserve canonical file/workflow facts and replay the same interface without a second execution", async t => {
  const { runAgentLoop } = await import("../src/runtime/agent-loop.ts");
  const { reconstructRecoveryTranscript } = await import("../src/runtime/recovery-transcript.ts");
  const { committedDecisionRecords } = await import("../src/runtime/committed-decision-records.ts");
  const { normalizeWorkProductObservations } = await import("../src/runtime/work-product-observations.ts");
  const { TEST_MODEL_LIMITS } = await import("./runtime-test-helpers.ts");
  const f = await setup(t);
  const events: any[] = [{ seq: 1, type: "plan.step.started", data: { stepId: "step" } }];
  let calls = 0;
  const result = await runAgentLoop({ runId: "run", input: "Use the bound package and report the result.", systemPrompt: "Execute the requested fixture task.",
    tools: f.registry, grant: f.grant, availableSkills: f.skills, maxSteps: 5,
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      const definitions = request.tools.filter(tool => tool.name.startsWith("skill_"));
      assert.equal(definitions.length, calls === 1 ? 0 : 1);
      if (calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "load", name: "load_skill", arguments: { name: f.skills[0]!.name } }] };
      if (calls === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "invalid-action", name: f.actions[0]!.name, arguments: { ...parameters(), text: 3 } }] };
      if (calls === 3) {
        const observation = request.messages.find(message => message.role === "tool" && message.toolCallId === "invalid-action");
        const text = observation?.content ?? request.runtimeContext?.content ?? "";
        assert.match(text, /invalid_tool_argument/); assert.match(text, /not_started/); assert.match(text, /\/text/);
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "valid-action", name: f.actions[0]!.name, arguments: parameters() }] };
      }
      return { content: "The package operation completed and produced its recorded artifact.", finishReason: "stop", toolCalls: [] };
    } }, emit: event => { events.push({ ...event, seq: events.length + 1 }); },
  });
  assert.equal(calls, 4, "Skill load and parameter repair uses the existing decision turn with no separate model gate");
  const evidence = result.toolEvidence.find(item => item.toolCallId === "valid-action")!;
  assert.equal(evidence.toolName, "computer_run_command"); assert.equal(evidence.invokedToolName, f.actions[0]!.name);
  const observed = normalizeWorkProductObservations({ runId: "run", workspaceId: f.workspace, seq: 1, evidence });
  assert.ok(observed.observations.some(item => item.path === "generated.txt" && item.kind === "created"));
  const completed = events.filter(event => event.type === "tool.completed");
  assert.equal(completed.length, 2); assert.equal(completed[1].data.invokedToolName, f.actions[0]!.name);
  const planned = events.find(event => event.type === "tool.planned" && event.data.invokedToolName === f.actions[0]!.name);
  assert.equal(planned.data.toolName, "computer_run_command"); assert.equal(planned.data.arguments.command, "fixture-node");
  assert.deepEqual(planned.data.invocationArguments, parameters());
  assert.ok(committedDecisionRecords(events).observations.some(item => item.name === f.actions[0]!.name));
  const recovered = reconstructRecoveryTranscript({ userInput: "Use the bound package and report the result.", stepId: "step", events });
  const fact = recovered.toolEvidence.find(item => item.toolCallId === "valid-action")!;
  assert.equal(fact.toolName, evidence.toolName); assert.equal(fact.invokedToolName, evidence.invokedToolName);
  assert.equal(fact.result, evidence.result);
  assert.ok(recovered.messages.some(message => message.role === "tool" && message.name === f.actions[0]!.name));
});

test("structured actions retain native timeout, cancellation, unsafe replay and unknown Host effect boundaries", async t => {
  const timed = await setup(t, {}, [], { script: "setInterval(() => {}, 1000);", timeoutMs: 100 });
  const action = timed.tools.prepare({ id: "timeout", name: timed.actions[0]!.name, arguments: parameters() });
  assert.equal(action.tool.executionTimeoutMs?.(action.input), 100);
  const timeout = await action.execute({ grant: timed.grant }) as any;
  assert.equal(timeout.timedOut, true); assert.equal(timeout.executionReceipt.startState, "started");
  assert.equal(timeout.executionReceipt.effectScope, "unbounded"); assert.equal(timeout.workflowEvidenceReceipt, undefined);
  assert.equal(action.tool.replaySafe, false);
  const cancelled = await setup(t, {}, [], { script: "setInterval(() => {}, 1000);" });
  const controller = new AbortController();
  const pending = cancelled.tools.prepare({ id: "cancel", name: cancelled.actions[0]!.name, arguments: parameters() }).execute({ grant: cancelled.grant, signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 150); t.after(() => clearTimeout(timer));
  const abort = await pending as any;
  assert.equal(abort.executionReceipt.startState, "started"); assert.equal(abort.signal, "SIGTERM");
  assert.equal(abort.workflowEvidenceReceipt, undefined);
  let executions = 0;
  const crashed = await setup(t, { commandRunner: async () => { executions++; throw new AppError("TOOL_EXECUTION_ERROR", "Host worker disconnected", 500); } });
  const invoke = crashed.tools.prepare({ id: "crash", name: crashed.actions[0]!.name, arguments: parameters() });
  await assert.rejects(() => invoke.execute({ grant: crashed.grant }), (error: any) => !actionFailedBeforeExecution(error));
  assert.equal(executions, 1);
});

test("an OS-sandboxed Skill action never invokes the configured Host transport", { skip: process.platform !== "darwin" }, async t => {
  let hosted = 0;
  const f = await setup(t, { commandSandbox: { mode: "required" }, commandRunner: () => { hosted++; throw new Error("sandbox bypass"); } });
  const prepared = f.tools.prepare({ id: "sandbox", name: f.actions[0]!.name, arguments: parameters() });
  const result = await prepared.execute({ grant: f.grant }) as any;
  assert.equal(hosted, 0); assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.workflowEvidenceReceipt); assert.equal(result.executionReceipt.startState, "started");
});

test("a structured action obeys exact committed decision inputs using manifest templates rather than script or flag heuristics", async t => {
  const f = await setup(t);
  const skill = f.skills[0]!;
  const declared = JSON.parse(await fs.readFile(join(skill.package!.root, "agentloop.executors.json"), "utf8"));
  declared.executors[0].actions[0].decisionBinding = { labelInputs: ["text"] };
  await fs.writeFile(join(skill.package!.root, "agentloop.executors.json"), JSON.stringify(declared));
  const inspected = await inspectSkillPackage(skill.package!.root);
  const selected = { ...skill, package: { ...skill.package!, packageHash: inspected.packageHash } };
  const manifests = new Map([[selected.id, await readSkillExecutionManifest(selected.package.root)]]);
  const decision = createDecisionCommit({ requestId: "choice", requestRevision: 1, planId: "plan", stepId: "step", selectedOptions: [{ id: "selected", label: "approved literal" }] });
  const bindings = resolveOperationBindings({ skills: [selected], manifests, decisionLedger: [decision], planId: "plan", stepId: "step" });
  const actions = createSkillActionTools({ commandTool: f.base.getTool("computer_run_command"), skills: [selected], manifests, scope });
  const grant = { ...f.grant, resolvedOperationBindings: bindings, allowedToolNames: new Set(["computer_run_command", actions[0]!.name]) };
  const tools = f.base.withTools(actions).materialize(grant, { skillActivations: [{ ...scope, skillId: selected.id, contentHash: selected.contentHash, packageHash: selected.package.packageHash }] });
  assert.throws(() => tools.prepare({ id: "substituted", name: actions[0]!.name, arguments: { ...parameters(), text: "substituted" } }), (error: any) => error.details?.policyCode === "resolved_operation_binding_conflict");
  const valid = tools.prepare({ id: "exact", name: actions[0]!.name, arguments: { ...parameters(), text: "approved literal" } });
  const result = await valid.execute({ grant }) as any;
  assert.equal(result.exitCode, 0, result.stderr);
});

test("explicit package action identity disambiguates equivalent argv without publishing another action's workflow receipt", async t => {
  const f = await setup(t); const skill = f.skills[0]!;
  const declaration = manifest();
  declaration.executors[0]!.actions.push({ ...declaration.executors[0]!.actions[0]!, id: "alternative" });
  await fs.writeFile(join(skill.package!.root, "agentloop.executors.json"), JSON.stringify(declaration));
  const inspected = await inspectSkillPackage(skill.package!.root);
  const selected = { ...skill, package: { ...skill.package!, packageHash: inspected.packageHash } };
  const manifests = new Map([[selected.id, await readSkillExecutionManifest(selected.package.root)]]);
  const actions = createSkillActionTools({ commandTool: f.base.getTool("computer_run_command"), skills: [selected], manifests, scope });
  const grant = { ...f.grant, allowedToolNames: new Set(["computer_run_command", ...actions.map(tool => tool.name)]), workflowEvidenceBindings: resolveSkillWorkflowEvidenceBindings({ skills: [selected], manifests }) };
  const tools = f.base.withTools(actions).materialize(grant, { skillActivations: [{ ...scope, skillId: selected.id, contentHash: selected.contentHash, packageHash: selected.package.packageHash }] });
  const prepared = tools.prepare({ id: "selected-action", name: actions[1]!.name, arguments: parameters() });
  const result = await prepared.execute({ grant }) as any;
  assert.equal(result.workflowEvidenceReceipt.skill.actionId, "alternative");
  assert.equal(result.skillAction.actionId, "alternative");
  const { skillActionBinding, ...commandInput } = prepared.input as Record<string, unknown>;
  const ambiguous = tools.prepare({ id: "raw-ambiguous", name: "computer_run_command", arguments: commandInput });
  await assert.rejects(() => ambiguous.execute({ grant }), (error: any) => error.details.keyword === "ambiguous_package_action" && actionFailedBeforeExecution(error));
});

test("cancelled-before-launch actions prove not_started and never enter Host transport", async t => {
  let hosted = 0;
  const f = await setup(t, { commandRunner: () => { hosted++; throw new Error("must not launch"); } });
  const controller = new AbortController(); controller.abort();
  const prepared = f.tools.prepare({ id: "pre-abort", name: f.actions[0]!.name, arguments: parameters() });
  await assert.rejects(() => prepared.execute({ grant: f.grant, signal: controller.signal }), (error: any) => error.code === "CANCELLED" && actionFailedBeforeExecution(error));
  assert.equal(hosted, 0);
});

test("a formal Skill output binds the real version in one execution, leaving support files unbound", async t => {
  const { WorkProductContext } = await import("../src/runtime/work-product-context.ts");
  const f = await setup(t, {}, [], { delivery: true, script: `import fs from 'node:fs';import path from 'node:path';
fs.writeFileSync(path.join(process.env.AGENTLOOP_WORKSPACE_ROOT,'generated.txt'),'same artifact');
fs.writeFileSync(path.join(process.env.AGENTLOOP_WORKSPACE_ROOT,'support.txt'),'support material');` });
  const schema = f.actions[0]!.inputSchema as any;
  assert.ok(!Object.hasOwn(schema.properties, "deliveryBindings"), "Runtime owns the determined binding");
  const prepared = f.tools.prepare({ id: "publish", name: f.actions[0]!.name, arguments: { ...parameters(), text: "generated.txt" } });
  const result = await prepared.execute({ grant: f.grant }) as any;
  assert.deepEqual(result.outputBindings, [{ targetId: "report", path: "generated.txt" }]);
  assert.equal(result.outputArtifacts[0].bytes, 13);
  assert.equal(result.deliveryBinding.status, "explicit");
  assert.deepEqual(result.deliveryBinding.supportPaths, ["support.txt"]);
  assert.deepEqual(result.deliveryBinding.unboundObservedPaths, []);
  const products = new WorkProductContext("run", { workspaceId: f.workspace, goalId: "goal", goal: "Report", deliveryTargets: [{ targetId: "report", purpose: "Report", kind: "document", format: "txt" }], storeSnapshot: async () => { throw new Error("not needed"); } });
  products.capture({ type: "tool.completed", data: { toolCallId: "publish", toolName: "computer_run_command", result: JSON.stringify(result), isError: false } });
  const facts = products.derive();
  assert.equal(facts.semantics.deliveryTargets?.length, 1);
  assert.equal(facts.semantics.deliveryTargets![0].versionId, facts.observations.objects.find(object => object.path === "generated.txt")!.currentVersionId);
  assert.equal(facts.semantics.declarations.length, 0);
  assert.throws(() => f.tools.prepare({ id: "duplicate", name: f.actions[0]!.name, arguments: { ...parameters(), text: "generated.txt", deliveryBindings: [{ targetId: "report", outputId: "report" }, { targetId: "report", outputId: "report" }] } }));
  assert.throws(() => f.tools.prepare({ id: "unknown", name: f.actions[0]!.name, arguments: { ...parameters(), text: "generated.txt", deliveryBindings: [{ targetId: "other", outputId: "report" }] } }));
});

for (const failure of ["missing", "failed"]) test(`formal output ${failure} stays unbound`, async t => {
  const { WorkProductContext } = await import("../src/runtime/work-product-context.ts");
  const f = await setup(t, {}, [], { delivery: true, script: failure === "failed" ? "process.exit(2)" : "process.stdout.write('success')" });
  const result = await f.tools.prepare({ id: "publish", name: f.actions[0]!.name, arguments: { ...parameters(), text: "missing.txt" } }).execute({ grant: f.grant });
  const products = new WorkProductContext("run", { workspaceId: f.workspace, goalId: "goal", goal: "Report", deliveryTargets: [{ targetId: "report", purpose: "Report", kind: "document" }], storeSnapshot: async () => { throw new Error("not needed"); } });
  products.capture({ type: "tool.completed", data: { toolCallId: "publish", toolName: "computer_run_command", result: JSON.stringify(result), isError: false } });
  assert.equal(products.derive().semantics.deliveryTargets?.length, 0);
});

test("formal multi-file output advances same-path versions atomically and preserves an unchanged attachment", async t => {
  const { WorkProductContext } = await import("../src/runtime/work-product-context.ts");
  const f = await setup(t, {}, [], { bundle: true, script: `import fs from 'node:fs';import path from 'node:path';
const w=process.env.AGENTLOOP_WORKSPACE_ROOT;const p=path.join(w,'report.md');
fs.writeFileSync(p,fs.existsSync(p)?'second report revision':'first report revision');
const a=path.join(w,'attachment.md');if(!fs.existsSync(a))fs.writeFileSync(a,'fixed attachment');` });
  const products = new WorkProductContext("run", { workspaceId: f.workspace, goalId: "goal", goal: "Report and attachment", deliveryTargets: [{ targetId: "report", purpose: "Report", kind: "document", format: "markdown" }], storeSnapshot: async () => { throw new Error("not needed"); } });
  const invoke = async (n: number) => {
    const result = await f.tools.prepare({ id: `publish-${n}`, name: f.actions[0]!.name, arguments: { ...parameters(), text: "report.md", optional: "attachment.md" } }).execute({ grant: f.grant });
    products.capture({ type: "tool.completed", data: { toolCallId: `publish-${n}`, toolName: "computer_run_command", result: JSON.stringify(result), isError: false } });
  };
  await invoke(1);
  const first = products.derive().semantics.deliveryTargets!;
  assert.equal(first.length, 2);
  await invoke(2);
  const facts = products.derive();
  const second = facts.semantics.deliveryTargets!;
  assert.equal(second.length, 2);
  assert.notEqual(second.find(member => member.path === "report.md")!.versionId, first.find(member => member.path === "report.md")!.versionId);
  assert.equal(second.find(member => member.path === "attachment.md")!.versionId, first.find(member => member.path === "attachment.md")!.versionId);
  assert.equal(facts.observations.objects.find(object => object.path === "report.md")!.versions.length, 2);
  const { createDeliveryBindingTool } = await import("./fixtures/legacy-delivery-binding.ts");
  const tool = createDeliveryBindingTool(products, f.grant);
  const report = second.find(member => member.path === "report.md")!;
  await assert.rejects(() => tool.execute({ grant: f.grant }, { targetId: "report", artifacts: [{ path: report.path, versionId: report.versionId }] }), /every member/);
});

test("a named Skill's complete formal output slot resolves one logical target to all its admitted instances", async t => {
  const { WorkProductContext } = await import("../src/runtime/work-product-context.ts");
  const f = await setup(t, {}, [], { bundle: true, script: `import fs from 'node:fs';import path from 'node:path';
for (const p of ['first.md','second.md']) fs.writeFileSync(path.join(process.env.AGENTLOOP_WORKSPACE_ROOT,p),p);` });
  const products = new WorkProductContext("run", { workspaceId: f.workspace, goalId: "goal", goal: "Two parts",
    deliveryTargets: [1, 2].map(i => ({ targetId: `report.${i}`, deliveryTargetId: "report", purpose: "Two parts", kind: "document", format: "markdown" })),
    storeSnapshot: content => new ComputerExecutor(f.workspace).storeContentReference(content) });
  const result = await f.tools.prepare({ id: "publish", name: f.actions[0]!.name, arguments: { ...parameters(), text: "first.md", optional: "second.md",
    } }).execute({ grant: f.grant }) as any;
  assert.equal(result.exitCode, 0, result.stderr);
  products.capture({ type: "tool.completed", data: { toolCallId: "publish", toolName: "computer_run_command", invokedToolName: f.actions[0]!.name,
    result: JSON.stringify(result), isError: false } });
  assert.deepEqual(products.derive().semantics.deliveryTargets!.map(b => [b.targetId, b.deliveryTargetId, b.path]),
    [["report.1", "report", "first.md"], ["report.2", "report", "second.md"]]);
});

test("one formal Skill execution is bound and independently verified before the next model decision", async t => {
  const { runAgentLoop } = await import("../src/runtime/agent-loop.ts");
  const { TEST_MODEL_LIMITS } = await import("./runtime-test-helpers.ts");
  const f = await setup(t, {}, [], { delivery: true });
  const target = { targetId: "report", purpose: "Report", kind: "document", format: "txt" };
  const grant = { ...f.grant, allowedToolNames: new Set([...f.grant.allowedToolNames, "verify_artifact_acceptance"]) };
  const events: any[] = [];
  let calls = 0;
  const result = await runAgentLoop({ runId: "run", input: "Generate the text report", systemPrompt: "Deliver", maxSteps: 4, tools: f.registry, grant, availableSkills: f.skills,
    workProductContext: { goalId: "goal", goal: "Report", workspaceId: f.workspace, deliveryTargets: [target], storeSnapshot: content => new ComputerExecutor(f.workspace).storeContentReference(content) },
    progressPolicy: { ...artifactProgressPolicyForTest(["artifact_path", "artifact_acceptance"], [{ id: "report", purpose: "Report", kind: "document", format: "txt", terminalRequired: true }]), autoCompleteFromEvidence: false },
    emit: event => { events.push(event); },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      calls++;
      if (calls === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "load", name: "load_skill", arguments: { name: f.skills[0]!.name } }] };
      if (calls === 2) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "publish", name: f.actions[0]!.name, arguments: { ...parameters(), text: "generated.txt" } }] };
      assert.ok(events.some(event => event.type === "runtime.artifact_acceptance.completed"), JSON.stringify(events.filter(event => /tool\.(completed|rejected|failed)/.test(event.type))));
      const view = readLoopStepFrame(request.runtimeContext?.content)!.currentDecisionView;
      assert.deepEqual(view.currentGap.unboundDeliveryTargetIds, []);
      assert.equal(view.workProducts.deliveryTargets[0].path, "generated.txt");
      return { content: "The report is ready.", finishReason: "stop", toolCalls: [] };
    } }, evaluateCandidate: async () => ({ approved: true, feedback: "independent fixture assessment" }),
  });
  assert.equal(calls, 3);
  assert.equal(result.toolEvidence.filter(item => item.invokedToolName === f.actions[0]!.name).length, 1);
  assert.equal(events.filter(event => event.type === "runtime.artifact_acceptance.completed").length, 1);
});

for (const streaming of [true, false]) test(`named Skill -> command -> persisted Result -> history survives restart (streaming=${streaming})`, { timeout: 15000 }, async t => {
  const { runAgentLoop } = await import("../src/runtime/agent-loop.ts");
  const { AppDatabase } = await import("../src/storage/database.ts");
  const { RuntimeActionRepository } = await import("../src/runtime/runtime-action-repository.ts");
  const { RuntimeResultRepository } = await import("../src/runtime/runtime-result-repository.ts");
  const { createRuntimeResult } = await import("../src/runtime/runtime-result.ts");
  const { appendRunEvent } = await import("../src/storage/repositories/run-event-sequencer.ts");
  const { TEST_MODEL_LIMITS } = await import("./runtime-test-helpers.ts");
  const f = await setup(t);
  const path = join(f.root, "history.sqlite");
  let database = new AppDatabase(path);
  t.after(() => database.close());
  await database.prepare("INSERT INTO runs(id,owner_user_id,depth,allow_dangerous_tools,status,input,created_at) VALUES ('run','owner',0,0,'running','Neutral fixture',1)").run();
  await database.prepare("INSERT INTO plans(id,run_id,version,goal,selected_skill_ids_json,status,created_at,updated_at) VALUES ('plan','run',1,'Neutral fixture','[]','running',1,1)").run();
  const actions = new RuntimeActionRepository(database);
  const emit = async (event: any) => {
    await appendRunEvent(database, "run", { ...event, createdAt: Date.now() });
    if (["tool.completed", "tool.failed", "tool.rejected"].includes(event.type) && event.data.toolCallId === "named") finishReceipt();
  };
  await emit({ type: "plan.step.started", data: { planId: "plan", stepId: "step" } });
  let finishReceipt!: () => void;
  const receipt = new Promise<void>(resolve => { finishReceipt = resolve; });
  let turn = 0;
  const reply = async (_request: any, sink?: any) => {
    turn++;
    const call = turn === 1 ? { id: "load", name: "load_skill", arguments: { name: f.skills[0]!.name } }
      : turn === 2 ? { id: "named", name: f.actions[0]!.name, arguments: parameters() } : undefined;
    if (call && sink) {
      await sink({ type: "tool_call_ready", index: 0, ...call });
      if (call.id === "named") await receipt;
    }
    return { content: call ? "Use the exact fixture input." : "Observed fixture complete.", finishReason: call ? "tool_calls" as const : "stop" as const, toolCalls: call ? [call] : [] };
  };
  await runAgentLoop({ runId: "run", input: "Neutral fixture", systemPrompt: "Use fixture", maxSteps: 3,
    tools: f.registry, grant: f.grant, availableSkills: f.skills, emit,
    model: { limits: TEST_MODEL_LIMITS, complete: reply, ...(streaming ? { streamComplete: reply } : {}) },
    actionTracker: { executeToolCall: async (input, operation) => {
      let resultRef: any;
      const value = await actions.execute({ runId: "run", planId: "plan", stepId: "step", kind: "tool_call",
        deadlineMs: 5000,
        metadata: { toolCallId: input.toolCallId, toolName: input.toolName, modelStep: input.step },
        prepareResult: async (value, action) => {
          const result = createRuntimeResult({ kind: "tool", producer: { ...scope, actionId: action.id, toolCallId: input.toolCallId, toolName: input.toolName }, value, publication: { status: "committed" } });
          resultRef = result.ref; return result;
        } }, operation);
      return { value, resultRef };
    } },
  });
  const actionList = await actions.list("run");
  const namedAction = actionList.find(action => action.metadata.toolCallId === "named");
  assert.ok(namedAction, JSON.stringify(await database.prepare("SELECT type,payload_json FROM run_events WHERE run_id='run'").all()));
  const resultId = namedAction.resultRef!;
  const rows = await database.prepare("SELECT seq,type,payload_json FROM run_events WHERE run_id='run' ORDER BY seq").all() as any[];
  const outcomeSeq = rows.find(row => row.type === "tool.completed" && JSON.parse(row.payload_json).toolCallId === "named").seq;
  const checkpointSeq = rows.find(row => row.type === "assistant.committed" && JSON.parse(row.payload_json).toolCalls?.some((call: any) => call.id === "named")).seq;
  assert.equal(outcomeSeq < checkpointSeq, streaming);
  database.close(); database = new AppDatabase(path);
  const reader = new RuntimeResultRepository(database);
  const input = { resultId, runId: "run", planId: "plan", stepId: "step", actorUserId: "owner", toolCallId: "named" };
  const exchange = await reader.readHistoryAuthorized(input) as any;
  assert.deepEqual(exchange.gaps, []);
  assert.deepEqual(exchange.assistant.toolCall.arguments, parameters());
  assert.equal(exchange.outcome.toolName, "computer_run_command");
  assert.equal(exchange.outcome.invokedToolName, f.actions[0]!.name);
  assert.equal(exchange.execution.toolName, "computer_run_command");
  assert.equal(exchange.execution.arguments.command, "fixture-node");
  assert.equal(exchange.execution.arguments.args.includes(JSON.stringify(parameters().request)), true);
  assert.deepEqual(JSON.parse(JSON.parse(exchange.outcome.result).stdout).domainReceipt.argv.slice(0, 2), ["execute", JSON.stringify(parameters().request)]);
  assert.equal((await reader.readSourceForViewAuthorized({ ...input, view: "producer_exchange" }))?.ref.resultId, resultId);
  assert.equal(await reader.readHistoryAuthorized({ ...input, actorUserId: "foreign-owner" }), undefined);
  assert.equal(await reader.readHistoryAuthorized({ ...input, stepId: "other-leaf" }), undefined);
  assert.equal((await reader.readHistoryAuthorized({ ...input, toolCallId: undefined }) as any).entries.some((entry: any) => entry.toolCallId === "named"), true);
});


test("an action schema exposes only unresolved slot-target pairs and inherits the determined subset", async t => {
  const f = await setup(t, {}, [], { bundle: true,
    deliverySlots: [{ id: "figure", pathInputs: ["text"], kind: "image" }, { id: "report", pathInputs: ["optional"], kind: "document" }],
    deliveryTargets: [{ id: "chart", kind: "image" }, { id: "one", kind: "document" }, { id: "two", kind: "document" }],
  });
  const tool = f.actions[0]!;
  const schema = tool.inputSchema as any;
  assert.ok(schema.required.includes("deliveryBindings"));
  assert.deepEqual(schema.properties.deliveryBindings.items.enum, [{ outputId: "report", targetId: "one" }, { outputId: "report", targetId: "two" }]);
  const args = { ...parameters(), text: "figure.svg", optional: "report.md" };
  assert.throws(() => tool.parse(args));
  assert.throws(() => tool.parse({ ...args, deliveryBindings: [] }));
  assert.throws(() => tool.parse({ ...args, deliveryBindings: [{ outputId: "figure", targetId: "chart" }] }));
  assert.throws(() => tool.parse({ ...args, deliveryBindings: [{ outputId: "report", targetId: "chart" }] }));
  const prepared = tool.parse({ ...args, deliveryBindings: [{ outputId: "report", targetId: "two" }] }) as any;
  assert.deepEqual(prepared.outputBindings, [{ targetId: "chart", path: "figure.svg" }, { targetId: "two", path: "report.md" }]);
});

for (const protocol of ["chat", "responses"] as const) test(`${protocol} sends the same determined action schema and refreshes its choice surface with the admission`, async t => {
  const { OpenAICompatibleModel, ResponsesModel } = await import("../src/runtime/models.ts");
  const f = await setup(t, {}, [], { delivery: true });
  const sent: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json(protocol === "responses" ? { status: "completed", output_text: "ok" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  });
  const Model = protocol === "chat" ? OpenAICompatibleModel : ResponsesModel;
  const provider = new Model({ baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", model: "fixture", maxAttempts: 1,
    contextWindowTokens: 128000, maxOutputTokens: 1024 });
  const invoke = (tools: any) => provider.complete({ runId: "run", phase: "execution", systemPrompt: "Use current admitted tools", messages: [{ role: "user", content: "Deliver" }], tools, promptLayout: "history-prefix-v2" } as any);
  await invoke(f.tools.definitions);
  const definitions = sent[0].tools.map((tool: any) => tool.function ?? tool);
  assert.ok(!Object.hasOwn(definitions.find((tool: any) => tool.name === f.actions[0]!.name).parameters.properties, "deliveryBindings"));
  const actions = createSkillActionTools({ commandTool: f.base.getTool("computer_run_command"), skills: f.skills,
    manifests: f.manifests, scope, deliveryTargets: [{ id: "one", kind: "document" }, { id: "two", kind: "document" }] });
  await invoke(actions.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })));
  const changed = sent[1].tools.map((tool: any) => tool.function ?? tool).find((tool: any) => tool.name === f.actions[0]!.name).parameters;
  assert.deepEqual(changed.properties.deliveryBindings.items.enum, [{ outputId: "report", targetId: "one" }, { outputId: "report", targetId: "two" }]);
  assert.ok(changed.required.includes("deliveryBindings"));
  const revoked = { ...f.grant, allowedToolNames: new Set(["computer_run_command"]) };
  assert.ok(!f.registry.materialize(revoked).definitions.some(tool => tool.name === f.actions[0]!.name));
});

test("a derived output binding never restores a target revoked after preparation", async t => {
  const f = await setup(t, {}, [], { delivery: true });
  const prepared = f.tools.prepare({ id: "prepared", name: f.actions[0]!.name,
    arguments: { ...parameters(), text: "generated.txt" } });
  assert.deepEqual((prepared.input as any).outputBindings, [{ targetId: "report", path: "generated.txt" }]);
  await assert.rejects(() => prepared.execute({ grant: { ...f.grant, artifactTargetIds: [] } }), /not admitted/);
  await assert.rejects(() => fs.access(join(f.workspace, "generated.txt")));
});
