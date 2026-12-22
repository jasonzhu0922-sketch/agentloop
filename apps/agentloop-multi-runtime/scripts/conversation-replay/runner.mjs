import { promises as fs } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256 } from './fixture.mjs';
export class ReplayBlocked extends Error { constructor(code, message) { super(message); this.code = code; } }
export class RouterClient {
  constructor({ baseUrl, token, requestTimeoutMs = 30000, fetchImpl = fetch }) {
    this.baseUrl = new URL(baseUrl).origin; this.token = token; this.requestTimeoutMs = requestTimeoutMs; this.fetchImpl = fetchImpl;
  }
  async request(path, body, binary = false) {
    const response = await this.fetchImpl(new URL(path, this.baseUrl), { method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(this.requestTimeoutMs) });
    if (!response.ok) throw new Error(`Router ${body === undefined ? 'GET' : 'POST'} ${new URL(path, this.baseUrl).pathname}: HTTP ${response.status}`);
    return binary ? Buffer.from(await response.arrayBuffer()) : await response.json();
  }
  async login(email, password) {
    const result = await this.request('/v1/auth/login', { email, password });
    if (typeof result.token !== 'string' || !result.token) throw new Error('Login response contains no session token');
    this.token = result.token;
  }
}
export async function requireAvailableModel(client, modelKey) {
  const { models } = await client.request('/v1/models?agentId=general-agent');
  if (!Array.isArray(models)) throw new Error('Invalid current model catalog');
  if (!models.some(model => model.key === modelKey)) {
    const available = models.map(model => `${model.key} (${model.displayName ?? model.key})`).join(', ') || '(none)';
    throw new ReplayBlocked('model_unavailable', `Model ${modelKey} is absent from the current authorized catalog. Use --list-models and select --model KEY. Available: ${available}`);
  }
}
export async function saveJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(temporary, path);
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const end = status => ['completed', 'failed', 'cancelled'].includes(status);
export function artifactCatalogChecks(snapshot, catalog) {
  if (!Array.isArray(snapshot)) return [];
  const differences = [];
  for (const before of snapshot) {
    const after = catalog.find(a => a.id === before.id);
    if (before.role === 'final' && (!after || after.role !== 'final' || after.verification?.delivery !== 'committed')) differences.push(`${before.path}: terminal snapshot final -> catalog ${after?.role ?? 'missing'}/${after?.verification?.delivery ?? 'unreported'}`);
    if (after && ['runId', 'path', 'bytes', 'sha256'].some(key => before[key] !== undefined && before[key] !== after[key])) differences.push(`${before.path}: immutable artifact identity/content differs`);
    if (after && before.registration?.versionId && before.registration.versionId !== after.registration?.versionId) differences.push(`${before.path}: registration version differs`);
  }
  return [{ name: 'artifact-catalog-consistency', passed: differences.length === 0, detail: differences.join('; ') }];
}
async function readEvents(client, assignmentPath) {
  const events = []; let afterSeq = 0;
  for (;;) {
    const page = await client.request(`${assignmentPath}/events?afterSeq=${afterSeq}`);
    if (!Array.isArray(page.events)) throw new Error('Invalid event page');
    const fresh = page.events.filter(e => Number.isSafeInteger(e.seq) && e.seq > afterSeq).sort((a, b) => a.seq - b.seq);
    if (!fresh.length) return events;
    events.push(...fresh); afterSeq = fresh.at(-1).seq;
  }
}
export async function runReplay({ client, fixture, fixturePath, fingerprint, output, modelKey, runtimeId, resume = false,
  timeoutMs = 600000, pollMs = 1000, evaluate, preflight = async () => {}, log = console.log, maxResolverRepairs = 0 }) {
  // Authenticate and verify all local dependencies before any upload or task submission.
  const identity = await client.request('/v1/auth/me');
  if (!identity.user?.id) throw new Error('Authenticated user identity missing');
  // A historical fixture identifies its original model; it cannot establish
  // that this model still exists or is authorized in today's deployment.
  // Resume may first observe an existing Run even if its model was retired.
  let modelValidated = false;
  if (!resume) { await requireAvailableModel(client, modelKey); modelValidated = true; }
  await preflight();
  output = resolve(output); await fs.mkdir(output, { recursive: true, mode: 0o700 });
  const reportPath = join(output, 'report.json');
  let report;
  if (resume) {
    report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
    if (report.schema !== 'agentloop.conversationReplayReport/v1' || report.fingerprint !== fingerprint || report.baseUrl !== client.baseUrl
      || report.userId !== identity.user.id || report.modelKey !== modelKey || report.runtimeId !== runtimeId) throw new Error('Resume identity, fixture, Router, model or Runtime differs from saved report');
  } else {
    try { await fs.access(reportPath); throw new Error('Report already exists; choose a new output or use --resume'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    report = { schema: 'agentloop.conversationReplayReport/v1', scenario: fixture.scenario, fingerprint, baseUrl: client.baseUrl, userId: identity.user.id,
      originalConversationId: fixture.originalConversationId, conversationId: randomUUID(), modelKey, ...(runtimeId ? { runtimeId } : {}), startedAt: new Date().toISOString(), turns: [] };
  }
  const persist = async () => { await saveJson(reportPath, report); await fs.writeFile(join(output, 'report.md'), markdownReport(report, fixture.turns.length), { mode: 0o600 }); };
  await persist();
  try {
    for (const turn of fixture.turns) {
      let current = report.turns[turn.turn - 1];
      if (current?.finished) continue;
      if (!current) {
        current = { turn: turn.turn, originalRunId: turn.originalRunId, inputSha256: sha256(turn.input), clientMessageId: randomUUID(), attachmentIds: [], startedAt: new Date().toISOString() };
        report.turns.push(current); await persist();
      }
      if (current.inputSha256 !== sha256(turn.input)) throw new Error('Turn input changed during resume');
      const turnDir = join(output, String(turn.turn).padStart(2, '0')); await fs.mkdir(turnDir, { recursive: true, mode: 0o700 });
      if (!current.assignmentId && current.submission === 'attempting') {
        // A lost HTTP acknowledgement is not permission to resubmit an action.
        let detail;
        try { detail = await client.request(`/v1/conversations/${encodeURIComponent(report.conversationId)}`); }
        catch { throw new ReplayBlocked('uncertain_submission', `Turn ${turn.turn}: cannot reconcile submission; original clientMessageId retained`); }
        const existing = detail.turns?.find(t => t.clientMessageId === current.clientMessageId);
        if (!existing?.assignment?.id) throw new ReplayBlocked('uncertain_submission', `Turn ${turn.turn}: submission acknowledgement unknown; no automatic resubmission`);
        current.assignmentId = existing.assignment.id; await persist();
      }
      if (!current.assignmentId) {
        if (current.submission === 'rejected') throw new ReplayBlocked('submission_rejected', `Turn ${turn.turn}: prior submission rejected; inspect report`);
        if (!modelValidated) { await requireAvailableModel(client, modelKey); modelValidated = true; }
        for (let i = current.attachmentIds.length; i < turn.attachments.length; i++) {
          const a = turn.attachments[i], content = await fs.readFile(resolve(dirname(fixturePath), a.file));
          if (sha256(content) !== a.sha256) throw new Error('Attachment changed after preflight');
          const { attachment } = await client.request('/v1/attachments', { agentId: 'general-agent', conversationId: report.conversationId,
            originalName: a.originalName, mediaType: a.mediaType, contentBase64: content.toString('base64') });
          if (attachment?.sha256 !== a.sha256 || attachment.byteSize !== content.length || !attachment.id) throw new Error('Uploaded attachment receipt mismatch');
          current.attachmentIds.push(attachment.id); await persist();
        }
        current.submission = 'attempting'; await persist();
        const { assignment } = await client.request('/v3/tasks', { schema: 'agentloop.task/v3', agentId: 'general-agent', conversationId: report.conversationId,
          clientMessageId: current.clientMessageId, input: turn.input, attachmentIds: current.attachmentIds,
          requestedModelKey: modelKey, ...(runtimeId ? { requestedRuntimeId: runtimeId } : {}), executionTarget: { kind: 'cloud_pool' }, dataPolicy: { mode: 'cloud' } });
        if (!assignment?.id) throw new ReplayBlocked('uncertain_submission', `Turn ${turn.turn}: missing assignment receipt`);
        current.assignmentId = assignment.id; current.submission = 'accepted'; await persist();
      }
      log(JSON.stringify({ event: 'turn.started', turn: turn.turn, assignmentId: current.assignmentId, conversationId: report.conversationId }));
      const assignmentPath = `/v1/assignments/${encodeURIComponent(current.assignmentId)}`;
      const deadline = Date.now() + timeoutMs;
      let projection;
      for (;;) {
        projection = await client.request(assignmentPath);
        if (projection.run && end(projection.run.status)) break;
        // Router accepts an Assignment before asynchronous Host dispatch creates
        // its Run. Run-scoped controls are unavailable during that interval.
        // Observe the authoritative snapshot instead of treating every 404 as
        // an empty HIL response or retrying the original task submission.
        if (projection.run) {
          const hil = await client.request(`${assignmentPath}/human-loop/current`);
          if (hil.request) {
            current.humanLoop = hil.request; current.runId = projection.run.remoteRunId;
            await persist();
            await saveJson(join(turnDir, 'waiting-evidence.json'), { projection, request: hil.request, events: await readEvents(client, assignmentPath) });
            throw new ReplayBlocked('unexpected_human_loop', `Turn ${turn.turn}: unexpected user clarification; no answer fabricated`);
          }
        } else if (end(projection.assignment?.status)) {
          current.status = projection.assignment.status;
          current.dispatchFailure = { errorCode: projection.assignment.errorCode, errorMessage: projection.assignment.errorMessage,
            runtimeId: projection.assignment.runtimeId };
          await saveJson(join(turnDir, 'dispatch-failure.json'), projection);
          await persist();
          throw new ReplayBlocked('assignment_without_run', `Turn ${turn.turn}: Assignment ended as ${current.status} without a Run (${projection.assignment.errorCode ?? 'no Run receipt'})`);
        }
        if (Date.now() >= deadline) { current.status = projection.run?.status ?? projection.assignment?.status; await persist(); throw new ReplayBlocked('turn_timeout', `Turn ${turn.turn}: time limit reached; use --resume to observe this same assignment`); }
        await delay(pollMs);
      }
      current.runId = projection.run.remoteRunId; current.status = projection.run.status;
      const events = await readEvents(client, assignmentPath);
      const { artifacts } = await client.request(`${assignmentPath}/artifacts`);
      if (!Array.isArray(artifacts)) throw new Error('Invalid artifact list');
      const downloads = [];
      for (const artifact of artifacts.filter(a => a.role === 'final')) {
        if (!artifact.id || !artifact.name) throw new Error('Invalid final artifact identity');
        const bytes = await client.request(`${assignmentPath}/artifacts/${encodeURIComponent(artifact.id)}`, undefined, true);
        const digest = sha256(bytes);
        if (bytes.length === 0 || bytes.length !== artifact.bytes || artifact.sha256 && digest !== artifact.sha256) throw new Error('Artifact content does not match formal receipt');
        const file = join(turnDir, `${downloads.length + 1}-${basename(artifact.name).replace(/[\\/\0]/g, '_')}`);
        await fs.writeFile(file, bytes, { mode: 0o600 }); downloads.push({ ...artifact, sha256: digest, localPath: file });
      }
      await saveJson(join(turnDir, 'evidence.json'), { projection, events, artifactCatalog: artifacts, artifacts: downloads });
      current.metrics = replayMetrics(events);
      const checks = await evaluate({ turn, run: projection.run, events, artifacts: downloads, report, output });
      current.checks = [...artifactCatalogChecks(projection.run.artifacts, artifacts), ...checks]; current.passed = current.checks.every(c => c.passed);
      current.smooth = current.passed && current.metrics.resolverRepairs <= maxResolverRepairs && current.metrics.toolFailures === 0 && current.metrics.operationFailures === 0;
      current.artifacts = downloads; current.finished = true; current.finishedAt = new Date().toISOString(); current.output = projection.run.output ?? projection.run.partialOutput ?? '';
      await persist(); log(JSON.stringify({ event: 'turn.finished', turn: turn.turn, runId: current.runId, passed: current.passed, smooth: current.smooth, metrics: current.metrics,
        failures: current.checks.filter(c => !c.passed) }));
    }
    delete report.blocked; report.finishedAt = new Date().toISOString(); report.complete = report.turns.length === fixture.turns.length && report.turns.every(t => t.finished);
    report.passed = report.complete && report.turns.every(t => t.passed); report.smooth = report.passed && report.turns.every(t => t.smooth); await persist(); return report;
  } catch (error) {
    report.blocked = { code: error.code ?? 'runner_error', message: error.message, turn: report.turns.find(t => !t.finished)?.turn, observedAt: new Date().toISOString() };
    report.complete = false; report.passed = false; report.smooth = false; await persist(); throw error;
  }
}
// The same reducer can inspect saved evidence without opening a Router connection.
// A completed request and a committed decision are different observations.
export function replayMetrics(events) {
  const count = type => events.filter(e => e.type === type).length;
  const completed = events.filter(e => e.type === 'model.request.completed');
  function cost(rows) {
    const sum = select => rows.length && rows.every(e => Number.isFinite(select(e.data)))
      ? rows.reduce((total, e) => total + select(e.data), 0) : null;
    return {
      requests: rows.length, modelDurationMs: sum(d => d.durationMs),
      inputTokens: sum(d => d.usage?.inputTokens), outputTokens: sum(d => d.usage?.outputTokens),
      cacheReadInputTokens: sum(d => d.usage?.cacheReadInputTokens),
    };
  }
  const firstDispatch = events.findIndex(e => e.type === 'tool.dispatched');
  const rejection = events.findIndex(e => e.type === 'conversation.turn.resolution_rejected');
  const groups = Map.groupBy(completed, e => e.data.purpose ?? e.data.phase ?? 'unknown');
  return {
    ...cost(completed),
    byPurpose: Object.fromEntries(Array.from(groups, ([name, rows]) => [name, cost(rows)])),
    requestsStarted: count('model.request.started'), requestsFailed: count('model.request.failed'),
    requestsBeforeFirstDispatch: firstDispatch < 0 ? null :
      events.slice(0, firstDispatch).filter(e => e.type === 'model.request.completed').length,
    resolverRepairs: count('conversation.turn.resolution_rejected'),
    resolvedAfterRejection: rejection >= 0 && events.some((e, i) => i > rejection && e.type === 'conversation.turn.resolved'),
    historyReads: count('conversation.history.read'), toolCompletions: count('tool.completed'),
    toolFailures: count('tool.failed') + count('tool.rejected'),
    operationFailures: events.filter(e => e.type === 'tool.completed' && (e.data.isError || e.data.operationStatus === 'failed')).length,
  };
}

export function markdownReport(report, expectedTurns) {
  const rows = report.turns.map(t => `| ${t.turn} | ${t.status ?? 'pending'} | ${t.finished ? t.passed ? '通过' : '失败' : '未完成'} | ${t.finished ? t.smooth ? '顺畅' : '有问题' : '待验证'} | ${t.metrics?.requests ?? '-'} | ${t.metrics?.resolverRepairs ?? '-'} | ${t.runId ?? t.assignmentId ?? '-'} |`);
  const failures = report.turns.flatMap(t => (t.checks ?? []).filter(c => !c.passed).map(c => `- 第 ${t.turn} 轮 ${c.name}：${String(c.detail ?? '').replace(/\n/g, ' ')}`));
  return `# 多轮会话自动验收\n\n会话：${report.conversationId}\n\n完成 ${report.turns.filter(t => t.finished).length}/${expectedTurns} 轮；业务验收：${report.passed ? '通过' : '未通过'}；连续过程：${report.smooth ? '顺畅' : '尚未通过'}。\n\n| 轮 | 状态 | 业务验收 | 过程 | 请求 | 解析修正 | Run / Assignment |\n| --- | --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}\n\n${failures.join('\n')}\n${report.blocked ? `\n阻塞：${report.blocked.code}，${report.blocked.message}\n` : ''}`;
}
