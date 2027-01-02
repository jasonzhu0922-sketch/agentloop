import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { resolve } from 'node:path';
import { inspectSkillPackage } from '../../../packages/agentloop/src/skills/skill-package.ts';
import { selectPlanningSkills, selectPlanningSkillRoles } from '../../../packages/agentloop/src/runtime/run-service.ts';
import { discoverReportSkillNames } from '../../../agents/report-agent/src/skill-catalog.ts';
import { reportPlanningExtensionContext } from '../../../agents/report-agent/src/report-planning-context.ts';
import { PgConnection } from '../../../packages/agentloop/src/storage/pg-connection.ts';
import { LlmProviderRegistry } from '../../../packages/agentloop/src/runtime/provider-registry.ts';
import { GraphDecisionRuntime } from '../../../packages/agentloop/src/planning/planner.ts';
import { admitPlan } from '../../../packages/agentloop/src/planning/admission.ts';
import { createCanonicalRunState } from '../../../packages/agentloop/src/runtime/canonical-run-state.ts';
import { understandTask } from '../../../packages/agentloop/src/runtime/task-intent.ts';
import { planningCapabilitiesFromTools, planningCapabilitiesFromSkills } from '../../../packages/agentloop/src/planning/step-execution-binding.ts';
import { reportPlanningTools } from "../tests/fixtures/report-planning-tools.ts";
import { AgentRegistry } from '../src/platform/registry.ts';
import { ModelCatalogService } from '../src/router/models/model-catalog-service.ts';

// Isolated first-planning decision: real configured model; no business API call.
const environment = { ...parseEnv(await readFile('.env', 'utf8')), ...process.env };
const sql = await PgConnection.create(environment.AGENTLOOP_ROUTER_STATE_DATABASE_URL!);
let host;
try { host = await new ModelCatalogService(sql, new AgentRegistry(sql), await readFile('data/private/model-catalog.key')).forHost(undefined, ['model-74da0574']); }
finally { await sql.close(); }
const config = structuredClone(host.configuration);
for (const provider of Object.values(config.providers)) Object.assign(provider, { maxAttempts: 1, timeoutMs: 90000 });
const model = LlmProviderRegistry.fromConfigObject(config, { ...environment, ...host.credentials }).create('model-74da0574');
const goal = '生成宝钢股份2026年9月份的预付账款超期提示报告。';
const runId = 'b5870e68-planning-replay';
const targetId = 'prepay-overdue-report-sep-2026';
const deliverables = [{ targetId, purpose: goal, expectedArtifactCount: 1, action: 'create', kind: 'document', surface: 'workspace_artifact' }] as const;
const taskIntent = { schema: 'agentloop.conversationTaskIntent/v1', operation: 'create_artifact', requiresExecution: true, deliverables } as const;
const resolution = { schema: 'agentloop.conversationTurnResolution/v3', mode: 'execute', relation: 'new_goal',  effectiveGoal: goal,
  taskIntent, evidenceStrategy: 'source_grounded', evidenceDemand: 'source_grounded', inputs: [],
  userConstraints: ['公司：宝钢股份', '业务期间：2026年9月（YYYYMM=202609）', '报告类型：预付账款超期提示报告'],
  memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [], source: 'model' } as const;
const understanding = understandTask({ objective: goal, resolvedTaskIntent: taskIntent, userConstraints: resolution.userConstraints, evidenceDemand: 'source_grounded' });
const canonicalState = createCanonicalRunState({ runId, userInput: goal, understanding, turnResolution: resolution, now: 1 });
const skillRoot = resolve(import.meta.dirname, '../../../agents/report-agent/skills');
const skills = await Promise.all((await discoverReportSkillNames(skillRoot)).map(async name => {
  const s = await inspectSkillPackage(resolve(skillRoot, name));
  return { id: `discovered:${name}`, name, description: s.description, instructions: s.instructions, ownerUserId: 'verification', version: 1,
    sourceKind: 'package' as const, contentHash: s.packageHash, updatedAt: 1, agentLoop: s.agentLoop,
    package: { root: s.root, entrypointPath: s.entrypointPath, packageHash: s.packageHash, fileCount: s.fileCount, totalBytes: s.totalBytes } };
}));
const availableSkills = selectPlanningSkills(skills, understanding, []);
const tools = reportPlanningTools();
const description = tools.find(tool => tool.name.endsWith("baowu_search_company_accounts"))!.description;
const task = { runId, canonicalState, availableSkills, selectedSkillRoles: selectPlanningSkillRoles(skills, understanding, []).map(item => item.selection),
  availableTools: tools, availableToolNames: tools.map(t => t.name),
  availableCapabilities: [...planningCapabilitiesFromTools(tools), ...planningCapabilitiesFromSkills(availableSkills)],
  planningExtensionContexts: [
    { schema: 'agentloop.planningExtensionContext/v1' as const, extensionName: 'runtime-capabilities', kind: 'capability_availability',
      content: { inventories: [{ sources: [{ label: '宝武帐套查询', transport: 'mcp', state: 'selected_for_run', capabilities: [],
        operations: [{ label: 'baowu_search_company_accounts', description }] }] }], instruction: 'Descriptive availability only; execution requires current Run authorization.' } },
  ] };
task.planningExtensionContexts.push(reportPlanningExtensionContext(task.availableSkills) as any);
try {
  const events: any[] = [];
  const result = await new GraphDecisionRuntime(createDefaultPlanner(), model, { maxPlanningTurns: 1 }).plan(task as any, undefined, event => { events.push(event); });
  const admitted = admitPlan({ ...task, proposal: result, availableToolNames: new Set(task.availableToolNames) } as any);
  console.log(JSON.stringify({ status: 'plan', draft: events.find(e => e.type === 'planning.draft.received')?.data?.privatePlanDraft,
    steps: admitted.steps.map(s => ({ objective: s.objective, dependencies: s.dependencies, skillIds: s.skillIds,
      tools: s.executionBinding?.resolvedToolNames, capabilities: s.executionBinding?.requiredCapabilities })) }));
} catch (error: any) { console.log(JSON.stringify({ status: 'error', code: error.code, message: error.message, details: error.details })); process.exitCode = 1; }
