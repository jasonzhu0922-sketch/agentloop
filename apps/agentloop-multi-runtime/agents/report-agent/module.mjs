import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { reportPlanningExtensionContext, REPORT_RESOLVER_PLANNING_GUIDANCE } from './src/report-planning-context.ts';
import { discoverReportSkillNames } from './src/skill-catalog.ts';
import { emptyReportSources, reportContinuation, requiredReportInput, reportDeliverySet } from "./src/report-continuation.mjs";
import { reportSystemPrompt } from './src/report-system-prompt.mjs';

// Domain knowledge and packages only; the Host owns models, planning and authorization.
export default {
  manifest: { schema: 'agentloop.agentManifest/v1', agentId: 'report-agent', displayName: 'Report Agent',
    description: '经营报告助手；按授权目录执行确定性取数与正式报告交付。', capabilities: ['document', 'python'] },
  async prepare(context) {
    const root = dirname(fileURLToPath(import.meta.url));
    const config = context.moduleConfig ?? {};
    if (typeof config.python !== 'string' || !config.python.startsWith('/')) throw new Error('report_module_python_required');
    const prepared = context.preparedSkills;
    const skillNames = prepared ? prepared.filter(skill => skill.origin === 'agent').map(skill => skill.name) : await discoverReportSkillNames(join(root, 'skills'));
    const skillRoot = name => prepared ? prepared.find(skill => skill.name === name)?.packageRoot : join(root, 'skills', name);
    const kernelSkillNames = config.kernelSkillNames ?? [];
    if (!Array.isArray(kernelSkillNames) || kernelSkillNames.some(name => typeof name !== 'string' || !name)) throw new Error('report_kernel_skill_selection_invalid');
    const pythonRoot = resolve(dirname(config.python), '..');
    // Kernel aliases canonicalize executables. Preserve this venv's libraries explicitly.
    const probe = spawnSync(config.python, ['-I', '-c', 'import json,sys,os; print(json.dumps({"roots":[sys.base_prefix],"paths":[p for p in sys.path if os.path.isdir(p)]}))'], { encoding: 'utf8', timeout: 10000 });
    if (probe.status !== 0) throw new Error('report_python_library_probe_failed');
    const python = JSON.parse(probe.stdout);
    return {
      ...(prepared ? {} : { skillOptions: { skillPackageRoots: skillNames.map(name => skillRoot(name)) } }),
      skillSelection: [...skillNames.map(name => ({ name, origin: 'agent', invocationMode: 'named-actions' })), ...(prepared ? prepared.filter(skill => skill.origin !== 'agent').map(skill => ({ name: skill.name, origin: skill.origin })) : kernelSkillNames.map(name => ({ name, origin: 'kernel' })))],
      planningKnowledge: { name: 'report-agent', forSkills: reportPlanningExtensionContext, resolverGuidance: REPORT_RESOLVER_PLANNING_GUIDANCE },
      runOptions: {
        skillActionContinuation: Object.assign((input) => reportContinuation(input), {
          assessmentResult: ({ skillName, executorId, actionId }) => {
            if (executorId === "report" && ["generate", "prepare-inputs"].includes(actionId) &&
                ["banned-supplier-report", "prepay-overdue-report"].includes(skillName)) {
              return { kind: "result", selections: [{ role: "value", pointer: "/stdout", encoding: "json-string", select: "" }] };
            }
          },
          noMatch: async input => {
            if (skillNames.includes(input.skillName) && await emptyReportSources(input))
              return { packageRoot: skillRoot(input.skillName) };
          },
          deliverySet: input => {
            const members = reportDeliverySet(input);
            if (members && skillNames.includes(input.skillName))
              return { packageRoot: skillRoot(input.skillName), outputId: "report", members };
          },
          requiredInput: input => {
            const parameter = requiredReportInput(input);
            return parameter && skillNames.includes(input.skillName)
              ? { parameter, packageRoot: skillRoot(input.skillName), inputSha256: JSON.parse(input.stdout).inputSha256 } : undefined;
          },
        }),
        systemPrompt: reportSystemPrompt, timeZone: 'Asia/Shanghai',
        computerExecutableAliases: { python3: config.python },
        computerCommandEnvironment: { PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: [join(root, 'python'), ...python.paths].join(process.platform === 'win32' ? ';' : ':') },
        computerCommandSandbox: { mode: 'required', readOnlyRoots: [join(root, 'python'), pythonRoot, ...python.roots] },
      },
    };
  },
};
