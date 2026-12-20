import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
const roots = process.argv.slice(2).map(path => resolve(path));
if (!roots.length) throw Error('Pass experiment directories');
const quantile = (values, q) => values.length ? [...values].sort((a,b) => a-b)[Math.ceil(values.length*q)-1] : null;
const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
const count = (object, key) => { object[key] = (object[key] ?? 0) + 1; };
for (const root of roots) {
  const reports = [];
  const phaseGroups = new Map();
  for (const name of (await readdir(join(root, 'live'))).sort()) {
    const directory = join(root, 'live', name);
    let report, events;
    try { report = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8')); } catch { continue; }
    try { events = JSON.parse(await readFile(join(directory, 'events.json'), 'utf8')); } catch { events = []; }
    const completed = events.filter(event => event.type === 'model.request.completed');
    report.outputTokens = completed.reduce((total, event) => total + (event.data.usage?.outputTokens ?? 0), 0);
    report.resolverRejections = events.filter(event => event.type === 'conversation.turn.resolution_rejected').length;
    report.deliveryRejections = events.filter(event => /candidate.rejected|candidate.control_rejected|assessment.validation.rejected/.test(event.type)).length;
    const firstResolution = events.find(event => event.type === 'conversation.turn.resolved');
    report.firstResolverGoalContainsCurrentDestination = report.scenario === 'route' && firstResolution
      ? String(firstResolution.data.effectiveGoal).includes('乌鲁木齐') : undefined;
    const firstCall = events.flatMap(event => event.type === 'assistant.committed' ? event.data.toolCalls ?? [] : [])[0];
    report.firstToolCallCompleted = firstCall ? events.some(event => event.type === 'tool.completed' && event.data.toolCallId === firstCall.id) : undefined;
    report.uncachedCoveredInput = (report.coveredInputTokens ?? 0) - (report.cacheReadTokens ?? 0);
    reports.push(report);
    for (const event of events.filter(event => event.type === 'model.request.completed' || event.type === 'model.request.failed')) {
      const key = JSON.stringify([report.variant, event.data.phase ?? event.data.request?.phase ?? 'unknown']);
      const phase = phaseGroups.get(key) ?? { variant: report.variant, phase: JSON.parse(key)[1], completed: 0, failed: 0,
        attempts: 0, attemptsWithUsage: 0, attemptsWithCacheRead: 0, explicitZero: 0, inputTokensObserved: 0,
        coveredInputTokens: 0, cacheReadInputTokens: 0, uncachedInputTokens: 0, toolChanges: {}, componentChanges: {},
        firstVisibleMs: [], durationMs: [], diagnosticMs: [], diagnosticBytes: [] };
      if (event.type === 'model.request.completed') phase.completed++; else phase.failed++;
      if (typeof event.data.timeToFirstVisibleOutputMs === 'number') phase.firstVisibleMs.push(event.data.timeToFirstVisibleOutputMs);
      if (typeof event.data.durationMs === 'number') phase.durationMs.push(event.data.durationMs);
      for (const attempt of event.data.promptDiagnostics?.attempts ?? []) {
        phase.attempts++;
        const total = attempt.usage?.inputTokens;
        const read = attempt.cacheUsageReporting === 'reported' ? attempt.cacheReadInputTokens : undefined;
        if (typeof total === 'number') { phase.attemptsWithUsage++; phase.inputTokensObserved += total; }
        if (typeof total === 'number' && typeof read === 'number' && total >= read) {
          phase.attemptsWithCacheRead++; phase.coveredInputTokens += total; phase.cacheReadInputTokens += read;
          phase.uncachedInputTokens += total-read; if (read === 0) phase.explicitZero++;
        }
        count(phase.toolChanges, attempt.toolCatalog?.comparison ?? 'unknown');
        for (const component of attempt.changedComponents ?? []) count(phase.componentChanges, component);
        if (typeof attempt.diagnosticDurationMs === 'number') phase.diagnosticMs.push(attempt.diagnosticDurationMs);
        phase.diagnosticBytes.push(Buffer.byteLength(JSON.stringify(attempt)));
      }
      phaseGroups.set(key, phase);
    }
  }
  const variants = [...new Set(reports.map(report => report.variant))];
  const scenarios = [...new Set(reports.map(report => report.scenario))];
  const groups = [];
  for (const scenario of scenarios) for (const variant of variants) {
    const all = reports.filter(row => row.scenario === scenario && row.variant === variant);
    const successful = all.filter(row => row.businessPassed);
    groups.push({ scenario, variant, runs: all.length, delivered: successful.length,
      failed: all.filter(row => row.status === 'failed').length, pending: all.filter(row => row.status === 'running').length,
      modelRequests: sum(all,'modelRequests'), completedRequests: sum(all,'completedRequests'), failedRequests: sum(all,'failedRequests'),
      inputTokens: sum(all,'inputTokens'), outputTokens: sum(all,'outputTokens'), cacheReadTokens: sum(all,'cacheReadTokens'),
      coveredInputTokens: sum(all,'coveredInputTokens'), uncachedCoveredInput: sum(all,'uncachedCoveredInput'),
      usageCoverageAllStarted: sum(all,'modelRequests') ? sum(all,'cacheUsageCovered')/sum(all,'modelRequests') : null,
      successfulMeanUncachedInput: successful.length ? sum(successful,'uncachedCoveredInput')/successful.length : null,
      p50DurationMs: quantile(all.map(row => row.durationMs),.5), p95DurationMs: quantile(all.map(row => row.durationMs),.95),
      successfulP50DurationMs: quantile(successful.map(row => row.durationMs),.5),
      resolverRejections: sum(all,'resolverRejections'), deliveryRejections: sum(all,'deliveryRejections'),
      firstResolverGoalContainsCurrentDestination: all.filter(row => row.firstResolverGoalContainsCurrentDestination === true).length,
      firstToolCallCompleted: all.filter(row => row.firstToolCallCompleted === true).length,
      humanLoopTitles: all.flatMap(row => row.unansweredHumanLoop ? [row.unansweredHumanLoop.title] : []),
    });
  }
  const pairs = [];
  for (const [baseline,candidate] of [['baseline','c1'],['c1','c2'],['c1','identifier']]) for (const scenario of scenarios) {
    const both = reports.filter(row => row.scenario === scenario && row.variant === baseline && row.businessPassed)
      .flatMap(before => { const after = reports.find(row => row.scenario === scenario && row.variant === candidate && row.group === before.group && row.businessPassed);
        return after ? [{ group: before.group, baselineUncached: before.uncachedCoveredInput, candidateUncached: after.uncachedCoveredInput,
          change: after.uncachedCoveredInput-before.uncachedCoveredInput,
          baselineRequests: before.modelRequests, candidateRequests: after.modelRequests, durationChangeMs: after.durationMs-before.durationMs }] : []; });
    if (!reports.some(row => row.variant === baseline) || !reports.some(row => row.variant === candidate)) continue;
    pairs.push({ scenario, baseline, candidate, matchedSuccessfulPairs: both.length,
      lowerUncachedInputPairs: both.filter(row => row.change < 0).length,
      relativeUncachedInputChange: both.length ? (sum(both,'candidateUncached')-sum(both,'baselineUncached'))/sum(both,'baselineUncached') : null,
      rows: both });
  }
  const phases = [...phaseGroups.values()].map(({firstVisibleMs,durationMs,diagnosticMs,diagnosticBytes,...phase}) => ({...phase,
    cacheReadCoverage: phase.attempts ? phase.attemptsWithCacheRead/phase.attempts : null,
    cacheReadRatio: phase.coveredInputTokens ? phase.cacheReadInputTokens/phase.coveredInputTokens : null,
    missingUsageAttempts: phase.attempts-phase.attemptsWithUsage,
    p50FirstVisibleMs: quantile(firstVisibleMs,.5), p95FirstVisibleMs: quantile(firstVisibleMs,.95),
    p50RequestDurationMs: quantile(durationMs,.5), p95RequestDurationMs: quantile(durationMs,.95),
    p50DiagnosticMs: quantile(diagnosticMs,.5), p95DiagnosticMs: quantile(diagnosticMs,.95), p95AttemptRecordBytes: quantile(diagnosticBytes,.95) }));
  const result = { root, groups, pairs, phases, reports,
    limits: ['All Runs included; pending/failed Runs are not successful cost savings', 'Successful pairs reported separately; fewer than five successful pairs does not meet acceptance',
      'Original cache state and shared supplier caching uncontrolled; experiments overlapped in time', 'No price version verified: no monetary savings calculated',
      'Separate experiment source manifests differ due concurrent capability migration: never pool variants across roots',
      'Resolver target inheritance, HIL choices and model variability remain visible; word presence is not a full route-content audit',
      'Source overlay with real tools and model Assessment is not installed Multi/Local/Desktop acceptance'] };
  await writeFile(join(root,'analysis.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify({root,groups,pairs:pairs.map(({rows,...pair})=>pair),toolChanges:phases.filter(row=>row.phase==='execution').map(row=>({variant:row.variant,changes:row.toolChanges}))}));
}
