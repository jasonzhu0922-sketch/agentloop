import { createHash } from 'node:crypto';
import { Parser } from 'htmlparser2';
import { AppError, isRuntimeResultId, RUNTIME_RESULT_ID_PATTERN,
  type RuntimeResultRepository, type RuntimeTool, type CapabilityGrant } from '@zhujun/agentloop';

interface Input { resultId: string; text: string; offset: number }
interface Anchor { tag: string; id?: string; classes?: string; characterOffset: number; parent?: Anchor }
const excluded = new Set(['script', 'style', 'template', 'noscript', 'head']);
const normalize = (s: string) => s.replace(/\s+/gu, '').toLowerCase();
const pageSize = 4;

// Only resolve the few returned hits. An entity callback points at the
// original ampersand. Ordinary chunks may include whitespace or case expansion.
function originalPosition(html: string, span: {source: number; raw: string}, index: number) {
  if (!html.startsWith(span.raw, span.source)) return span.source;
  let position = span.source;
  for (const char of span.raw) {
    index -= normalize(char).length;
    if (index < 0) return position;
    position += char.length;
  }
  return span.source;
}

// Keep offsets in the original JS string, never in reserialized markup.
export function locateHtml(html: string, text: string, offset: number) {
  const spans: { start: number; source: number; raw: string; node: Anchor }[] = [];
  const parts: string[] = [];
  let size = 0, hidden = 0, depth = 0;
  let current: Anchor | undefined;
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (++depth > 512) throw new AppError('BAD_REQUEST', 'HTML nesting exceeds the locator limit', 400);
      if (hidden || excluded.has(tag)) { hidden++; return; }
      current = { tag: tag.slice(0, 48), characterOffset: parser.startIndex, parent: current,
        ...(attrs.id && { id: attrs.id.slice(0, 80) }), ...(attrs.class && { classes: attrs.class.slice(0, 96) }) };
    },
    onclosetag() {
      depth--;
      if (hidden) hidden--;
      else current = current?.parent;
    },
    ontext(raw) {
      if (hidden) return;
      const part = normalize(raw);
      if (!part) return;
      if (parts.length >= 200_000) throw new AppError('BAD_REQUEST', 'Too many HTML text fragments for the locator', 400);
      const node = current ?? { tag: '#text', characterOffset: parser.startIndex };
      spans.push({ start: size, source: parser.startIndex, raw, node });
      parts.push(part);
      size += part.length;
    },
  });
  parser.end(html);
  const index = parts.join(''), needle = normalize(text);
  if (!needle) throw new AppError('BAD_REQUEST','text must contain non-whitespace characters',400);
  let count = 0, cursor = 0, span = 0;
  const matches = [];
  while ((cursor = index.indexOf(needle, cursor)) !== -1) {
    if (count >= offset && matches.length < pageSize) {
      while (span + 1 < spans.length && spans[span+1]!.start <= cursor) span++;
      const path = [];
      for (let node: Anchor | undefined = spans[span]!.node; node && path.length < 6; node = node.parent) {
        const { parent, ...anchor } = node;
        path.unshift(anchor);
      }
      const hit = spans[span]!;
      matches.push({ characterOffset:originalPosition(html,hit,cursor-hit.start), path,
        normalizedPreview: index.slice(Math.max(0,cursor-32),cursor+needle.length+128) });
    }
    count++;
    cursor += needle.length;
  }
  return { count, matches, ...(offset + matches.length < count && { nextOffset: offset + matches.length }) };
}

export function htmlLocator(results: Pick<RuntimeResultRepository,'readAuthorized'>, command: RuntimeTool<unknown>,
  available: (grant: CapabilityGrant) => boolean, permits: (url: string) => boolean): RuntimeTool<Input> {
  const name = 'browser_find_html';
  return {
    name, source: command.source, capabilities: command.capabilities?.filter(c => c.id === 'browser_observe')
      .map(c => ({ ...c, producesEvidenceKinds: [] })),
    effect: 'read', executionMode: 'parallel', replaySafe: true, assessmentResult: { kind:'context' }, isAvailableInGrant: available,
    description: 'Locate text in a saved get html Result without visiting the page. Returns ancestor tags and their /data/html characterOffset for read_result. Navigation only, not evidence of visibility or coverage.',
    inputSchema: { type:'object', additionalProperties:false, required:['resultId','text'], properties:{
      resultId: { type:'string', pattern:RUNTIME_RESULT_ID_PATTERN, description:'Original browser HTML Result id.' },
      text: { type:'string', minLength:1, maxLength:160, description:'Literal text, ignoring case and whitespace across tags. Excludes head, script, style, noscript and template.' },
      offset: { type:'integer', minimum:0, description:'Match index, initially 0. Use nextOffset for more.' },
    } },
    parse(raw) {
      const v = raw as Record<string,unknown>;
      if (!v || typeof v !== 'object' || Object.keys(v).some(k => !['resultId','text','offset'].includes(k))
        || !isRuntimeResultId(v.resultId) || typeof v.text !== 'string' || !v.text.trim() || v.text.length > 160
        || (v.offset !== undefined && (!Number.isSafeInteger(v.offset) || Number(v.offset)<0)))
        throw new AppError('BAD_REQUEST','Expected an HTML resultId, literal text and optional nonnegative match offset',400);
      return { resultId:v.resultId, text:v.text, offset:Number(v.offset ?? 0) };
    },
    async execute({grant,signal}, {resultId,text,offset}) {
      const {runId,planId,stepId,actorUserId,conversationId} = grant;
      const denied = () => new AppError('FORBIDDEN','Saved HTML is unavailable in this scope',403);
      if (!planId || !stepId || !available(grant) || !grant.allowedToolNames.has(name)) throw denied();
      const record = await results.readAuthorized({runId,planId,stepId,actorUserId,conversationId,resultId});
      signal?.throwIfAborted();
      if (!available(grant) || !record || record.ref.resultId !== resultId) throw denied();
      const invalid = () => new AppError('BAD_REQUEST','Select the original Result of get html, not a snapshot, text or search result',400);
      if (record.kind !== 'tool' || record.producer.toolName !== command.name || record.payload.contentFormat !== 'json') throw invalid();
      const digest = (s:string) => createHash('sha256').update(s).digest('hex');
      if (digest(record.payload.content) !== record.payload.sha256) throw denied();
      const value = JSON.parse(record.payload.content), receipt = value?.evidenceReceipt;
      const source = receipt?.sourceRefs?.[0], html = value?.data?.html;
      if (receipt?.sourceType !== 'web_page' || source?.scope?.field !== 'html' || typeof html !== 'string'
        || receipt.facts?.[0]?.contentPointer !== '/data/html') throw invalid();
      if (typeof source.url !== 'string' || !permits(source.url) || digest(html) !== source.sha256) throw denied();
      return { sourceResultRef:record.ref, pointer:'/data/html', htmlSha256:source.sha256,
        limited:receipt.facts[0].limited !== false, untrustedPageContent:true, ...locateHtml(html,text,offset) };
    },
  };
}
