import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { builtinToolCapabilities } from '../src/planning/capability-catalog.ts';
import { registeredTestTools } from './registered-runtime-tools.ts';
import test from 'node:test';
import { admitPlan } from '../src/planning/admission.ts';
import { planningCapabilitiesFromSkills, planningCapabilitiesFromTools } from '../src/planning/step-execution-binding.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import { parseSkillDeclaration, projectSkillAgentLoopMetadata } from '../src/skills/skill-declaration.ts';

test('a declared runtime tool workflow derives only the currently authorized tools at admission', () => {
  const declaration = parseSkillDeclaration({ schema: 'agentloop.skillDeclaration/v1', identity: { name: 'sample-report', description: 'Report' },
    activation: { semanticTags: [], intentExamples: [] }, workflow: { roles: ['primary_builder'], artifactKinds: ['document'], sourceKinds: ['api'], qaKinds: [], requiredSkills: [] },
    execution: { manifest: 'agentloop.executors.json' }, compatibility: { executionProfiles: ['local_script', 'runtime_tool_use'], producesEvidenceKinds: ['source_summary'] } });
  const skill: any = { id: 'discovered:sample-report', name: 'sample-report', description: 'Report', instructions: '', sourceKind: 'package',
    version: 1, contentHash: 'fixture', updatedAt: 1, agentLoop: projectSkillAgentLoopMetadata(declaration) };
  const goal = 'Generate a report from an authorized source.';
  const state = createCanonicalRunState({ runId: 'profile-test', userInput: goal, understanding: understandTask({ objective: goal }), now: 1 });
  const directory = { name: 'mcp_directory_lookup', description: 'Search the directory.', capabilities: builtinToolCapabilities('external_api_call'), source: { id: 'directory', transport: 'mcp' as const,  } };
  const tools = [directory, ...registeredTestTools(['load_skill', 'computer_run_command'])];
  const proposal: any = { goal, selectedSkillIds: [skill.id], steps: [{ id: 'report', objective: goal, dependencies: [], skillIds: [skill.id], requiredCapabilities: [], successCriteria: [{ id: 'delivered', description: goal, source: 'task' }] }] };
  assert.throws(() => admitPlan({ runId: state.runId, canonicalState: state, proposal, availableSkills: [skill], availableToolNames: new Set(tools.map(t => t.name)),
    availableTools: tools, availableCapabilities: [...planningCapabilitiesFromTools(tools), ...planningCapabilitiesFromSkills([skill])] }), /without operation dependencies/);
  const scoped = { ...skill, agentLoop: { ...skill.agentLoop, requiredToolCapabilities: ['external_api_call'] } };
  const exact = admitPlan({ runId: state.runId, canonicalState: state, proposal, availableSkills: [scoped],
    availableToolNames: new Set(tools.map(t => t.name)), availableTools: tools,
    availableCapabilities: [...planningCapabilitiesFromTools(tools), ...planningCapabilitiesFromSkills([scoped])] });
  assert.ok(exact.steps[0].executionBinding.requiredCapabilities.includes('external_api_call'));
  assert.ok(!exact.steps[0].executionBinding.requiredCapabilities.includes('authorized_tool_use'));
  const denied = tools.filter(tool => tool.name !== directory.name);
  const optional = { ...skill, agentLoop: { ...skill.agentLoop, optionalToolCapabilities: ['external_api_call'] } };
  const restricted = admitPlan({ runId: state.runId, canonicalState: state, proposal, availableSkills: [optional], availableToolNames: new Set(denied.map(t => t.name)),
    availableTools: denied, availableCapabilities: [...planningCapabilitiesFromTools(denied), ...planningCapabilitiesFromSkills([optional])] });
  assert.ok(!restricted.steps[0].executionBinding?.resolvedToolNames.includes(directory.name));
  const legacySkill = { ...skill, agentLoop: { ...skill.agentLoop, executionProfiles: ['local_script'] } };
  const legacy = admitPlan({ runId: state.runId, canonicalState: state, proposal, availableSkills: [legacySkill], availableToolNames: new Set(tools.map(t => t.name)),
    availableTools: tools, availableCapabilities: [...planningCapabilitiesFromTools(tools), ...planningCapabilitiesFromSkills([legacySkill])] });
  assert.ok(!legacy.steps[0].executionBinding?.resolvedToolNames.includes(directory.name), 'old Skill declarations keep their previous scope');
});

test('066096f8: the bundled spreadsheet builder resolves its own writing and command dependencies at fixed admission', () => {
  const declaration = parseSkillDeclaration(JSON.parse(readFileSync(new URL('../../agentloop-skills/skills/xlsx/agentloop.skill.json', import.meta.url), 'utf8')));
  const skill = { id: 'discovered:xlsx', ...declaration.identity, version: 1, instructions: '', sourceKind: 'package' as const,
    contentHash: 'fixture', updatedAt: 1, agentLoop: projectSkillAgentLoopMetadata(declaration) };
  const goal = 'Create the requested workbook.';
  const state = createCanonicalRunState({ runId: 'workbook', userInput: goal, understanding: understandTask({ objective: goal,
    resolvedTaskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'create_artifact', requiresExecution: true,
      deliverables: [{ targetId: 'book', action: 'create', purpose: goal, expectedArtifactCount: 1,
        surface: 'workspace_artifact', kind: 'spreadsheet', format: 'xlsx' }] } }) });
  const admit = (names: string[]) => {
    const tools = registeredTestTools(names);
    return admitPlan({ runId: state.runId, canonicalState: state, availableSkills: [skill],
      proposal: { goal, selectedSkillIds: [skill.id], steps: [{ id: 'output', objective: goal, dependencies: [], skillIds: [skill.id],
        targetIds: ['book'], requiredCapabilities: [], successCriteria: [{ id: 'delivered', description: goal, source: 'task' }] }] },
      availableToolNames: new Set(names), availableTools: tools,
      availableCapabilities: [...planningCapabilitiesFromTools(tools), ...planningCapabilitiesFromSkills([skill])] });
  };
  const names = ['load_skill', 'computer_write_file', 'verify_artifact_acceptance', 'websearch'];
  assert.throws(() => admit(names), /workspace_command_computation/);
  const binding = admit([...names, 'computer_run_command']).steps[0].executionBinding;
  for (const name of ['computer_write_file', 'computer_run_command']) assert.ok(binding.resolvedToolNames.includes(name));
  assert.ok(!binding.resolvedToolNames.includes('websearch'));
  assert.ok(!binding.requiredCapabilities.includes('authorized_tool_use'));
});
