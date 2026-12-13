import { createHash } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import { buildUserAuthorityContext } from "../runtime/user-authority.ts";
import { buildSkillReferenceMap } from "../skills/skill-identity.ts";
import type { StepAssessmentInput } from "./contracts.ts";
import type { RuntimeResultRecord } from "../runtime/runtime-result.ts";

/** Supplied only by the host after its authorized history reader succeeds.
 * Never extract these bindings from a Tool's returned text. */
export interface AssessmentReadSource {
  readonly resultId: string;
  readonly readOrigin?: "runtime_input" | "execution_model_read" | "assessment_evidence" | "assessment_model_read";
  readonly toolCallId?: string;
  readonly producer: RuntimeResultRecord["producer"];
  readonly read: { readonly resultId: string; readonly view: string; readonly pointer?: string;
    readonly characterOffset?: number; readonly characterLimit?: number; readonly offset?: number; readonly limit?: number;
    readonly assistantEventSeq?: number };
}

interface Source {
  readonly canonicalReference: string;
  readonly kind: "artifact" | "tool" | "context" | "authority" | "memory" | "skill" | "gap";
  readonly artifactRef?: string;
  readonly artifactId?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly resultId?: string;
  readonly skillId?: string;
  readonly gapId?: string;
  readonly producer?: AssessmentReadSource["producer"];
  readonly readOrigin?: AssessmentReadSource["readOrigin"];
  readonly read?: AssessmentReadSource["read"];
  readonly reads?: readonly AssessmentReadSource["read"][];
}
export interface AssessmentEvidenceReferenceAudit {
  readonly schema: "agentloop.assessmentEvidenceReferences/v1";
  readonly runId: string;
  readonly planId: string;
  readonly stepId: string;
  readonly bindingDigest: string;
  readonly resolutions: readonly (Source & { readonly field: string; readonly submittedReference: string })[];
}

export const ASSESSMENT_REFERENCE_INSTRUCTION = "Evidence references are exact identities, not prose or JSON Pointers. Copy an authorized toolCallId or resultRef.resultId from the supplied evidence/working set, a current scoped @e alias, a context reference listed in evidenceReferenceContract, or a source supplied after an authorized read_result. Runtime resolves aliases to canonical sources before persistence. '#/...' and agentloop.assessmentEvidenceReference/v1.ref locate encoded values only and cannot be submitted as evidenceRefs. Identical values do not merge sources. A valid identity proves neither a claim nor operation success. Read missing details using the offered history reader; never rerun business tools to repair a reference.";

type Policy = "general" | "skill" | "concern";
const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

/** One disposable request-scoped interpretation of Runtime-owned bindings.
 * Projection, schema documentation, parsing, repair and audit use this object.
 * Content equality, result body fields and model claims never grant authority. */
export class AssessmentEvidenceReferences {
  private readonly sources = new Map<string, Source>();
  private readonly invalid = new Map<string, string>();
  private readonly aliases = new Map<string, Source>();
  private readonly locations = new Map<string, Source>();
  private encodedView?: Record<string, unknown>;
  private resolutions: AssessmentEvidenceReferenceAudit["resolutions"][number][] = [];
  readonly bindingDigest: string;
  private readonly input: StepAssessmentInput;

  constructor(input: StepAssessmentInput) {
    this.input = input;
    const add = (ref: string, source: Source) => {
      if (!ref || ref.startsWith("@e") || ref.startsWith("#/")) return;
      const previous = this.sources.get(ref);
      if (previous && (previous.kind !== source.kind
        || previous.toolCallId && source.toolCallId && previous.toolCallId !== source.toolCallId
        || previous.resultId && source.resultId && previous.resultId !== source.resultId)) this.invalid.set(ref, "ambiguous_source");
      else this.sources.set(ref, { ...previous, ...source,
        ...(previous?.toolCallId && !source.toolCallId ? { toolCallId: previous.toolCallId } : {}),
        ...(previous?.resultId && !source.resultId ? { resultId: previous.resultId } : {}),
        ...(source.read ? { reads: [...new Map([...(previous?.reads ?? []), source.read].map(read => [JSON.stringify(read), read])).values()] } : {}) });
    };
    const context = (ref: string, kind: Source["kind"] = "context") => add(ref, { canonicalReference: ref, kind });
    context("candidateOutput"); context("canonicalIntent");
    if (input.artifactFacts?.runId === input.runId) {
      context("artifactReferenceContract");
      for (const version of input.artifactFacts.liveVersions) add(version.artifactRef, {
        canonicalReference: version.artifactRef, kind: "artifact", artifactRef: version.artifactRef,
      });
      for (const snapshot of input.artifactFacts.registeredSnapshots) if (snapshot.runId === input.runId && snapshot.integrity === "verified") {
        add(snapshot.artifactRef, { canonicalReference: snapshot.artifactRef, kind: "artifact", artifactRef: snapshot.artifactRef, artifactId: snapshot.artifactId });
      }
    }
    for (const key of ["currentDecisionView", "decisionWorkingSet", "confirmedResponseMemory", "currentTurnMemoryCommit",
      "runtimeCapabilitySnapshot", "runtimeSkillCatalog", "runtimeCapabilityInventory", "reviewSnapshot", "reviewContents"] as const) if (input[key]) context(key);
    for (const id of input.confirmedResponseMemory?.memoryRevisionIds ?? []) context(id, "memory");
    const authority = input.userAuthority ?? buildUserAuthorityContext({ userInput: input.canonicalState.intent.userInput,
      intent: input.canonicalState.intent, decisionLedger: input.decisionLedger });
    for (const answer of authority.humanLoopAnswers) { context(answer.responseId, "authority"); context(answer.requestId, "authority"); }
    for (const decision of authority.decisionLedger) { context(decision.id, "authority"); context(decision.requestId, "authority"); }
    for (const skill of input.skills) add(`skill:${skill.id}:${skill.contentHash}`, {
      canonicalReference: `skill:${skill.id}:${skill.contentHash}`, kind: "skill", skillId: skill.id,
    });
    const call = (value: { toolCallId: string; toolName?: string; resultRef?: { resultId: string }; result?: unknown }, location?: string) => {
      const result = value.resultRef ?? (object(value.result) && typeof value.result.resultId === "string" ? value.result : undefined);
      const source: Source = { canonicalReference: value.toolCallId, kind: "tool", toolCallId: value.toolCallId,
        ...(value.toolName ? { toolName: value.toolName } : {}),
        ...(result ? { resultId: result.resultId } : {}) };
      add(value.toolCallId, source);
      if (result) add(result.resultId, { ...source, canonicalReference: result.resultId });
      if (location) this.locations.set(location, { ...source, canonicalReference: result?.resultId ?? value.toolCallId });
    };
    input.evidence.toolCalls.forEach(value => call(value));
    input.modelEvidence?.toolCalls.forEach(value => call(value));
    (input.modelEvidence ?? input.evidence).toolCalls.forEach((value, i) => call(value, `#/evidence/toolCalls/${i}`));
    const ws = input.decisionWorkingSet;
    const scope = ws?.evidenceReferenceScope;
    const scopedWorkingSet = !scope || scope.runId === input.runId && scope.planId === input.planId && scope.stepId === input.step.id ? ws : undefined;
    scopedWorkingSet?.currentEvidence?.forEach((value, i) => call(value, `#/decisionWorkingSet/currentEvidence/${i}`));
    scopedWorkingSet?.evidenceInventory?.forEach((value, i) => call(value, `#/decisionWorkingSet/evidenceInventory/${i}`));
    for (const item of scopedWorkingSet?.items ?? []) item.evidence.forEach(value => call(value));
    for (const decision of [...(scopedWorkingSet?.parallelDecisions ?? []), ...(scopedWorkingSet?.currentDecision ? [scopedWorkingSet.currentDecision] : [])]) {
      if (decision.outcome.receipt === "committed" && decision.source.identity.runId === input.runId
        && decision.source.identity.planId === input.planId && decision.source.identity.stepId === input.step.id) call(decision.source);
      decision.evidence.forEach(value => call(value));
    }
    for (const source of input.contextReads?.sources ?? []) {
      const entry: Source = { canonicalReference: source.resultId, kind: "tool", resultId: source.resultId,
        ...(source.producer.toolName ? { toolName: source.producer.toolName } : {}),
        ...(source.toolCallId ? { toolCallId: source.toolCallId } : {}), producer: source.producer, read: source.read, readOrigin: source.readOrigin };
      add(source.resultId, entry);
      if (source.toolCallId) add(source.toolCallId, { ...entry, canonicalReference: source.toolCallId });
    }
    // An open canonical concern may retain an earlier assessment's exact
    // identity even when its Result body is no longer in the current window.
    // Preserve that existing contract without treating it as a fresh Tool
    // binding, inventing a call/Result pair or reviving an old short alias.
    for (const gap of input.canonicalState.gaps) {
      if (gap.status !== "open" || gap.stepId !== input.step.id && !gap.repairScopeStepIds?.includes(input.step.id)) continue;
      for (const ref of gap.evidenceRefs) if (!this.sources.has(ref)) add(ref, {
        canonicalReference: ref, kind: "gap", gapId: gap.id,
      });
    }
    for (const alias of ws?.evidenceReferences ?? []) {
      const source = this.sources.get(alias.toolCallId);
      const reason = !scope ? "unbound_alias"
        : scope.runId !== input.runId || scope.planId !== input.planId || scope.stepId !== input.step.id ? "out_of_scope_alias"
        : !/^@e[1-9][0-9]*$/.test(alias.ref) || !source || source.kind !== "tool" || source.toolCallId !== alias.toolCallId ? "unbound_alias"
        : this.invalid.has(alias.toolCallId) || source.resultId && this.invalid.has(source.resultId) ? "ambiguous_source"
        : alias.resultId !== undefined && alias.resultId !== source.resultId ? "call_result_mismatch" : undefined;
      if (reason) { this.invalid.set(alias.ref, reason); continue; }
      const bound = { ...source!, canonicalReference: source!.resultId ?? source!.toolCallId! };
      const previous = this.aliases.get(alias.ref);
      if (previous && previous.canonicalReference !== bound.canonicalReference) this.invalid.set(alias.ref, "ambiguous_alias");
      else this.aliases.set(alias.ref, bound);
    }
    this.bindingDigest = createHash("sha256").update(JSON.stringify({ scope: this.scope(),
      candidateSha256: createHash("sha256").update(input.evidence.candidateOutput).digest("hex"),
      canonicalState: { stateId: input.canonicalState.stateId, revision: input.canonicalState.revision },
      sources: [...this.sources], aliases: [...this.aliases], invalid: [...this.invalid] })).digest("hex");
  }

  private scope() { return { runId: this.input.runId, planId: this.input.planId, stepId: this.input.step.id }; }
  setEncodedView(view: Record<string, unknown>) { this.encodedView = view; }
  presentedAliases() {
    return [...this.aliases].filter(([ref]) => !this.invalid.has(ref)).map(([ref, source]) => ({ ref,
      toolCallId: source.toolCallId!, ...(source.resultId ? { resultId: source.resultId } : {}) }));
  }
  contract() {
    const contexts = [...this.sources].filter(([ref, source]) => source.kind !== "tool" && source.kind !== "skill" && source.kind !== "gap"
      && !this.invalid.has(ref)).map(([ref]) => ref);
    const reads = this.input.contextReads?.sources ?? [];
    return { schema: "agentloop.assessmentEvidenceReferenceContract/v1", ...this.scope(), bindingDigest: this.bindingDigest,
      instruction: ASSESSMENT_REFERENCE_INSTRUCTION,
      contextReferences: contexts.slice(0, 32), contextReferenceCount: contexts.length, contextReferencesComplete: contexts.length <= 32,
      sourceLocations: ["evidence.toolCalls", "decisionWorkingSet.currentEvidence", "decisionWorkingSet.evidenceInventory", "decisionWorkingSet.items[].evidence",
        "artifactReferenceContract.registeredSnapshots[].artifactRef", "userAuthority.humanLoopAnswers", "userAuthority.decisionLedger", "confirmedResponseMemory.memoryRevisionIds", "assessmentGaps[].evidenceRefs (concerns only)"],
      aliasLocation: "decisionWorkingSet.evidenceReferences; valid only for evidenceReferenceScope",
      readSources: reads.slice(-8), readSourceCount: reads.length, readSourcesComplete: reads.length <= 8,
      directoryPolicy: "Context references show at most 32 examples; readSources shows the latest 8 authorized read bindings. Exact IDs supplied at sourceLocations and successful read_result observations remain eligible even when omitted from these examples. These examples are not an enum. Read absent details, never repeat execution just to recover identity.",
      fieldPolicies: { criteria: "supplied context, tool, memory or user-authority identities",
        claimDependencies: "supplied context, tool, memory or user-authority identities; scope.evidenceRefs uses the same resolver",
        skills: "the same identities plus this entry's exact skill:<id>:<contentHash>",
        reusableEvidenceRefs: "supplied context, tool, memory or user-authority identities",
        evidenceConcernsAndResolutions: "tool observations, accepted user-authority identities and exact references inherited from scoped open canonical gaps; context prose alone is not a contradiction source" } };
  }
  schemaDescription(policy: Policy = "general") {
    const allowed = policy === "skill"
      ? "Use a supplied tool/Result ID, scoped @e alias, Runtime-issued artifactRef or allowed context/memory/authority reference. Only this Skill row may also cite its own exact skill:<id>:<contentHash>; never another Skill's handle. Gap-only references are not allowed."
      : policy === "concern"
      ? "Use only supplied tool/Result observations, scoped @e aliases, accepted user-authority identities or references inherited from the scoped open gap. Candidate/context prose and Skill instruction handles cannot establish a contradiction."
      : "Use supplied tool/Result IDs, scoped @e aliases, Runtime-issued artifactRefs or allowed context/memory/user-authority identities. Skill instruction handles and gap-only references are NOT allowed in this field; a Skill definition does not establish a factual claim.";
    return `${allowed} Copy exact identities from the supplied source bindings located by assessment_context.evidenceReferenceContract; its bounded examples are not an exhaustive enum. JSON Pointers are encoding locations, not evidence identities. Runtime persists canonical sources.`;
  }
  describeSchema<T>(value: T, policy: Policy = "general"): T {
    if (Array.isArray(value)) return value.map(child => this.describeSchema(child, policy)) as T;
    if (!object(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      const selected = key === "skills" ? "skill" : ["concernResolutions", "evidenceConcerns", "affectedEvidenceRefs"].includes(key)
        ? "concern" : key === "reusableEvidenceRefs" ? "general" : policy;
      return [key, ["evidenceRefs", "affectedEvidenceRefs", "reusableEvidenceRefs"].includes(key) && object(child) && child.type === "array"
        ? { ...child, maxItems: 100, description: this.schemaDescription(selected), items: { ...child.items, minLength: 1, maxLength: 8192 } }
        : this.describeSchema(child, selected)];
    })) as T;
  }

  normalizeSubmission(value: unknown): unknown {
    this.resolutions = [];
    if (!object(value)) return value;
    const rows = (entries: unknown, field: string, policy: Policy = "general") => !Array.isArray(entries) ? entries : entries.map((row, i) => {
      if (!object(row)) return row;
      const label = `${field}[${i}]`;
      return { ...row, evidenceRefs: this.list(row.evidenceRefs, `${label}.evidenceRefs`, policy, row.skillId),
        ...(field === "claimDependencies" && object(row.scope) ? { scope: { ...row.scope,
          evidenceRefs: this.list(row.scope.evidenceRefs, `${label}.scope.evidenceRefs`, "general") } } : {}),
        ...(field === "failedBoundary.evidenceConcerns" ? { affectedEvidenceRefs: this.list(row.affectedEvidenceRefs, `${label}.affectedEvidenceRefs`, policy) } : {}) };
    });
    return { ...value, criteria: rows(value.criteria, "criteria"), skills: rows(value.skills, "skills", "skill"),
      claimDependencies: rows(value.claimDependencies, "claimDependencies"),
      concernResolutions: rows(value.concernResolutions, "concernResolutions", "concern"),
      ...(object(value.failedBoundary) ? { failedBoundary: { ...value.failedBoundary,
        reusableEvidenceRefs: this.list(value.failedBoundary.reusableEvidenceRefs, "failedBoundary.reusableEvidenceRefs", "general"),
        evidenceConcerns: rows(value.failedBoundary.evidenceConcerns, "failedBoundary.evidenceConcerns", "concern"),
        ...(value.failedBoundary.unmetCriteria === undefined ? {} : { unmetCriteria: rows(value.failedBoundary.unmetCriteria, "failedBoundary.unmetCriteria") }),
      } } : {}) };
  }
  private list(value: unknown, field: string, policy: Policy, skillReference?: string): unknown {
    if (value === undefined) return value;
    if (!Array.isArray(value) || value.length > 100) throw new AppError("ASSESSMENT_ERROR", `${field} must be an array with at most 100 references`, 422,
      { field, referenceError: "invalid_reference_set", instruction: "Submit a bounded array of exact string identities." });
    return [...new Set(value.map((ref, i) => {
      const location = `${field}[${i}]`;
      if (typeof ref !== "string") throw new AppError("ASSESSMENT_ERROR", `${location} must be an exact string identity`, 422,
        { field: location, referenceError: "invalid_reference", rejectedReference: ref, instruction: "Copy an exact string ID from the supplied source bindings." });
      const source = this.aliases.get(ref) ?? this.sources.get(ref);
      let reason = this.invalid.get(ref);
      if (!reason && source?.kind === "tool" && (source.toolCallId && this.invalid.has(source.toolCallId)
        || source.resultId && this.invalid.has(source.resultId))) reason = "ambiguous_source";
      if (!reason && (!ref || ref.length > 8192 || !ref.trim())) reason = "invalid_reference";
      if (!reason && ref.startsWith("#/")) reason = "encoding_pointer_not_citable";
      if (!reason && !source) reason = ref.startsWith("@e") ? "unknown_alias" : "unknown_reference";
      if (!reason && source?.kind === "skill") {
        const skill = buildSkillReferenceMap(this.input.skills).get(skillReference ?? "");
        if (policy !== "skill" || source.skillId !== skill?.id) reason = "source_kind_not_allowed";
      }
      if (!reason && source?.kind === "gap" && policy !== "concern") reason = "source_kind_not_allowed";
      if (!reason && policy === "concern" && source?.kind !== "tool" && source?.kind !== "authority" && source?.kind !== "gap") reason = "source_kind_not_allowed";
      if (reason) throw this.rejected(location, ref, reason, policy);
      this.resolutions.push({ ...source!, field: location, submittedReference: ref });
      return source!.canonicalReference;
    }))];
  }
  private rejected(field: string, reference: string, reason: string, policy: Policy): AppError {
    const replacements = this.pointerSources(reference);
    const samples = [...this.sources].filter(([ref, value]) => !this.invalid.has(ref) && value.kind !== "skill"
      && (policy !== "concern" || value.kind === "tool" || value.kind === "authority" || value.kind === "gap")).slice(0, 12).map(([ref]) => ref);
    return new AppError("ASSESSMENT_ERROR", `Invalid assessment: ${field} must cite supplied evidence: unknown evidence reference ${reference} (${reason})`, 422,
      { field, rejectedReference: reference, referenceError: reason, ...this.scope(), bindingDigest: this.bindingDigest,
        allowedReferences: replacements.length ? replacements : samples,
        allowedReferencesAreExamples: replacements.length === 0,
        instruction: replacements.length
          ? "This encoding pointer is not a citable identity. Copy a listed canonical source ID only if it supports the intended claim; preserve the substantive judgment."
          : "Copy the exact authorized ID from evidenceReferenceContract, a supplied toolCallId/resultRef.resultId or a current scoped alias. For absent details use the offered read_result. Do not infer a source from an alias number or repeat business execution." });
  }
  private pointerSources(reference: string): string[] {
    if (!reference.startsWith("#/") || !this.encodedView || /~(?![01])/u.test(reference)) return [];
    let value: unknown = this.encodedView;
    for (const token of reference.slice(2).split("/")) {
      const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
      if (!object(value) && !Array.isArray(value) || !Object.hasOwn(value as object, key)) return [];
      value = (value as any)[key];
    }
    const owner = [...this.locations].filter(([prefix]) => reference === prefix || reference.startsWith(`${prefix}/`))
      .sort((a, b) => b[0].length - a[0].length)[0]?.[1];
    return owner && !this.invalid.has(owner.canonicalReference) ? [...new Set([owner.canonicalReference, owner.toolCallId!])].filter(Boolean) : [];
  }
  audit(previous?: AssessmentEvidenceReferenceAudit): AssessmentEvidenceReferenceAudit {
    // Admission may add derived failure-boundary fields. Preserve the original
    // submitted aliases for unchanged fields, then audit those derived fields.
    // Old metadata never grants authority: rebuild source details from this
    // request's registry and validate every canonical field first.
    const group = (field: string) => field.replace(/\[\d+\]$/, "");
    const key = (r: { field: string; canonicalReference: string }) => JSON.stringify([group(r.field), r.canonicalReference]);
    const currentKeys = new Set(this.resolutions.map(key));
    let resolutions = [...this.resolutions];
    if (previous && Array.isArray(previous.resolutions) && previous.bindingDigest === this.bindingDigest && previous.runId === this.input.runId
      && previous.planId === this.input.planId && previous.stepId === this.input.step.id
      && previous.resolutions.every(r => typeof r?.field === "string" && currentKeys.has(key(r))
        && !this.invalid.has(r.submittedReference)
        && (this.aliases.get(r.submittedReference) ?? this.sources.get(r.submittedReference))?.canonicalReference === r.canonicalReference)) {
      resolutions = previous.resolutions.map(r => ({ ...(this.aliases.get(r.submittedReference) ?? this.sources.get(r.submittedReference))!,
        field: r.field, submittedReference: r.submittedReference }));
      const previousKeys = new Set(previous.resolutions.map(key));
      resolutions.push(...this.resolutions.filter(current => !previousKeys.has(key(current))));
    }
    return { schema: "agentloop.assessmentEvidenceReferences/v1", ...this.scope(), bindingDigest: this.bindingDigest, resolutions };
  }
}
