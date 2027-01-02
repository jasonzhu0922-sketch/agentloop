import { reportPlanningTools } from "./report-planning-tools.ts";
import { resolve } from 'node:path';
import { readSkillExecutionManifest } from "../../../../packages/agentloop/dist/skills/skill-execution-manifest.js";
import { inspectSkillPackage } from '../../../../packages/agentloop/dist/skills/skill-package.js';
import { selectPlanningSkills, selectPlanningSkillRoles } from '../../../../packages/agentloop/dist/runtime/run-service.js';
import { createCanonicalRunState } from '@zhujun/agentloop';
import { understandTask } from '@zhujun/agentloop';
import { planningCapabilitiesFromTools, planningCapabilitiesFromSkills } from '../../../../packages/agentloop/dist/planning/step-execution-binding.js';
import type { TaskSpec, ConversationTurnResolution } from '@zhujun/agentloop';
import type { PrivateSkill } from '../../../../packages/agentloop/dist/skills/skill-service.js';
import { discoverReportSkillNames } from '../../../../agents/report-agent/src/skill-catalog.ts';
import { reportPlanningExtensionContext } from '../../../../agents/report-agent/src/report-planning-context.ts';

/** Same business request and resolver source=none boundary as 9ca156be/66613736. */
export async function reportPlanningTask(runId = 'report-method-replay', evidenceDemand: 'none' | 'source_grounded' = 'none'): Promise<TaskSpec> {
  const goal = '生成账套 5651 在 2026 年 10 月的禁入供应商结算管理提示报告，交付 DOCX。';
  const root = resolve(import.meta.dirname, '../../../../agents/report-agent/skills');
  const skills: PrivateSkill[] = await Promise.all((await discoverReportSkillNames(root)).map(async name => {
    const s = await inspectSkillPackage(resolve(root, name));
    return { id: `discovered:${name}`, name, description: s.description, instructions: s.instructions,
      ownerUserId: 'verification', version: 1, sourceKind: 'package', contentHash: s.packageHash, updatedAt: 1,
      executionEntrypoints: await readSkillExecutionManifest(s.root), agentLoop: s.agentLoop, package: { root: s.root, entrypointPath: s.entrypointPath, packageHash: s.packageHash,
        fileCount: s.fileCount, totalBytes: s.totalBytes } };
  }));
  const taskIntent = { schema: 'agentloop.conversationTaskIntent/v1', operation: 'create_artifact', requiresExecution: true,
    deliverables: [{ targetId: 'banned-supplier-report-5651-202610', purpose: '账套 5651 在 2026 年 10 月的禁入供应商结算管理提示报告',
      expectedArtifactCount: 1, action: 'create', kind: 'document', format: 'docx', surface: 'workspace_artifact' }] } as const;
  const resolution: ConversationTurnResolution = { schema: 'agentloop.conversationTurnResolution/v3', mode: 'execute',
    relation: 'new_goal',  effectiveGoal: goal, taskIntent, evidenceStrategy: evidenceDemand, evidenceDemand,
    inputs: [], userConstraints: ['账套代码为 5651', '业务期间为 2026 年 10 月', '交付格式为 DOCX'],
    memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [], source: 'model' };
  const understanding = understandTask({ objective: goal, resolvedTaskIntent: taskIntent,
    userConstraints: resolution.userConstraints, evidenceDemand });
  const canonicalState = createCanonicalRunState({ runId, userInput: goal, understanding, turnResolution: resolution, now: 1 });
  const availableSkills = selectPlanningSkills(skills, understanding, []);
  const availableTools = reportPlanningTools();
  const task: TaskSpec = { runId, canonicalState, availableSkills, availableTools,
    availableToolNames: availableTools.map(tool => tool.name), selectedSkillRoles: selectPlanningSkillRoles(skills, understanding, []).map(item => item.selection),
    availableCapabilities: [...planningCapabilitiesFromTools(availableTools), ...planningCapabilitiesFromSkills(availableSkills)] };
  return { ...task, planningExtensionContexts: [reportPlanningExtensionContext(availableSkills)] };
}
