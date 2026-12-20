const components = ['systemPrompt', 'toolSchemas', 'runtimeContext', 'userMessages', 'assistantText', 'assistantReasoning', 'assistantToolArguments', 'skillResults', 'otherToolResults'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 160 ? value : 'unknown';
const metric = () => ({ observations: 0 });
const observe = (target, value) => {
  if (count(value) === undefined) return;
  if (!target.observations) target.first = value;
  target.observations++; target.last = value; target.max = Math.max(target.max ?? value, value);
};
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : undefined;
const observePresentation = (group, data) => {
  const attempts = data.promptDiagnostics?.attempts;
  for (const attempt of Array.isArray(attempts) ? attempts : []) {
    const presentation = attempt?.contextPresentation;
    if (presentation?.schema !== 'agentloop.contextPresentation/v1') continue;
    group.presentationAttempts++;
    if (presentation.wireVerified === true) group.wireVerifiedAttempts++;
    const wire = presentation.wireComposition;
    if (wire) {
      group.wireCompositionAttempts++;
      observe(group.wireToolCount, wire.toolCount);
      for (const key of ['instructions', 'input', 'messages', 'tools']) {
        for (const unit of ['characters', 'bytes', 'estimatedTokens']) observe(group.wireComponents[key][unit], wire[key]?.[unit]);
      }
    }
    const inputs = presentation.inputMeasurements;
    if (inputs?.coverage !== 'local_phase_assemblies_only') continue;
    group.inputMeasurementAttempts++;
    observe(group.omittedInputSections, inputs.omittedSections);
    for (const section of Array.isArray(inputs.sections) ? inputs.sections.slice(0, 8) : []) {
      if (!hash(section?.sectionKey)) continue;
      observe(group.omittedInputFields, section.omittedFields);
      for (const field of Array.isArray(section.fields) ? section.fields.slice(0, 64) : []) {
        if (!hash(field?.fieldKey)) continue;
        let entry = group.inputFields.find(entry => entry.sectionKey === section.sectionKey && entry.fieldKey === field.fieldKey);
        if (!entry) {
          if (group.inputFields.length >= 256) { group.unaggregatedFieldObservations++; continue; }
          entry = { sectionKey: section.sectionKey, fieldKey: field.fieldKey, observations: 0,
            characters: metric(), bytes: metric(), estimatedTokens: metric(), provision: {} };
          group.inputFields.push(entry);
        }
        entry.observations++;
        for (const unit of ['characters', 'bytes', 'estimatedTokens']) observe(entry[unit], field.selectedValue?.[unit]);
        if (['matching', 'missing', 'inapplicable', 'unmatched', 'unknown'].includes(field.provision)) {
          entry.provision[field.provision] = (entry.provision[field.provision] ?? 0) + 1;
        }
      }
    }
  }
};

/** Metadata-only derived report. No prompt parsing, new request identity or lifecycle decision. */
export function summarizeContextComposition(events) {
  const groups = new Map(), requests = new Map();
  for (const event of events) {
    if (!['model.request.started', 'model.request.completed', 'model.request.failed'].includes(event.type)) continue;
    const data = event.data ?? {}, request = data.request ?? {};
    const scope = { runId: label(event.runId ?? data.runId), model: label(request.model), phase: label(request.phase ?? data.phase),
      purpose: label(data.purpose), layout: label(request.promptLayout) };
    const key = JSON.stringify(scope);
    if (!groups.has(key)) groups.set(key, { ...scope, startedEvents: 0, completedEvents: 0, failedEvents: 0,
      compositionEvents: 0, startsWithoutUsableIdentity: 0, matchedCompletedRequests: 0, matchedFailedRequests: 0,
      ambiguousRequestIdentities: 0, unmatchedRequestIdentities: 0,
      presentationAttempts: 0, wireVerifiedAttempts: 0, wireCompositionAttempts: 0, inputMeasurementAttempts: 0,
      wireToolCount: metric(), wireComponents: Object.fromEntries(['instructions', 'input', 'messages', 'tools']
        .map(key => [key, Object.fromEntries(['characters', 'bytes', 'estimatedTokens'].map(unit => [unit, metric()]))])),
      inputFields: [], omittedInputSections: metric(), omittedInputFields: metric(), unaggregatedFieldObservations: 0,
      components: Object.fromEntries(components.map(name => [name, metric()])),
      componentEstimatedTokens: Object.fromEntries(components.map(name => [name, metric()])), toolCount: metric(),
      providerUsage: Object.fromEntries(['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'inputTokensNoCache']
        .map(name => [name, { observations: 0 }])), durationMs: metric(),
      residentHistoryReadCount: metric(), exactNativeBodyOverlapCharacters: metric(), skillInstructionCharacters: metric() });
    const group = groups.get(key);
    if (event.type === 'model.request.started') {
      group.startedEvents++;
      if (data.contextComposition?.schema === 'agentloop.modelContextComposition/v1') {
        group.compositionEvents++;
        for (const component of components) {
          observe(group.components[component], data.contextComposition.componentCharacters?.[component]);
          observe(group.componentEstimatedTokens[component], data.contextComposition.componentEstimatedTokens?.[component]);
        }
        observe(group.toolCount, data.contextComposition.componentReferences?.toolSchemas);
        const diagnostics = data.contextComposition.decisionContextDiagnostics;
        observe(group.residentHistoryReadCount, diagnostics?.residentHistoryReadCount);
        observe(group.exactNativeBodyOverlapCharacters, diagnostics?.exactNativeBodyOverlap?.characters);
        observe(group.skillInstructionCharacters, data.contextComposition.skillInstructionDiagnostics?.characters);
      }
    } else if (event.type === 'model.request.completed') {
      group.completedEvents++;
      observe(group.durationMs, data.durationMs);
      for (const [key, metric] of Object.entries(group.providerUsage)) {
        const value = count(data.usage?.[key]);
        if (value === undefined || key === 'cacheReadInputTokens' && data.cacheUsageReporting !== 'reported') continue;
        metric.observations++; metric.sum = (metric.sum ?? 0) + value;
      }
    }
    else group.failedEvents++;
    if (event.type !== 'model.request.started') observePresentation(group, data);
    const requestId = label(data.requestId);
    if (requestId === 'unknown' || scope.runId === 'unknown') {
      if (event.type === 'model.request.started') group.startsWithoutUsableIdentity++;
      continue;
    }
    const identity = JSON.stringify([scope.runId, requestId]);
    if (!requests.has(identity)) requests.set(identity, { starts: [], finishes: [], groups: new Set() });
    const record = requests.get(identity); record.groups.add(key);
    (event.type === 'model.request.started' ? record.starts : record.finishes).push({ group, type: event.type });
  }
  for (const record of requests.values()) {
    if (record.starts.length === 1 && record.finishes.length === 1 && record.groups.size === 1) {
      const start = record.starts[0], finish = record.finishes[0];
      if (finish.type === 'model.request.completed') start.group.matchedCompletedRequests++;
      else start.group.matchedFailedRequests++;
    } else {
      const ambiguous = record.starts.length > 1 || record.finishes.length > 1 || record.groups.size > 1;
      for (const key of record.groups) groups.get(key)[ambiguous ? 'ambiguousRequestIdentities' : 'unmatchedRequestIdentities']++;
    }
  }
  return { schema: 'agentloop.contextCompositionSummary/v1', groups: [...groups.values()],
    boundaries: [
      'Uses existing runId/requestId and typed contextComposition metadata; absent or ambiguous identities remain unmatched.',
      'First/last follow supplied event order. Component lengths are characters, not provider tokens or bytes; no semantic relevance or authorization is inferred.',
      'Overlap, resident-read and Skill figures are diagnostic subcomponents/snapshots, never added to component totals or counted as new read operations.',
      'Response completion is distinct from HTTP attempted/received and formal checkpoint commit; those boundaries remain unknown unless separately observed.',
      'Missing metrics remain unobserved, including Runtime CPU/storage and precise source-range coverage. No release or deletion decision is made.',
      'Wire composition counts final SDK attempts before HTTP dispatch, including retries; it is separate from invocation components and provider usage.',
      'Input fields are bounded, hashed phase-assembly measurements before shared encoding; they are non-additive and prove neither relevance nor exact wire ranges. Old/proxied mappings remain unknown.',
    ] };
}
