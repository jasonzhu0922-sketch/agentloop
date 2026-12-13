// Read-only replay of the retained synthetic failure, with no model or Tool.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { AppDatabase } from '../../packages/agentloop/src/storage/database.ts';
import { RunService } from '../../packages/agentloop/src/runtime/run-service.ts';
import { SkillService } from '../../packages/agentloop/src/skills/skill-service.ts';
import { renderPromptBlocks } from '../../packages/agentloop/src/runtime/prompt-sections.ts';
import { encodeOpenAICompatiblePrompt } from '../../packages/agentloop/src/runtime/prompt-protocol.ts';
import { prepareContextPresentation } from '../../packages/agentloop/src/runtime/context-presentation.ts';
const directory = fileURLToPath(new URL('./progressive-recovery-current-contract/', import.meta.url));
const prior = JSON.parse(await readFile(directory + '/results.json', 'utf8'));
const db = new AppDatabase(directory + '/runtime.sqlite');
try {
  await mkdir(directory + '/failure-replay', { recursive: true });
  const service = new RunService({ database: db, skills: new SkillService(db), workspaceRoot: directory + '/failure-replay',
    modelFactory: () => ({ complete: async () => { throw Error('No model call permitted'); } }) });
  const before = await service.get('isolated-verification-owner', prior.runId);
  // Exercise the owning report producer, not a prompt rebuilt by this script.
  const context = await service.latestFailureReportContext(prior.runId);
  const system = renderPromptBlocks([{ key: 'rules', stability: 'stable', content: 'Report recorded outcomes; a failed Run remains failed.' }]);
  const checks = [];
  for (const layout of ['stable-prefix-v1', 'history-prefix-v1']) {
    const invocation = { runId: prior.runId, phase: 'execution', systemPrompt: system.content, systemPromptSections: system.promptSections,
      runtimeContext: { id: 'failure-replay', ...context.runtimeContext }, messages: context.messages, tools: [] };
    const encoded = encodeOpenAICompatiblePrompt(invocation, 'system', layout);
    const diagnostic = prepareContextPresentation(invocation, encoded).verify({ messages: encoded.messages, tools: [] }, 'chat-completions');
    if (!diagnostic.wireVerified || diagnostic.stageRequirements.counts.unsatisfied) throw Error('Failure-report input not satisfied');
    checks.push({ layout, wireVerified: diagnostic.wireVerified, stageRequirements: diagnostic.stageRequirements });
  }
  const after = await service.get('isolated-verification-owner', prior.runId);
  if (before.status !== 'failed' || after.status !== before.status) throw Error('Failure status changed');
  await writeFile(new URL('./failure-report-replay.json', import.meta.url), JSON.stringify({
    schema: 'agentloop.failureContextReplay/v1', runId: prior.runId, originalStatus: before.status, finalStatus: after.status,
    boundary: 'Offline retained synthetic Run; no model call, business action or recovery.', checks,
  }, null, 2) + '\n');
  console.log(JSON.stringify(checks.map(c => ({ layout: c.layout, wireVerified: c.wireVerified, counts: c.stageRequirements.counts }))));
} finally { await db.close(); }
