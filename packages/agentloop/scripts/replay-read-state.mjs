import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { deriveSkillLifecycle } from '../src/runtime/skill-activation.ts';
import { createHash } from 'node:crypto';
import { ContextAssembler } from '../src/runtime/context-assembler.ts';
import { reconstructRecoveryTranscript } from '../src/runtime/recovery-transcript.ts';
import { deriveJsonReadSelections } from '../src/runtime/json-read-state.ts';
import { committedDecisionRecords } from '../src/runtime/committed-decision-records.ts';

// Offline, read-only. Source values, selector names, user text and private
// reasoning never enter the report. No provider call or effect is replayed.
const [archive, stepId, output, baselinePackage] = process.argv.slice(2);
if (!archive || !stepId || !output) throw Error('Usage: node replay-read-state.mjs <events.json> <step-id> <output.json>');
const parsed = JSON.parse(await fs.readFile(archive, 'utf8'));
const events = (Array.isArray(parsed) ? parsed : parsed.events).map(event => ({ ...event,
  data: event.data ?? JSON.parse(event.payload_json) }));
const started = events.find(event => event.type === 'run.started');
const runId = started.data.runId;
const userInput = events.find(event => event.type === 'plan.admitted')?.data.goal ?? 'Consume exact authorized evidence and retain unresolved conditions.';
const digest = text => createHash('sha256').update(text).digest('hex');
const requests = events.filter(event => event.type === 'model.request.started' && event.data.phase === 'execution' && event.data.step >= 4 && event.data.step <= 11);
const samples = [];
const BaselineAssembler = baselinePackage ? (await import(pathToFileURL(join(baselinePackage, 'dist/runtime/context-assembler.js')).href)).ContextAssembler : undefined;

for (const request of requests) {
  const past = events.filter(event => event.seq < request.seq);
  const transcript = reconstructRecoveryTranscript({ userInput, stepId, events: past });
  const reads = deriveJsonReadSelections(committedDecisionRecords(transcript.workProductEvents ?? []).observations);
  const activations = past.filter(event => event.type === 'skill.activated' && event.data.stepId === stepId).map(event => event.data);
  const installed = activations.map(a => ({ id: a.skillId, name: a.name, contentHash: a.contentHash, package: { packageHash: a.packageHash } }));
  const activation = activations.at(-1);
  const lifecycle = activation ? deriveSkillLifecycle(past, installed, { actorUserId: activation.actorUserId, runId,
    planId: activation.planId, stepId, allowedSkillIds: new Set(installed.map(skill => skill.id)) }) : { instructions: [], reloadRequired: [] };
  const views = [];
  for (const enabled of [false, true, ...(BaselineAssembler ? ["installed_baseline"] : [])]) {
    const model = { limits: { contextWindowTokens: 1_000_000, maxOutputTokens: 4096 }, complete: async () => { throw Error('Offline only'); } };
    const Assembler = enabled === "installed_baseline" ? BaselineAssembler : ContextAssembler;
    const assembler = new Assembler({ runId, systemPrompt: 'Use exact authorized evidence and preserve unresolved criteria.', model,
      policy: { jsonReadState: enabled === true }, currentSkillInstructions: () => lifecycle.instructions, currentSkillReloads: () => lifecycle.reloadRequired, runtimeContext: { phase: 'execution', content: 'Offline reconstruction; original provider input is unavailable.' },
      decisionEvents: () => transcript.workProductEvents ?? [] });
    const projection = await assembler.assemble(transcript.messages, []);
    views.push({ enabled, runtimeCharacters: projection.runtimeContext.content.length,
      providerMessageCharacters: JSON.stringify(projection.messages).length, messageCount: projection.messages.length,
      protectedSkillCharacters: lifecycle.instructions.reduce((n, skill) => n + skill.body.length, 0),
      frontierCharacters: enabled === true ? JSON.stringify(assembler.decisionWorkingSet?.jsonReadState ?? []).length : 0 });
  }
  samples.push({ step: request.data.step, beforeSeq: request.seq, reconstructedNotOriginalWire: true, views,
    frontier: reads.selections.map(selection => ({ pointerSha256: digest(selection.sourcePointer), found: selection.found,
      status: selection.status, sourceComplete: selection.sourceComplete, valuesComplete: selection.valuesComplete,
      itemRange: selection.itemRange, propertyRange: selection.propertyRange, totalItems: selection.totalItems,
      hasContinuation: selection.nextRead !== null, repeatedWithoutNewContent: selection.repeatedWithoutNewContent,
      sourceVersionStatus: selection.sourceVersionStatus })) });
}
const completions = events.filter(event => event.type === 'model.request.completed');
const totals = ['inputTokens','outputTokens','cacheReadInputTokens','inputTokensNoCache'].reduce((sum,key) => {
  sum[key] = completions.reduce((n,event) => n + (event.data.usage?.[key] ?? 0), 0); return sum;
},{});
const terminal = events.findLast(event => ['run.failed','run.completed','run.cancelled'].includes(event.type));
await fs.writeFile(output, JSON.stringify({ schema: 'agentloop.readStateReplay/v1', offline: true,
  originalWireAvailable: false, sourceValuesAndNamesIncluded: false, modelExecutionPerformed: false,
  eventCount: events.length, terminal: terminal && { seq: terminal.seq, type: terminal.type, code: terminal.data.code },
  originalRun: { modelRequests: events.filter(event => event.type === 'model.request.started').length,
    completedModelRequests: completions.length, usageCoverage: completions.filter(event => event.data.usage).length,
    usage: totals, elapsedMs: terminal && started.created_at ? Number(terminal.created_at)-Number(started.created_at) : undefined },
  samples }, null, 2));
console.log(JSON.stringify({ samples: samples.length, terminal: terminal?.type, output }));
