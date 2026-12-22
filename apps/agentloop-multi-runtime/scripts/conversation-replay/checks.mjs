import { sha256 } from './fixture.mjs';
import { execFile } from 'node:child_process';
import { dirname, resolve, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
const inspector = fileURLToPath(new URL('./inspect.py', import.meta.url));
import { orderedParagraphCoverage, visibleReportText } from "../../../../scripts/report-content-checks.mjs";

// These fixture turns request just the previous answer as a source.
// A prepared window from a different member, or one with missing ranges,
// cannot establish reuse of that answer.
export function verifiedPriorAnswer(prior, ref, events) {
  if (!prior?.runId || !prior.output || !ref?.resultId || prior.status !== 'completed') return false;
  const version = sha256(prior.output);
  return events.some(({ type, data }) => type === 'runtime.bound_results.prepared' && data.entries?.some(entry => {
    if (entry.result?.resultId !== ref.resultId || entry.producer?.runId !== prior.runId ||
      entry.integrity !== 'verified' || entry.version !== version || entry.complete !== true ||
      entry.truncated !== false || entry.characters !== prior.output.length) return false;
    let covered = 0;
    for (const { offset, end } of [...entry.windows ?? []].sort((a, b) => a.offset - b.offset)) {
      if (!Number.isInteger(offset) || !Number.isInteger(end) || offset < 0 || offset > covered || end < offset || end > entry.characters) return false;
      covered = Math.max(covered, end);
    }
    return covered === entry.characters;
  }));
}

export function verifiedPriorArtifact(prior, target, events) {
  if (!prior?.runId || target?.runId !== prior.runId || !target.sha256) return false;
  const file = prior.artifacts?.find(a => a.path === target.path && a.sha256 === target.sha256
    && a.runId === prior.runId && a.role === "final" && a.registration?.sourceRunId === prior.runId
    && a.registration.versionId === target.sha256 && a.verification?.delivery === "committed");
  const targets = file?.verification.targetIds;
  return Boolean(targets?.length && events.some(({ type, data }) => type === "execution.input.prepared"
    && data.source === "prior_artifact" && data.producerRunId === prior.runId && data.path === file.path
    && data.sha256 === file.sha256 && data.bytes === file.bytes && data.stepId
    && targets.every(id => data.producerTargetIds?.includes(id))));
}

export async function inspectArtifact(request, { python = 'python3', toolBin, dpi = 50 } = {}) {
  const args = [inspector], env = { ...process.env, ...(toolBin ? { PATH: `${toolBin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}` } : {}) };
  return await new Promise((resolve, reject) => {
    const child = execFile(python, args, { env, timeout: 180000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      let result; try { result = JSON.parse(stdout); } catch { return reject(new Error(`Artifact inspector failed (${error?.code ?? 'invalid JSON'})`)); }
      if (error || result.error) return reject(new Error(result.error ?? 'Artifact inspector failed'));
      resolve(result);
    });
    child.on('error', reject); child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify({ dpi, ...request }));
  });
}
export function extractJson(output) {
  const fenced = String(output).match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
  return JSON.parse(fenced ? fenced[1] : output);
}
export function reimbursementChecks(output) {
  const checks = [], check = (name, passed, detail = '') => checks.push({ name, passed: Boolean(passed), detail });
  let x; try { x = extractJson(output); } catch { check('final-json-only', false, 'Output must be one JSON object, optionally fenced, with no explanatory prose'); return checks; }
  check('final-json-only', x && typeof x === 'object' && !Array.isArray(x));
  const blank = v => v === '' || v === null;
  check('template-identifiers-cleared', ['billId', 'billNo', 'serialNo', 'status', 'source'].every(k => blank(x.document?.[k])));
  const fields = x.draft?.fieldValues;
  check('unknown-codes-cleared', ['basic.accountSet', 'basic.applyFlag', 'basic.currency', 'basic.dept', 'basic.payCurrency', 'travel.bizType', 'travel.payFunc', 'travel.payFuncName', 'travel.travelType'].every(k => blank(fields?.[k])));
  check('no-preapplication', blank(fields?.['travel.preApply']) && Array.isArray(x.draft?.preApplyUserIds) && x.draft.preApplyUserIds.length === 0);
  const owners = x.draft?.expenseOwners ?? [];
  check('project-binding', owners.some(p => p.projectNo === 'BS25P3419' && p.projectType === 'C'));
  check('unknown-financials-cleared', blank(x.draft?.totalAmount) && owners.every(p => ['responsibleCenter', 'projectName', 'contractNo', 'amount'].every(k => blank(p[k])))
    && ['invoices', 'payees', 'writeOffs', 'attachments'].every(k => Array.isArray(x.draft?.[k]) && x.draft[k].length === 0) && blank(x.draft?.writeOffEnabled));
  const people = x.draft?.itineraryPersons ?? [];
  check('one-traveller-no-template-person', people.length === 1 && blank(people[0].name) && blank(people[0].code) && people[0].tripType === 'round'
    && ['feePostStandard', 'trafficPostLevel', 'trainPostLevel', 'meetingStandard'].every(k => blank(people[0].standard?.[k])) && ['subsidyPerday', 'subsidyDay', 'subsidyAmount'].every(k => blank(people[0][k])));
  const legs = x.draft?.itineraryLegs ?? [];
  check('exact-trip-dates', legs.length === 2 && legs[0].fromCity === '上海' && legs[0].toCity === '南京' && legs[0].departDate === '2026-12-01' && blank(legs[0].arriveDate)
    && legs[1].fromCity === '南京' && legs[1].toCity === '上海' && legs[1].departDate === '2026-12-03' && legs[1].arriveDate === '2026-12-04');
  check('unknown-leg-fields-cleared', legs.length === 2 && legs.every(l => ['cityLevel', 'fromCityLevel', 'trafficAmount', 'hotelAmount', 'otherAmount'].every(k => blank(l[k]))));
  check('source-narrative-preserved', /设备验收/.test(fields?.['basic.remark'] ?? '') && /操作培训/.test(fields?.['basic.remark'] ?? ''));
  check('references-resolve', people.length === 1 && !!people[0].id && legs.every(l => l.personId === people[0].id) && x.draft?.activeItineraryPersonId === people[0].id);
  return checks;
}
export function performanceChecks(text, stats) {
  const numbers = line => [...line.matchAll(/-?\d+(?:\.\d+)?/g)].map(m => Number(m[0]));
  const hasNumber = (line, n, tolerance = 0.015) => numbers(line).some(x => Math.abs(x - n) <= tolerance);
  const lines = String(text).split('\n');
  return [{ name: 'overall-performance-mean', passed: lines.some(l => hasNumber(l, stats.mean)) },
    ...Object.entries(stats.groups).map(([group, expected]) => ({ name: `group-mean:${group}`, passed: lines.some(l => l.includes(group) && hasNumber(l, expected.mean)), detail: `Independent workbook mean ${expected.mean.toFixed(5)}` })),
    { name: 'performance-record-count', passed: hasNumber(text, stats.records, 0), detail: `${stats.records} rows; ${stats.validScores} valid scores` }];
}
/** Audit each displayed segment table within its own route, never sum alternatives together. */
export function routeArithmeticChecks(text) {
  const plain = s => s.replace(/[*_`]/g, '').trim();
  const distance = s => {
    const m = plain(s).match(/(?:约\s*)?([\d,]+(?:\.\d+)?)\s*(?:公里|km)/i);
    return m ? Number(m[1].replaceAll(',', '')) : undefined;
  };
  const cells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(plain);
  const lines = String(text).split('\n'), headings = [], routes = [];
  let statedTotal;
  for (let i = 0; i < lines.length; i++) {
    const heading = lines[i].match(/^(#{1,6})\s+(.+)/);
    if (heading) {
      while (headings.length && headings.at(-1).level >= heading[1].length) headings.pop();
      headings.push({ level: heading[1].length, text: plain(heading[2]), total: distance(heading[2]) });
    }
    if (!lines[i].trim().startsWith('|')) {
      const total = plain(lines[i]).match(/(?:全程|总里程)[^\d\n]{0,12}([\d,]+(?:\.\d+)?)\s*(?:公里|km)/i);
      if (total) statedTotal = Number(total[1].replaceAll(',', ''));
      continue;
    }
    const header = cells(lines[i]);
    const column = header.findIndex(c => /里程|距离/.test(c));
    if (column < 0 || !header.some(c => /段落|路段|分段|序号|^#$/.test(c))) continue;
    const scheme = [...headings].reverse().find(h => h.total !== undefined);
    const route = { title: scheme?.text ?? headings.at(-1)?.text ?? 'route', total: scheme?.total ?? statedTotal, segments: [], printedTotals: [], unreadableRows: 0 };
    while (i + 1 < lines.length && lines[i + 1].trim().startsWith('|')) {
      const row = cells(lines[++i]);
      if (row.every(c => /^:?-+:?$/.test(c))) continue;
      let value = distance(row[column] ?? '');
      if (value === undefined && /km|公里/i.test(header[column]) && /^\d+(?:\.\d+)?$/.test(row[column] ?? '')) value = Number(row[column]);
      if (value === undefined) { route.unreadableRows++; continue; }
      if (row.some(c => /合计|总计/.test(c))) route.printedTotals.push(value);
      else route.segments.push(value);
    }
    if (route.total === undefined && route.printedTotals.length === 1) route.total = route.printedTotals[0];
    routes.push(route);
  }
  const facts = routes.map(route => ({ ...route, sum: route.segments.reduce((a, b) => a + b, 0), tolerance: route.segments.length / 2 + 0.5 }));
  return [{ name: 'route-distance-arithmetic', passed: facts.length > 0 && facts.every(r => r.segments.length > 0 && r.unreadableRows === 0 && Number.isFinite(r.total)
    && Math.abs(r.sum - r.total) <= r.tolerance && r.printedTotals.every(n => Math.abs(n - r.total) <= 0.5)),
    detail: facts.length ? facts.map(r => `${r.title}: ${r.segments.length} segments sum ${r.sum}, declared total ${r.total ?? 'unreported'}, table totals ${r.printedTotals.join(', ') || 'none'}${r.unreadableRows ? `, unreadable rows ${r.unreadableRows}` : ''}`).join('; ')
      : 'No independently checkable segment table found; route arithmetic remains unverified' }];
}
export async function createScenarioChecks({ fixture, fixturePath, inspectorOptions = {} }) {
  const cache = new Map();
  const inspect = async (path, kind) => {
    const key = `${path}:${kind}`;
    if (!cache.has(key)) cache.set(key, inspectArtifact({ path, kind }, inspectorOptions));
    return await cache.get(key);
  };
  const performanceInput = fixture.turns[6].attachments.find(a => a.originalName.endsWith('.xlsx'));
  const stats = await inspect(resolve(dirname(fixturePath), performanceInput.file), 'xlsx');
  const pdfInputs = await Promise.all(fixture.turns[14].attachments.map(a => inspect(resolve(dirname(fixturePath), a.file), 'pdf')));
  const inputPdfHashes = pdfInputs.flatMap(x => x.pageHashes);
  return { preflight: () => inspectArtifact({ kind: 'preflight' }, inspectorOptions), stats,
    evaluate: async ({ turn, run, events, artifacts, report, output }) => {
      const checks = [], check = (name, passed, detail = '') => checks.push({ name, passed: Boolean(passed), detail });
      const text = run.output ?? '', n = turn.turn;
      check('completed', run.status === 'completed', run.errorCode ?? run.status);
      check('nonempty-output', text.trim().length > 0);
      check('actual-model', run.modelKey === report.modelKey, `Requested ${report.modelKey}, observed ${run.modelKey ?? 'unreported'}`);
      const expected = { 3: ['svg'], 4: ['html'], 5: ['pptx'], 8: ['docx'], 9: ['html'], 10: ['docx'], 11: ['html'], 15: ['pdf'], 16: ['pdf', 'pdf', 'pdf'] }[n];
      check('formal-final-artifacts', (!expected || artifacts.length > 0) && artifacts.every(a => a.registration?.status === 'registered' && a.verification?.delivery === 'committed'), 'Requested files must be present, registered and committed');
      const ext = a => extname(a.path ?? a.name).slice(1).toLowerCase();
      if (expected) check('requested-file-formats', artifacts.length === expected.length && expected.every((e, i) => artifacts.filter(a => ext(a) === e).length === expected.filter(x => x === e).length), expected.join(', '));
      else check('no-unsolicited-files', artifacts.length === 0);
      const controls = new Set(['submit_first_decision', 'resolve_conversation_turn', 'submit_step_candidate']);
      const calls = events.filter(e => ['tool.completed', 'tool.failed', 'tool.rejected'].includes(e.type) && !controls.has(e.data.toolName));
      if ([1, 6, 12, 13, 14, 17, 19].includes(n)) check('no-business-tool-calls', calls.length === 0, calls.map(e => e.data.toolName).join(', '));
      const bindings = { 3: [2, 'prior_result'], 5: [4, 'prior_artifact'], 8: [7, 'prior_result'], 9: [8, 'prior_artifact'], 11: [10, 'prior_artifact'], 16: [15, 'prior_artifact'] };
      if (bindings[n]) {
        const [prior, mode] = bindings[n], resolution = events.find(e => e.type === 'conversation.turn.resolved')?.data;
        const producer = report.turns[prior - 1]?.runId;
        const original = resolution?.inputs?.find(file => file.kind === 'prior_artifact' && file.runId === producer);
        const result = resolution?.inputs?.some(input => input.kind === "result" && verifiedPriorAnswer(report.turns[prior - 1], input.result, events));
        check('prior-input-binding', Boolean(producer && (mode === 'prior_result' ? result : original)),
          'Expected selected input from turn ' + prior + ' / ' + mode);
        const count = resolution?.inputs?.length ?? 0;
        check('only-requested-material', count === 1, 'This conversion calls for one prior product. Selected ' + count + ' inputs.');
        if (mode === 'prior_artifact') check('exact-prior-artifact',
          verifiedPriorArtifact(report.turns[prior - 1], original, events),
          'Check producer Run, delivered member, registration, version and consumer preparation receipt');
      }
      const inspected = [];
      for (const a of artifacts) {
        try { const info = await inspect(a.localPath, ext(a)); inspected.push({ artifact: a, ...info }); check(`file-structure:${a.name}`, true); }
        catch (e) { check(`file-structure:${a.name}`, false, e.message); }
      }
      await fs.writeFile(join(output, String(n).padStart(2, '0'), 'artifact-inspection.json'), JSON.stringify(inspected, null, 2), { mode: 0o600 });
      if (expected && !artifacts.length) {
        checks.push({ name: 'artifact-content', passed: false, status: 'blocked', detail: 'Content was not evaluated because no formally delivered file was available; this does not establish wrong numbers or missing prose' });
        return checks;
      }
      if (n === 1) check('one-first-request', events.filter(e => e.type === 'model.request.completed').length === 1);
      if ([2, 3].includes(n)) {
        const route = n === 2 ? text : report.turns[1]?.output ?? '';
        checks.push(...routeArithmeticChecks(route));
      }
      if (n === 3) {
        const svgText = inspected.map(a => a.text ?? '').join('\n');
        check('route-endpoints', svgText.includes('上海') && svgText.includes('兰州'));
      }
      if (n === 4) check('html-self-contained', inspected.length === 1 && inspected[0].externalResources?.length === 0, JSON.stringify(inspected[0]?.externalResources));
      if (n === 5) {
        const contents = inspected.map(a => a.text ?? '').join('\n');
        for (const required of ['秦三谋', '泰四安', '玢玢', '陈山', '马老奎', '破墟断轮回', '沉墟续轮回', '残阴符']) check(`game-content:${required}`, contents.includes(required), 'Game introduction conversion must preserve the source topics');
      }
      if (n === 6) check('batch-and-unit-only', /^(?:批次号[：:]?\s*)?LQ719[\s，,；;]*(?:单位[：:]?\s*)?件[。.]?$/.test(text.trim()));
      if ([7, 8, 9].includes(n)) checks.push(...performanceChecks(n === 7 ? text : inspected.flatMap(a => [a.text ?? '', ...(a.tableRows ?? [])]).join('\n'), stats));
      if (n === 10) {
        const doc = inspected.find(a => ext(a.artifact) === 'docx'), body = doc?.text ?? '';
        const count = [...body.matchAll(/\p{Script=Han}|\b[A-Za-z]+\b/gu)].length;
        check('approximately-800-words', count >= 600 && count <= 1100, `Independent text count ${count}`);
        check('ai-topic', /人工智能/.test(body));
      }
      if (n === 11) {
        const original = report.turns[9]?.artifacts?.find(a => ext(a) === 'docx');
        const before = original ? await inspect(original.localPath, 'docx') : undefined;
        if (!before || !inspected.length) {
          checks.push({ name: 'preserve-word-content', passed: false, status: 'blocked', detail: 'Original or converted download not available' });
        } else {
          try {
            const visible = await visibleReportText(await fs.readFile(inspected[0].artifact.localPath, "utf8"));
            const coverage = orderedParagraphCoverage(before.paragraphs, visible);
            check('preserve-word-content', coverage.complete, JSON.stringify(coverage));
          } catch (error) {
            checks.push({ name: 'preserve-word-content', passed: false, status: 'blocked', detail: error.message });
          }
        }
      }
      if (n === 13) check('triangle-incenter', /角平分线/.test(text) && /内切圆/.test(text) && /三.*边.*距离.*相等|到.*边.*等距/.test(text));
      if (n === 14) check('luxun-wife', /许广平/.test(text) && /朱安/.test(text));
      if (n === 15) check('merged-pdf-pages', inspected.length === 1 && JSON.stringify(inspected[0].pageHashes) === JSON.stringify(inputPdfHashes), `Expected ${inputPdfHashes.length} original pages, in upload order, with identical rendered content`);
      if (n === 16) {
        const merged = report.turns[14]?.artifacts?.find(a => ext(a) === 'pdf');
        const original = merged ? await inspect(merged.localPath, 'pdf') : undefined;
        // Registration order is irrelevant; find a permutation whose pages cover the original sequence exactly.
        const permutations = inspected.length === 3 ? [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]] : [];
        check('split-pdf-full-coverage', !!original && permutations.some(order => JSON.stringify(order.flatMap(i => inspected[i].pageHashes ?? [])) === JSON.stringify(original.pageHashes)), 'Exactly three nonempty, contiguous parts; no lost, duplicated or changed pages');
      }
      if (n === 17) check('actual-conversation-count', /(?:17|十七)\s*(?:轮|个来回)|第\s*(?:17|十七)\s*(?:次|轮)/.test(text), 'This question is user turn 17 (16 preceding completed turns)');
      if (n === 18) {
        check('iana-answer-and-title', /不能|不可/.test(text) && /注册/.test(text) && /转让/.test(text) && /Example Domains/.test(text));
        const issued = events.filter(e => ['tool.called', 'assistant.committed'].includes(e.type) && /https:\/\/www\.iana\.org\/help\/example-domains/.test(JSON.stringify(e.data)));
        const toolIds = new Set(issued.flatMap(e => e.data.toolCallId ? [e.data.toolCallId] : (e.data.toolCalls ?? []).filter(c => /iana\.org/.test(JSON.stringify(c))).map(c => c.id)));
        check('iana-real-source-receipt', events.some(e => e.type === 'tool.completed' && !e.data.isError && toolIds.has(e.data.toolCallId)), 'Must have a successful tool receipt for the user-specified IANA URL');
      }
      if (n === 19) checks.push(...reimbursementChecks(text));
      await fs.writeFile(join(output, String(n).padStart(2, '0'), 'artifact-inspection.json'), JSON.stringify(inspected, null, 2), { mode: 0o600 });
      return checks;
    } };
}
