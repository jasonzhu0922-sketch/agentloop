import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const root = new URL('../data-agent-context-corpus-20261210/', import.meta.url);
const traceRoot = new URL('../data-agent-context-trace-20261210/', import.meta.url);
const liveRoot = new URL('./live-binding-current/', import.meta.url);
const digest = value => createHash('sha256').update(value).digest('hex');
const corpus = JSON.parse(await readFile(new URL('summary.json', root), 'utf8'));
const traceIds = [
  'a6eb4e82-45e9-493c-9b24-44dfc1dafb70',
  'c14ccb69-7ff2-4add-8760-32bdce4c6a66',
];
const traces = [];
for (const runId of traceIds) {
  const rows = JSON.parse(await readFile(new URL(`${runId}/request-metrics.json`, traceRoot), 'utf8'));
  traces.push({
    runId,
    requestCount: rows.length,
    maxInputTokens: Math.max(...rows.map(row => row.input_tokens ?? 0)),
    maxExecution: Object.fromEntries(['runtime_characters', 'tool_schema_characters', 'historical_tool_characters'].map(key => [key,
      Math.max(...rows.filter(row => row.phase === 'execution').map(row => Number(row[key]) || 0))])),
    recoveryRequests: rows.filter(row => row.purpose === 'recovery_planning').map(row => ({
      runtimeCharacters: Number(row.runtime_characters),
      schemaCharacters: Number(row.tool_schema_characters),
      inputTokens: Number(row.input_tokens),
    })),
  });
}
const live = JSON.parse(await readFile(new URL('summary.json', liveRoot), 'utf8'));
const planBinding = JSON.parse(await readFile(new URL('plan-binding-summary.json', import.meta.url), 'utf8'));
const liveRequests = live.requestComposition.map((request, index) => {
  const system = request.systemSections ?? [];
  const runtime = request.runtimeSections ?? [];
  const allHashes = [...system, ...runtime].map(section => section.sha256);
  return {
    request: index + 1,
    phase: request.phase,
    systemCharacters: request.systemCharacters,
    runtimeCharacters: request.runtimeCharacters,
    toolCount: request.tools.length,
    toolNames: request.tools.map(tool => tool.name),
    toolDefinitionCharactersByName: Object.fromEntries(request.tools.map(tool => [tool.name,
      tool.descriptionCharacters + tool.schemaCharacters])),
    schemaCharacters: request.tools.reduce((sum, tool) => sum + tool.schemaCharacters, 0),
    systemSections: system.map(({ key, stability, characters, sha256 }) => ({ key, stability, characters, sha256 })),
    runtimeSections: runtime.map(({ key, stability, characters, sha256 }) => ({ key, stability, characters, sha256 })),
    messages: request.messages.map(({ role, characters, hasToolCalls }) => ({ role, characters, hasToolCalls })),
    repeatedSectionBytesWithinRequest: allHashes.length - new Set(allHashes).size,
  };
});
const capabilityCandidateNames = new Set([
  // workspace_file_read
  'computer_list_directory', 'computer_find_files', 'computer_search_text', 'computer_read_file',
  // workspace_artifact_write
  'computer_write_file', 'computer_patch_file', 'computer_run_command', 'convert_artifact',
  // Artifact verification and target publication for this sample's declared file output.
  'verify_artifact_acceptance', 'register_artifacts',
  // Keep the ordinary user clarification control available.
  'request_human_loop',
]);
const capabilityCandidate = liveRequests.filter(request => request.phase === 'execution').map(request => {
  const names = new Set([...capabilityCandidateNames,
    ...(request.toolNames.includes('submit_step_candidate') ? ['submit_step_candidate'] : [])]);
  const selected = request.toolNames.filter(name => names.has(name));
  const sizes = request.toolDefinitionCharactersByName;
  return {
    request: request.request,
    currentToolCount: request.toolCount,
    candidateToolCount: selected.length,
    omittedToolNames: request.toolNames.filter(name => !names.has(name)),
    currentDescriptionAndSchemaCharacters: request.toolNames.reduce((sum, name) => sum + (sizes[name] ?? 0), 0),
    candidateDescriptionAndSchemaCharacters: selected.reduce((sum, name) => sum + (sizes[name] ?? 0), 0),
    preservesObservedToolCalls: planBinding.observedToolNames.every(name => selected.includes(name)),
  };
});
const dataAgent = corpus.groups['data-agent'];
const components = dataAgent.executionCharactersSum;
const componentTotal = Object.values(components).reduce((a, b) => a + b, 0);
const output = {
  schema: 'agentloop.contextToolP0Inventory/v1',
  evidenceBoundary: {
    persistedCorpus: 'Completed-only observational corpus saved 2026-12-10; not an A/B or quality sample.',
    currentLiveRun: 'Isolated synthetic workspace and real model; section content, tool descriptions and tool arguments were not saved in this report. Lengths, names, stability, hashes and message roles only.',
    repeatedContent: 'Hash equality establishes exact bytes only. Semantic duplication remains unknown without a typed source identity and need/provision relation.',
  },
  corpus: {
    runs: corpus.runs,
    requests: corpus.requests,
    usageCoverage: Object.values(corpus.groups).reduce((a, group) => a + group.usageCoverage, 0),
    executionCompositionCoverage: Object.values(corpus.groups).reduce((a, group) => a + group.compositionCoverage, 0),
    executionRequests: Object.values(corpus.groups).reduce((a, group) => a + group.executionRequests, 0),
    dataAgentExecution: {
      completedRuns: dataAgent.selectedCompletedRuns,
      requests: dataAgent.requests,
      executionRequests: dataAgent.executionRequests,
      executionInputTokenQuantiles: dataAgent.executionInputTokens,
      peakInputTokenPerRun: dataAgent.executionPeakInputPerRun,
      executionCharacterTotals: components,
      executionCharacterSharesPercent: Object.fromEntries(Object.entries(components).map(([key, value]) => [key, Number((100 * value / componentTotal).toFixed(1))])),
      lastHistoryCharacterQuantiles: dataAgent.lastExecutionHistoryCharacters,
      exactSelectedSemanticDefinitionCopies: dataAgent.selectedDefinitionExactCopiesFromPriorDiscovery,
      selectedSemanticDefinitions: dataAgent.selectedDefinitions,
      runsWithSelectedSemanticDefinitionCopies: dataAgent.runsWithSelectedDefinitionCopies,
      nativeHistoryDropsWithoutTotalRequestDrop: dataAgent.nativeDropButTotalDoesNotFall,
      sameStepNativeHistoryDrops: dataAgent.nativeBodyDropTransitions,
    },
  },
  persistedTraces: traces,
  currentLiveRun: {
    status: live.status,
    passed: live.passed,
    firstDecisionPassed: live.firstDecisionPassed,
    requestCount: live.requests,
    rejectionCount: live.rejections.length,
    finalArtifactRegisteredAndMatched: live.artifacts.length === 1 && live.artifacts[0].registered && live.artifacts[0].matches,
    searchCalls: live.searchCalls.length,
    toolSurfaceShadows: (live.toolSurfaceShadows ?? []).map(shadow => ({
      step: shadow.step,
      nextAction: shadow.nextAction,
      applied: shadow.applied,
      basis: shadow.basis,
      modelVisibleToolCount: shadow.modelVisibleToolCount,
      modelVisibleDefinitionCharacters: shadow.modelVisibleDefinitionCharacters,
      preferredSubsetToolCount: shadow.preferredSubsetToolCount,
      preferredSubsetDefinitionCharacters: shadow.preferredSubsetDefinitionCharacters,
      deprioritizedAvailableToolCount: shadow.deprioritizedAvailableToolCount,
      deprioritizedAvailableDefinitionCharacters: shadow.deprioritizedAvailableDefinitionCharacters,
    })),
    planBinding: planBinding.steps,
    observedToolNames: planBinding.observedToolNames,
    capabilityCandidate: {
      basis: 'Manual sample-only projection from workspace_file_read, workspace_artifact_write, artifact_acceptance, target publication and HIL controls. Not a generic policy and not applied.',
      requests: capabilityCandidate,
    },
    usage: live.usage,
    requests: liveRequests,
  },
};
await writeFile(new URL('baseline.json', import.meta.url), JSON.stringify(output, null, 2) + '\n');
console.log(JSON.stringify({
  corpus: { runs: output.corpus.runs, requests: output.corpus.requests, usageCoverage: output.corpus.usageCoverage,
    executionRequests: output.corpus.executionRequests, executionCompositionCoverage: output.corpus.executionCompositionCoverage },
  dataAgentCharacterSharesPercent: output.corpus.dataAgentExecution.executionCharacterSharesPercent,
  currentRun: { passed: live.passed, firstDecisionPassed: live.firstDecisionPassed, requests: live.requests,
    rejectionCount: live.rejections.length, finalArtifactRegisteredAndMatched: output.currentLiveRun.finalArtifactRegisteredAndMatched },
}));
