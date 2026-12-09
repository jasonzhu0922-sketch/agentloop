import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ModelPlanner, appendDynamicPromptSection, readSkillExecutionManifest, skillActionToolName } from '@zhujun/agentloop';
import { buildReportPlanSeed, preservePlanningCandidateScope, reportPlanningExtensionContext, REPORT_RESOLVER_PLANNING_GUIDANCE } from './src/report-planning-context.ts';
import { discoverReportSkillNames, localExtensionSkills } from './src/skill-catalog.ts';
import { reportSystemPrompt } from './src/report-system-prompt.mjs';

// This entry imports domain contributions only. The platform creates the sole RunService.
export function reportPlanningInvocation(invocation) {
  // Resolver calls happen in the planning phase too. The formal Planner has
  // its own PlanDraft contract and must not receive Resolver-only fields such
  // as sourceBinding or operation.
  if (invocation.phase !== 'planning' || invocation.plannerRequest === true) return invocation;
  const next = appendDynamicPromptSection(invocation.systemPrompt, invocation.systemPromptSections,
    'report-agent.planning-guidance', REPORT_RESOLVER_PLANNING_GUIDANCE);
  return { ...invocation, systemPrompt: next.content,
    ...(next.promptSections ? { systemPromptSections: next.promptSections } : {}) };
}
export function wrapReportModel(model) {
  const wrapped = { ...model, complete: (invocation, signal) => model.complete(reportPlanningInvocation(invocation), signal) };
  if (model.estimateInputTokens) wrapped.estimateInputTokens = invocation => model.estimateInputTokens(reportPlanningInvocation(invocation));
  if (model.requestLogContext) wrapped.requestLogContext = (invocation, stream) => model.requestLogContext(reportPlanningInvocation(invocation), stream);
  if (model.streamComplete) wrapped.streamComplete = (invocation, sink, signal) => model.streamComplete(reportPlanningInvocation(invocation), sink, signal);
  return wrapped;
}
export default {
  manifest: { schema: 'agentloop.agentManifest/v1', agentId: 'report-agent', displayName: 'Report Agent',
    description: '经营报告助手；按授权目录执行确定性取数与正式报告交付。', capabilities: ['document', 'python'] },
  async prepare(context) {
    const root = dirname(fileURLToPath(import.meta.url));
    const config = context.moduleConfig ?? {};
    for (const key of ['python', 'connectorConfig']) if (typeof config[key] !== 'string' || !config[key].startsWith('/')) throw new Error(`report_module_${key}_required`);
    const skillNames = await discoverReportSkillNames(join(root, 'skills'));
    let skillsService;
    let installedSkills = [];
    const actions = new Map();
    const localSkills = candidates => localExtensionSkills(skillNames, candidates);
    const permitted = async (actor, candidates) => {
      const access = await context.accessForActor(actor);
      const local = localSkills(candidates);
      const allowed = name => access.skillNames.includes('*') || access.skillNames.includes(name);
      // The directory is a source-only prerequisite, available only with a report grant.
      return local.some(skill => skill.name !== 'ledger-directory' && allowed(skill.name))
        ? local.filter(skill => skill.name === 'ledger-directory' || allowed(skill.name)) : [];
    };
    const pythonRoot = resolve(dirname(config.python), '..');
    // Kernel aliases canonicalize executables. Preserve this venv's libraries explicitly.
    const probe = spawnSync(config.python, ['-I', '-c', 'import json,sys,os; print(json.dumps({"roots":[sys.base_prefix],"paths":[p for p in sys.path if os.path.isdir(p)]}))'], { encoding: 'utf8', timeout: 10000 });
    if (probe.status !== 0) throw new Error('report_python_library_probe_failed');
    const python = JSON.parse(probe.stdout);
    return {
      skillOptions: { skillPackageRoots: skillNames.map(name => join(root, 'skills', name)) },
      selectSkills: async (_subject, candidates, actor) => permitted(actor, candidates),
      wrapModel: wrapReportModel,
      runOptions: {
        systemPrompt: reportSystemPrompt, timeZone: 'Asia/Shanghai',
        computerExecutableAliases: { python3: config.python },
        computerCommandEnvironment: { PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: [join(root, 'python'), ...python.paths].join(process.platform === 'win32' ? ';' : ':'), REPORT_AGENT_CONNECTOR_CONFIG: config.connectorConfig,
          ...(config.credentialEnvFile ? { HR_REPORT_ENV_FILE: config.credentialEnvFile } : {}) },
        computerCommandSandbox: { mode: 'required', readOnlyRoots: [join(root, 'python'), pythonRoot, ...python.roots, config.connectorConfig,
          ...(config.credentialEnvFile ? [config.credentialEnvFile] : [])] },
        plannerFactory: model => ({ plan: async (task, signal, emit) => {
          const rows = await context.state.records.find('runs', { id: task.runId });
          if (!rows[0] || !skillsService) throw new Error('report_run_identity_unavailable');
          const currentSkills = await skillsService.resolveForConversation(rows[0].owner_user_id);
          const scopedSkills = preservePlanningCandidateScope(currentSkills, task.availableSkills);
          const seed = buildReportPlanSeed(task);
          await emit?.({ type: 'planning.plan_seed.created', data: seed });
          return new ModelPlanner(model, { draftProtocol: task.canonicalState.executionProtocol?.planningDraft ?? 'v1' }).plan({ ...task,
            availableSkills: scopedSkills, planningExtensionContexts: [...(task.planningExtensionContexts ?? []), reportPlanningExtensionContext(scopedSkills, seed)] }, signal, emit);
        } }),
      },
      async startup({ skills }) {
        skillsService = skills;
        const installed = skills.discovered().filter(skill => skillNames.includes(skill.name));
        installedSkills = installed.map(skill => ({ ...skill, id: 'discovered:' + skill.name, sourceKind: 'package', package: { packageHash: skill.packageHash } }));
        if (!installed.some(skill => skill.name === 'ledger-directory')) throw new Error('report_directory_not_loaded');
        for (const skill of installedSkills) for (const executor of await readSkillExecutionManifest(skill.sourceDirectory)) {
          for (const action of executor.actions) actions.set(skillActionToolName(skill, executor.id, action.id), { skill, executorId: executor.id, actionId: action.id });
        }
      },
      async authorizeTool({ context: callContext, tool, input }) {
        const installed = installedSkills;
        const allowed = await permitted(callContext.grant.actorUserId, installed);
        const names = new Set(allowed.map(skill => skill.name));
        const deny = { decision: 'deny', code: 'REPORT_NOT_AUTHORIZED', reason: '当前报告能力未获授权或已撤销。' };
        if (!names.size || callContext.grant.skillExecutionRoots.some(skill => !names.has(skill.name))) return deny;
        const declared = actions.get(tool.name);
        if (declared && !names.has(declared.skill.name)) return deny;
        if (tool.name === 'load_skill' && [input.name, ...(input.retainSkills ?? [])].some(ref => !allowed.some(skill => skill.id === ref || skill.name === ref))) return deny;
        // Workspace helper scripts use the normal Run grant and command sandbox.
        // Declared Skill actions remain the authority for report workflow evidence.
        return { decision: 'allow' };
      },
    };
  },
};
