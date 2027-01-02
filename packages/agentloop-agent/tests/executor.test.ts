import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindAgentExecutor, executorSummary, type PreparedAgentSkill } from "../dist/index.js";

test("managed sandbox verifies one baseline and adds only explicit requirements", async t => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "agent-executor-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const input = { id: "managed", workspaceRoot };
  const { verification, executor } = await bindAgentExecutor({ ...input, commands: ["node"],
    pythonModules: ["json"], moduleRequirements: { commands: ["python3"], pythonModules: ["json", "decimal"] } });
  assert.equal(executor.backend.kind, "sandbox");
  assert.deepEqual(verification.checkedCommands, ["node", "python3"]);
  assert.deepEqual(verification.pythonModules, ["json", "decimal"]);
  assert.equal(verification.nodeVersion, process.versions.node);
  assert.match(verification.pythonVersion!, /^3\./);
  assert.deepEqual(executorSummary(verification).databaseDrivers, ["sqlite3"]);
  assert.equal(executor.environment.RUNTIME_PYTHON, executor.executableAliases.python3);
  await assert.rejects(bindAgentExecutor({ ...input, supplied: executor, id: "other" }), /verified_executor_required/);
  await assert.rejects(bindAgentExecutor({ ...input, runner: () => undefined }), /transport_unavailable/);
  const skill = (requirements: object) => [{ name: "sample", packageRoot: workspaceRoot, declaration: { requirements } }] as PreparedAgentSkill[];
  await assert.rejects(bindAgentExecutor({ ...input, supplied: executor, preparedSkills: skill({ commands: ["unbound"] }) }),
    /skill_command_missing:sample:unbound/);
  await assert.rejects(bindAgentExecutor({ ...input, supplied: executor, preparedSkills: skill({ environment: ["HOME"] }) }),
    /skill_environment_missing:sample:HOME/);
  await writeFile(join(workspaceRoot, "requirements.txt"), "example_package_never_installed_041>=10\n");
  await assert.rejects(bindAgentExecutor({ ...input, supplied: executor, preparedSkills: skill({}) }),
    /skill_python_requirements_unsatisfied:sample/);
});

test("an older Node or a successful process with no version evidence cannot accept work", {skip:process.platform==="win32"}, async t => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "version-check-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const node = join(workspaceRoot, "node");
  for (const output of ["agentloop.node=25.9.0", "", "agentloop.node=26.0.0 invalid"]) {
    await writeFile(node, "#!/bin/sh\necho '" + output + "'\n", { mode: 0o755 });
    await assert.rejects(bindAgentExecutor({ id: "version", workspaceRoot, executableAliases: { node } }),
      /runtime_executor_node_version_unsupported/);
  }
});
