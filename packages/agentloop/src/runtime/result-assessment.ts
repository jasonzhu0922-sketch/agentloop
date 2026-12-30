import { RUNTIME_RESULT_ID_PATTERN } from './result-id.ts';
import { resultPrefix, resultWindowBudgets } from './result-window-budget.ts';
import type { ObservationSelection } from './observation-identity.ts';
import { assertSelections, selectObservationText } from './observation-identity.ts';
import type { RuntimeResultRecord, RuntimeResultRef } from './runtime-result.ts';
import type { RuntimeResultRepository } from './runtime-result-repository.ts';
import type { ToolEvidence } from '../planning/contracts.ts';
import type { ContextProjectionNeed } from './context-projection.ts';

const resultIdPattern = new RegExp(RUNTIME_RESULT_ID_PATTERN, "u");

/** Producer-owned presentation of an existing Result, never a new fact or grant. */
export type ResultAssessmentDefinition =
  | { readonly kind: 'context';
      /** Exhaustive, producer-owned purposes of this process Result, fixed at commit. */
      readonly decisionUses?: readonly { readonly id: string; readonly targetId: string }[] }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'result'; readonly selections: readonly ObservationSelection[];
      /** Direct bindings only. Never inferred from time, same labels or successful execution. */
      readonly replaces?: readonly { readonly resultId: string; readonly version: string; readonly useId: string }[] };
export type ToolResultAssessment = ResultAssessmentDefinition | ((result: unknown) => ResultAssessmentDefinition | undefined);
export function validResultAssessment(value: unknown): value is ResultAssessmentDefinition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const id = (s: unknown) => typeof s === 'string' && /^[\w.:@/-]{1,200}$/u.test(s);
  if (v.kind === 'unavailable') return Object.keys(v).length === 1;
  if (v.kind === 'context') {
    const uses = v.decisionUses;
    return Object.keys(v).every(k => ['kind','decisionUses'].includes(k)) && (uses === undefined ||
      Array.isArray(uses) && uses.length > 0 && uses.length <= 128
      && uses.every(item => item && Object.keys(item).length === 2 && id(item.id) && id(item.targetId))
      && new Set(uses.map(item => item.id)).size === uses.length);
  }
  if (v.kind !== 'result' || Object.keys(v).some(key => !['kind', 'selections', 'replaces'].includes(key))) return false;
  const links = v.replaces;
  if (links !== undefined && (!Array.isArray(links) || !links.length || links.length > 128
    || !links.every(link => link && Object.keys(link).length === 3 && id(link.resultId) && resultIdPattern.test(link.resultId) && id(link.useId)
      && typeof link.version === 'string' && /^[a-f0-9]{64}$/u.test(link.version))
    || new Set(links.map(link => JSON.stringify([link.resultId, link.useId]))).size !== links.length)) return false;
  try { assertSelections(v.selections as ObservationSelection[]); return true; } catch { return false; }
}
/** Never discard an observed return value because its view declaration is invalid. */
export function captureResultAssessment(definition: ToolResultAssessment | undefined, result: unknown): ResultAssessmentDefinition | undefined {
  if (definition === undefined) return undefined;
  try { const value = typeof definition === 'function' ? definition(result) : definition;
    return value === undefined ? undefined : validResultAssessment(value) ? structuredClone(value) : { kind: 'unavailable' };
  } catch { return { kind: 'unavailable' }; }
}
export interface AssessmentResultSet {
  readonly schema: 'agentloop.assessmentResultSet/v1';
  readonly entries: readonly {
    readonly result: RuntimeResultRef;
    readonly version?: string;
    readonly source?: { readonly toolName?: string };
    readonly availability: 'provided' | 'read_required' | 'unavailable';
    readonly values: readonly { readonly role: ObservationSelection['role']; readonly selection: ObservationSelection;
      readonly content: string; readonly contentFormat: 'json' | 'text'; readonly characters: number;
      readonly offset: number; readonly end: number; readonly complete: boolean }[];
  }[];
  readonly coverage: 'producer_selected_results';
}
export async function prepareAssessmentResultSet(input: {
  readonly repository: Pick<RuntimeResultRepository, 'readAuthorized'>;
  readonly scope: { readonly runId: string; readonly planId: string; readonly stepId: string; readonly actorUserId?: string; readonly conversationId?: string };
  readonly evidence: readonly ToolEvidence[]; readonly boundResults?: readonly RuntimeResultRef[]; readonly budgetCharacters?: number;
}): Promise<AssessmentResultSet> {
  const selected = [...new Map([...input.evidence.filter(call => !call.isError && call.operationStatus !== 'failed'
    && call.invocationStatus !== 'failed' && call.invocationStatus !== 'rejected').flatMap(call => call.resultRef ? [call.resultRef] : []),
    ...(input.boundResults ?? [])].map(ref => [ref.resultId, ref])).values()];
  const entries: AssessmentResultSet['entries'][number][] = [];
  const budget = Math.max(0, Math.floor(input.budgetCharacters ?? 64_000));
  for (const ref of selected) {
    const record = await input.repository.readAuthorized({ ...input.scope, resultId: ref.resultId });
    if (record && record.ref.resultId !== ref.resultId) {
      entries.push({ result: ref, availability: 'unavailable', values: [] }); continue;
    }
    if (record?.assessment?.kind === 'context') continue;
    if (!record || !record.assessment || record.assessment.kind === 'unavailable') {
      entries.push({ result: ref, availability: 'unavailable', values: [] }); continue;
    }
    const selections = record.assessment.selections;
    const values: AssessmentResultSet['entries'][number]['values'][number][] = [];
    let missing = false;
    for (const selection of selections) {
      const content = record.payload.contentFormat === 'text' && selection.pointer === '' ? record.payload.content
        : record.payload.contentFormat === 'json' ? selectObservationText(record.payload.content, selection) : undefined;
      if (content === undefined) { missing = true; continue; }
      const prefix = resultPrefix(content, budget);
      values.push({ role: selection.role, selection, content: prefix, contentFormat: record.payload.contentFormat,
        characters: content.length, offset: 0, end: prefix.length, complete: prefix.length === content.length });
    }
    entries.push({ result: record.ref, version: record.payload.sha256,
      ...(record.producer.toolName ? { source: { toolName: record.producer.toolName } } : {}),
      availability: missing ? 'unavailable' : 'provided', values });
  }
  const allowances = resultWindowBudgets(entries.map(entry =>
    entry.values.reduce((sum, value) => sum + value.characters, 0)), budget, undefined,
    entries.map(entry => entry.version && JSON.stringify([entry.version, entry.values.map(value => value.selection)])));
  const projected = entries.map((entry, i): AssessmentResultSet['entries'][number] => {
    const limits = resultWindowBudgets(entry.values.map(value => value.characters), allowances[i]);
    const values = entry.values.map((value, j) => {
      const content = resultPrefix(value.content, limits[j]);
      return { ...value, content, end: content.length, complete: content.length === value.characters };
    });
    return { ...entry, values, availability: entry.availability === 'unavailable' ? 'unavailable'
      : values.some(value => !value.complete) ? 'read_required' : 'provided' };
  });
  return { schema: 'agentloop.assessmentResultSet/v1', coverage: 'producer_selected_results', entries: projected };
}
export function assessmentResultSources(set: AssessmentResultSet, scope: unknown): readonly ContextProjectionNeed[] {
  return set.entries.flatMap(entry => !entry.version ? [] : entry.values.map((value, index) => ({
    id: `assessment:${entry.result.resultId}:${index}`, sourceId: entry.result.resultId, version: entry.version!,
    scope: JSON.stringify(scope), precision: 'exact' as const, kind: 'result_body' as const,
    selection: JSON.stringify({ ...value.selection, unit: 'utf16_code_units', offset: value.offset, end: value.end }),
  })));
}
