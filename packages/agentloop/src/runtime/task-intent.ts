import type { ArtifactAction, ArtifactKind, ResearchPolicy, SourceNeed } from "./dynamic-prompt.ts";
import type { PracticeProfileSelection } from "./practice-profiles.ts";
import type { UploadedSourceSummary } from "./contracts.ts";
import { canonicalArtifactFormatFamily } from "../shared/artifact-format.ts";
import type { SourceKind } from "../planning/contracts.ts";

export type DeliverySurface = "conversation" | "workspace_artifact";

/**
 * Model-owned semantic task frame.  This is the bridge between the
 * conversation resolver and Planner: downstream code must not rediscover the
 * user's operation by scanning the latest sentence for action keywords.
 */
export interface ConversationTaskIntent {
  readonly schema: "agentloop.conversationTaskIntent/v1";
  readonly operation: StructuredTaskOperation;
  readonly requiresExecution: boolean;
  readonly deliverables: readonly {
    /** Stable user-deliverable identity. Required from the resolver for new turns. */
    readonly targetId: string;
    /** User-visible use/acceptance intent; never infer this later from a filename. */
    readonly purpose: string;
    /** Exact number of independently delivered outputs in this semantic family. */
    readonly expectedArtifactCount: number;
    readonly action: ArtifactAction;
    readonly kind: ArtifactKind;
    readonly format?: string;
    readonly surface: DeliverySurface;
  }[];
}

/** A server-owned artifact contract frozen before Planning begins. */
export interface RequestedArtifactTarget {
  readonly id: string;
  /** Canonical delivery target that owns this concrete artifact instance. */
  readonly deliveryTargetId: string;
  readonly purpose: string;
  readonly action: ArtifactAction;
  readonly kind: Exclude<ArtifactKind, "none">;
  readonly format?: string;
  readonly surface: "workspace_artifact";
  readonly terminalRequired: true;
}

export interface TaskIntentClassification {
  readonly deliverySurface: DeliverySurface;
  readonly artifactAction: ArtifactAction;
  readonly artifactKind: ArtifactKind;
  readonly sourceNeed: SourceNeed;
  readonly researchPolicy?: ResearchPolicy;
  readonly wantsArtifact: boolean;
  readonly wantsConversationAnswer: boolean;
  readonly signals: {
    readonly action: readonly string[];
    readonly artifact: readonly string[];
    readonly answer: readonly string[];
    readonly source: readonly string[];
  };
}

export interface TaskIntentInput {
  readonly objective: string;
  /** Structured constraints retained by the conversation turn resolver. */
  readonly userConstraints?: readonly string[];
  readonly successCriteria?: readonly { readonly id: string; readonly description: string }[];
  readonly toolNames?: readonly string[];
  /** Source channels from the admitted leaf binding, never the available tool catalog. */
  readonly selectedSourceKinds?: readonly SourceKind[];
  /**
   * Informative only. Skill availability or names must not change user-owned
   * delivery intent: a catalog can contain both artifact builders and
   * source-provider Skills for every Run.
   */
  readonly skillNames?: readonly string[];
  readonly responseOnly?: boolean;
  /**
   * Runtime-owned semantic evidence demand resolved from user-authored text and
   * the full conversation. When present, this is authoritative: downstream
   * consumers must not upgrade it by re-reading model-authored objectives.
   */
  readonly evidenceDemand?: SourceNeed;
  /** Canonical model-authored task frame, when a conversation resolver supplied one. */
  readonly resolvedTaskIntent?: ConversationTaskIntent;
}

export type StructuredTaskOperation =
  | "answer"
  | "lookup"
  | "analysis"
  | "create_artifact"
  | "transform_artifact"
  | "composite";

export type StructuredTaskStage = "acquire" | "analyze" | "transform" | "produce" | "deliver";

export type StructuredTaskOperationProfile =
  | "data_analysis"
  | "content_generation"
  | "code_change"
  | "source_acquisition"
  | "web_research"
  | "artifact_build"
  | "direct_answer";

export interface StructuredTaskUnderstanding {
  readonly schema: "agentloop.taskUnderstanding/v1";
  /** Business task with delivery-format wording removed. */
  readonly task: string;
  /**
   * Concrete output encoding, if the user requested one (for example `pdf`
   * or `pptx`). Generic delivery families belong only in `deliverable.kind`.
   */
  readonly format?: string;
  readonly normalizedObjective: string;
  readonly operation: StructuredTaskOperation;
  /** A collection-wide aggregate needs distinct evidence and conversation-delivery leaves. */
  readonly analysisScope?: "collection_aggregation";
  readonly subject: {
    readonly text: string;
    readonly terms: readonly string[];
    readonly dates: readonly string[];
    readonly identifiers: readonly string[];
  };
  readonly evidence: {
    readonly need: SourceNeed;
    readonly uploadedInput: boolean;
    readonly sourceKinds: readonly string[];
  };
  readonly deliverable: {
    readonly action: ArtifactAction;
    readonly kind: ArtifactKind;
    readonly surface: DeliverySurface;
  };
  readonly workflow: readonly StructuredTaskStage[];
  readonly operationProfiles: readonly StructuredTaskOperationProfile[];
  readonly constraints: readonly string[];
  /** Full model-authored delivery set; deliverable is its primary summary projection. */
  readonly deliverables?: ConversationTaskIntent["deliverables"];
  /** Immutable requested workspace outputs, keyed by identity rather than format count. */
  readonly artifactTargets?: readonly RequestedArtifactTarget[];
  readonly intent: TaskIntentClassification;
  /** Immutable deployment-profile snapshot selected at Run admission. */
  readonly practiceProfiles?: readonly PracticeProfileSelection[];
}

/**
 * Runtime-owned lower bound for evidence gates.  This is deliberately derived
 * from the resolved user task and its admitted input descriptors, rather than
 * from a Planner leaf, available Tool, or selected Skill.  Those latter
 * values decide whether a receipt can be produced; they do not make the
 * receipt necessary to answer the task.
 */
export interface TaskEvidencePolicy {
  readonly schema: "agentloop.taskEvidencePolicy/v1";
  readonly sourceShape: "document_corpus" | "structured_data" | "unspecified";
  readonly requiredKinds: {
    readonly schemaSummary: boolean;
    readonly recordCounts: boolean;
    readonly structuredExtractionArtifact: boolean;
    readonly tableCoverage: boolean;
  };
}

/**
 * Maps user-level evidence demand to the narrow receipt families that may be
 * completion gates.  An uploaded workbook is an admitted structured input;
 * a visible directory is intentionally not treated as a table merely because
 * a table extractor happens to be available for it.
 */
export function taskEvidencePolicyForTaskUnderstanding(
  understanding: StructuredTaskUnderstanding,
  sources: readonly UploadedSourceSummary[] = [],
): TaskEvidencePolicy {
  const text = understanding.normalizedObjective;
  const structuredByRequest = /(?:\b(?:csv|tsv|xlsx|xlsm|xls|excel|spreadsheet|workbook|worksheet|table|column|field|schema|database|sql)\b|表格|工作簿|工作表|字段|列(?:名)?|数据表|数据库)/iu.test(text);
  const structuredUpload = sources.some((source) => /(?:csv|tsv|xlsx|xlsm|xls|parquet|ndjson|json)/iu.test([
    source.originalName,
    source.extension,
    source.mimeType,
  ].join(" ")));
  const structuredData = structuredByRequest || structuredUpload;
  const documentCorpus = understanding.analysisScope === "collection_aggregation"
    && !structuredData
    && /(?:\b(?:document|documents|file|files|directory|folder|corpus|knowledge base)\b|文档|文件|目录|文件夹|语料|资料(?:库)?|知识库)/iu.test(text);
  const aggregation = /(?:\b(?:count|how many|group(?:ed|ing)?|distribution|rank(?:ing)?|top|bottom|max(?:imum)?|min(?:imum)?|average|mean|sum|total)\b|数量|多少|计数|统计|分组|分布|排行|排名|最高|最低|最大|最小|均值|平均|总数|合计|汇总|占比)/iu.test(text);
  const schemaOrField = /(?:\b(?:schema|field|column|relationship|table structure|worksheet)\b|模式|字段|列(?:名)?|关系|表结构|工作表)/iu.test(text);
  const reusableExtraction = /(?:\b(?:extract|export|reusable|structured output|json|csv)\b|抽取|提取|导出|可复用|结构化(?:输出|数据|结果)|保存为)/iu.test(text);
  const tableCoverage = /(?:\b(?:all tables|every table|all sheets|every sheet)\b|所有表(?:格)?|全部表(?:格)?|每个表(?:格)?|所有工作表|全部工作表|每个工作表)/iu.test(text);
  const needsStructuredArtifact = structuredData && (aggregation || schemaOrField || reusableExtraction);
  return {
    schema: "agentloop.taskEvidencePolicy/v1",
    sourceShape: documentCorpus ? "document_corpus" : structuredData ? "structured_data" : "unspecified",
    requiredKinds: {
      schemaSummary: structuredData && schemaOrField,
      recordCounts: structuredData && aggregation,
      structuredExtractionArtifact: needsStructuredArtifact,
      tableCoverage: structuredData && tableCoverage,
    },
  };
}

export interface UploadedSourcePlanningContext {
  readonly schema: "agentloop.uploadedSourcePlanningContext/v1";
  readonly totalCount: number;
  readonly readyCount: number;
  readonly statusCounts: Readonly<Record<string, number>>;
  readonly formats: readonly {
    readonly family: string;
    readonly extensions: readonly string[];
    readonly mimeTypes: readonly string[];
    readonly count: number;
  }[];
  readonly names: readonly string[];
  readonly namesTruncated: boolean;
  readonly allReadyInputsSameFormat: boolean;
  readonly formatSemantics: "input_evidence_only";
}

export function uploadedSourcePlanningContext(
  sources: readonly UploadedSourceSummary[],
): UploadedSourcePlanningContext {
  const statusCounts = new Map<string, number>();
  const formats = new Map<string, { extensions: Set<string>; mimeTypes: Set<string>; count: number }>();
  const names = sources.slice(0, 12).map((source) => source.originalName);
  for (const source of sources) {
    statusCounts.set(source.status, (statusCounts.get(source.status) ?? 0) + 1);
    if (source.status !== "ready") continue;
    const extension = source.extension.trim().toLowerCase();
    const mimeType = source.mimeType.trim().toLowerCase();
    const family = sourceFormatFamily(extension, mimeType);
    const current = formats.get(family) ?? { extensions: new Set<string>(), mimeTypes: new Set<string>(), count: 0 };
    if (extension.length > 0) current.extensions.add(extension);
    if (mimeType.length > 0) current.mimeTypes.add(mimeType);
    current.count += 1;
    formats.set(family, current);
  }
  return {
    schema: "agentloop.uploadedSourcePlanningContext/v1",
    totalCount: sources.length,
    readyCount: sources.filter((source) => source.status === "ready").length,
    statusCounts: Object.fromEntries(statusCounts),
    formats: [...formats.entries()].map(([family, value]) => ({
      family,
      extensions: [...value.extensions].sort(),
      mimeTypes: [...value.mimeTypes].sort(),
      count: value.count,
    })),
    names,
    namesTruncated: sources.length > names.length,
    allReadyInputsSameFormat: formats.size === 1 && sources.some((source) => source.status === "ready"),
    formatSemantics: "input_evidence_only",
  };
}

function sourceFormatFamily(extension: string, mimeType: string): string {
  if (extension.length > 0) return canonicalArtifactFormatFamily(extension);
  if (mimeType.includes("pdf")) return "pdf";
  if (mimeType.includes("wordprocessingml") || mimeType.includes("msword")) return "word";
  if (mimeType.includes("presentationml") || mimeType.includes("powerpoint")) return "pptx";
  if (mimeType.includes("spreadsheetml") || mimeType.includes("excel")) return "xlsx";
  if (mimeType.includes("html")) return "html";
  return mimeType || "unknown";
}

export function classifyTaskIntent(input: TaskIntentInput): TaskIntentClassification {
  const text = normalize([
    input.objective,
    ...(input.userConstraints ?? []),
    ...(input.successCriteria ?? []).flatMap((criterion) => [criterion.id, criterion.description]),
  ].join("\n"));
  const signals = {
    action: matchedArtifactActions(text),
    artifact: matchedArtifactSurfaces(text),
    answer: matchedConversationAnswerSignals(text),
    source: matchedSourceSignals(text),
  };
  const artifactAction = inferArtifactAction(text, signals.action);
  const artifactKind = detectRequestedArtifactKind(text, artifactAction);
  const sourceNeed = input.evidenceDemand ?? inferSourceNeedFromIntent(text);
  const researchPolicy = researchPolicyForIntentText(text, sourceNeed, input.selectedSourceKinds);
  // `artifactAction` is the canonical action interpretation. It includes
  // explicit native mutations (for example, "修改上一轮 PPT"), which need not
  // also appear in the narrower creation/repair signal list. Requiring both
  // would make the same user request simultaneously a modification and a
  // conversation-only reply.
  const wantsArtifact = artifactAction !== "none"
    && artifactKind !== "none"
    && input.responseOnly !== true;
  const explicitConversationOnly = signals.answer.length > 0 && signals.action.length === 0;
  if (input.resolvedTaskIntent !== undefined) {
    // The resolver owns the delivery surface. A semantic kind such as
    // `document` may describe a conversational report; it does not imply a
    // workspace file. The complete ordered set remains authoritative below.
    const deliverable = [...input.resolvedTaskIntent.deliverables].reverse().find((item) =>
      item.surface === "workspace_artifact" && item.kind !== "none"
    );
    const wantsArtifact = deliverable !== undefined && input.responseOnly !== true;
    return {
      deliverySurface: wantsArtifact ? "workspace_artifact" : "conversation",
      artifactAction: wantsArtifact ? deliverable.action : "none",
      artifactKind: wantsArtifact ? deliverable!.kind : "none",
      sourceNeed,
      ...(researchPolicy === undefined ? {} : { researchPolicy }),
      wantsArtifact,
      wantsConversationAnswer: !wantsArtifact,
      signals,
    };
  }
  return {
    deliverySurface: wantsArtifact && !explicitConversationOnly ? "workspace_artifact" : "conversation",
    artifactAction,
    artifactKind: wantsArtifact ? artifactKind : "none",
    sourceNeed,
    ...(researchPolicy === undefined ? {} : { researchPolicy }),
    wantsArtifact,
    wantsConversationAnswer: explicitConversationOnly || !wantsArtifact,
    signals,
  };
}

/** Canonical Runtime-owned interpretation shared by Skill recall and Planner. */
export function understandTask(input: TaskIntentInput & {
  readonly uploadedSources?: readonly UploadedSourceSummary[];
  /** Format of the existing input artifact; never overrides a resolved output contract. */
  readonly sourceArtifactKind?: Exclude<ArtifactKind, "none">;
  /** @deprecated Use sourceArtifactKind. Kept for existing hosts; resolvedTaskIntent remains authoritative. */
  readonly targetArtifactKind?: Exclude<ArtifactKind, "none">;
  readonly practiceProfiles?: readonly PracticeProfileSelection[];
}): StructuredTaskUnderstanding {
  const rawObjective = input.objective;
  const normalizedInput = [
    rawObjective,
    ...(input.userConstraints ?? []),
    ...(input.successCriteria ?? []).flatMap((criterion) => [criterion.id, criterion.description]),
  ].join("\n");
  const normalizedObjective = normalize(normalizedInput);
  // Keep the business objective separate from constraints and success
  // criteria. Those remain available in their own structured fields below;
  // they must not silently become part of the Planner's task description.
  const displayObjective = normalizePreservingCase(rawObjective);
  const classifiedIntent = classifyTaskIntent(input);
  const uploadedSources = input.uploadedSources ?? [];
  const readySources = uploadedSources.filter((source) => source.status === "ready");
  // A native transformation without an explicit output target (for example,
  // merging homogeneous files) preserves that input format. This is a task
  // interpretation rule, not a Skill-selection fallback: later layers receive
  // one resolved delivery contract regardless of how it was inferred.
  const implicitNativeFormat = implicitNativeTransformationFormat(classifiedIntent, readySources);
  const nativeTransformationIntent = implicitNativeFormat === undefined
    ? classifiedIntent
    : {
      ...classifiedIntent,
      deliverySurface: "workspace_artifact" as const,
      artifactKind: artifactKindForNativeFormat(implicitNativeFormat),
      wantsArtifact: true,
      wantsConversationAnswer: false,
    };
  // A prior artifact's format describes the transformation input. The
  // resolver's deliverables describe the output and are authoritative when
  // present (for example HTML -> PPTX). Preserve the legacy source-derived
  // output fallback only for callers that have no structured task intent or
  // explicit output format.
  const sourceArtifactKind = input.sourceArtifactKind ?? input.targetArtifactKind;
  const explicitOutputFormat = structuredOutputFormat(displayObjective, classifiedIntent, input.userConstraints);
  const intent = input.resolvedTaskIntent !== undefined || sourceArtifactKind === undefined || explicitOutputFormat !== undefined
    ? nativeTransformationIntent
    : {
      ...nativeTransformationIntent,
      deliverySurface: "workspace_artifact" as const,
      artifactAction: "modify" as const,
      artifactKind: sourceArtifactKind,
      sourceNeed: "none" as const,
      researchPolicy: undefined,
      wantsArtifact: true,
      wantsConversationAnswer: false,
    };
  const collectionAggregation = isCollectionAggregationIntent(normalizedObjective);
  const operation = input.resolvedTaskIntent?.operation
    ?? structuredTaskOperation(intent, normalizedObjective, readySources, collectionAggregation);
  const workflow: StructuredTaskStage[] = [];
  // A request to aggregate a collection needs a source-acquisition boundary
  // even when the collection is Runtime-authorized (for example a visible
  // directory) rather than an external research source.
  if (intent.sourceNeed !== "none" || collectionAggregation) workflow.push("acquire");
  if (operation === "analysis" || operation === "composite") workflow.push("analyze");
  if (operation === "transform_artifact") workflow.push("transform");
  if (intent.wantsArtifact) workflow.push("produce");
  if (workflow.length > 0 || intent.wantsConversationAnswer) workflow.push("deliver");
  const resolvedOutputFormat = input.resolvedTaskIntent === undefined
    ? undefined
    : [...input.resolvedTaskIntent.deliverables].reverse().find((item) => item.kind !== "none")?.format;
  const outputFormat = resolvedOutputFormat
    ?? structuredOutputFormat(displayObjective, intent, input.userConstraints)
    ?? implicitNativeFormat;
  const task = structuredTaskText(displayObjective, intent);
  return {
    schema: "agentloop.taskUnderstanding/v1",
    task,
    ...(outputFormat === undefined ? {} : { format: outputFormat }),
    normalizedObjective,
    operation,
    ...(collectionAggregation ? { analysisScope: "collection_aggregation" as const } : {}),
    subject: {
      // Source/domain recall is defined by the business task. The complete
      // normalized objective remains available for delivery planning, but an
      // output format must not leak into a source-provider's semantic signal.
      text: structuredSubjectText(task),
      terms: structuredSubjectTerms(task),
      dates: [...normalizedObjective.matchAll(/\b\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?/gu)].map((match) => match[0]),
      identifiers: [...new Set([
        ...(normalizedObjective.match(/[A-Za-z]{2,}[A-Za-z0-9-]*/gu) ?? []).filter((value) => /\d/.test(value) || /^[A-Z]{2,}$/u.test(value)),
        ...(normalizedObjective.match(/(?:Φ|φ|Ф)\s*\d+(?:\.\d+)?/gu) ?? []),
      ])],
    },
    evidence: {
      need: intent.sourceNeed,
      uploadedInput: readySources.length > 0,
      sourceKinds: [...new Set(readySources.map((source) => source.extension || source.mimeType).filter(Boolean))],
    },
    deliverable: {
      action: intent.artifactAction,
      kind: intent.artifactKind,
      surface: intent.deliverySurface,
    },
    workflow: [...new Set(workflow)],
    operationProfiles: structuredOperationProfiles(intent, operation, normalizedObjective),
    constraints: [...(input.userConstraints ?? [])],
    ...(input.resolvedTaskIntent === undefined ? {} : {
      deliverables: input.resolvedTaskIntent.deliverables,
      artifactTargets: requestedArtifactTargets(input.resolvedTaskIntent.deliverables),
    }),
    intent,
    ...(input.practiceProfiles === undefined || input.practiceProfiles.length === 0 ? {} : { practiceProfiles: input.practiceProfiles }),
  };
}

/**
 * Converts resolver output into the immutable inventory consumed by Planner,
 * Admission, execution, Assessment, and terminal commitment. A deliverable
 * family expands into one stable target identity per required output.
 */
export function requestedArtifactTargets(
  deliverables: readonly ConversationTaskIntent["deliverables"][number][],
): readonly RequestedArtifactTarget[] {
  const ids = new Set<string>();
  const targets: RequestedArtifactTarget[] = [];
  for (const deliverable of deliverables) {
    if (!Number.isInteger(deliverable.expectedArtifactCount) || deliverable.expectedArtifactCount < 1 || deliverable.expectedArtifactCount > 8) {
      throw new TypeError("expectedArtifactCount must be an integer from 1 through 8");
    }
    if (deliverable.targetId.trim() !== deliverable.targetId || deliverable.purpose.trim() !== deliverable.purpose || deliverable.purpose.length === 0) {
      throw new TypeError("artifact target identity and purpose must be non-empty canonical strings");
    }
    if (deliverable.surface !== "workspace_artifact" || deliverable.kind === "none") continue;
    for (let ordinal = 1; ordinal <= deliverable.expectedArtifactCount; ordinal += 1) {
      const id = deliverable.expectedArtifactCount === 1
        ? deliverable.targetId
        : `${deliverable.targetId}.${ordinal}`;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(id) || id.length > 128 || ids.has(id)) {
        throw new TypeError(`artifact target IDs must be unique stable identifiers of at most 128 characters: ${id}`);
      }
      ids.add(id);
      targets.push({
        id,
        deliveryTargetId: deliverable.targetId,
        purpose: deliverable.purpose,
        action: deliverable.action,
        kind: deliverable.kind,
        ...(deliverable.format === undefined ? {} : { format: deliverable.format }),
        surface: "workspace_artifact",
        terminalRequired: true,
      });
    }
  }
  if (targets.length > 8) throw new TypeError("task intent may require at most 8 workspace artifacts");
  return targets;
}

function structuredTaskText(value: string, intent: TaskIntentClassification): string {
  // Keep the complete business-action wording.  `subject` is intentionally a
  // narrower classifier field, but the Planner task must retain verbs such as
  // “生成/形成报告”; otherwise the output-format split would also erase the
  // requested business outcome.
  let task = value.trim();
  // Keep the requested operation/deliverable in the task, but remove only the
  // output-format clause. Format is a delivery constraint, never a business
  // subject or source-provider signal.
  task = task
    .replace(/(?:用|以)\s*(?:html?|markdown|md|pdf|docx?|word|txt|xlsx?|excel|csv|pptx?|powerpoint)\s*(?:格式|format)?/giu, "")
    .replace(/(?:格式(?:为|是)|format(?:ted)?\s*(?:as|is))\s*(?:html?|markdown|md|pdf|docx?|word|txt|xlsx?|excel|csv|pptx?|powerpoint)/giu, "")
    // Also remove a bare format token from clauses such as “生成 Markdown
    // 报告”.  The report remains part of the business task; only the output
    // representation is projected into `format`.
    .replace(/\b(?:html?|markdown|md|pdf|docx?|word|txt|xlsx?|excel|csv|pptx?|powerpoint)\b/giu, "")
    .replace(/格式/gu, "")
    .replace(/(输出|生成|创建|制作)\s*的/gu, "$1 ")
    .replace(/[，,、]\s*(?:用|以)\s*$/giu, "")
    .replace(/[，,、]\s*[，,、]/gu, "，")
    .replace(/\s{2,}/gu, " ")
    .trim();
  return task.length > 0 ? task : (intent.wantsArtifact ? "形成用户请求的交付物" : value.trim());
}

/**
 * Output-format recall owns only the requested deliverable clause.  The full
 * objective can legitimately name uploaded source files (for example, a DOCX
 * source for a PPTX report), so scanning it would let an input extension
 * override the user's output contract before Skill selection.
 */
function structuredOutputFormat(
  value: string,
  intent: TaskIntentClassification,
  constraints: readonly string[] = [],
): string | undefined {
  if (!intent.wantsArtifact) return undefined;
  // Constraints can name source files or quote source text. Only an explicit
  // output-format declaration in that field may set the output encoding.
  // Never concatenate it with the objective and rescan for a last action:
  // even a filename such as "设计稿.md" contains an apparent creation verb.
  for (const constraint of constraints) {
    for (const qualifier of explicitDeliveryFormatQualifiers(normalizePreservingCase(constraint))) {
      const format = structuredExplicitFormat(qualifier);
      if (format !== undefined) return format;
    }
  }
  if (intent.artifactAction === "transform") return structuredExplicitFormat(artifactTransformationOutputClause(value));
  // Reuse the same delivery-only scope as artifact-kind classification.  A
  // format field is metadata for an already resolved output contract, never a
  // second, broader scan of source/business wording.
  for (const qualifier of explicitDeliveryFormatQualifiers(value)) {
    const format = structuredExplicitFormat(qualifier);
    if (format !== undefined) return format;
  }
  return structuredExplicitFormat(artifactCreationDeliveryTarget(value));
}

function structuredExplicitFormat(value: string): string | undefined {
  if (/\bhtml?\b|网页|页面|网站/iu.test(value)) return "html";
  if (/\bmarkdown\b|\bmd\b/iu.test(value)) return "markdown";
  if (/\bpdf\b/iu.test(value)) return "pdf";
  if (/\bdocx\b/iu.test(value)) return "docx";
  if (/\btxt\b|纯文本/iu.test(value)) return "txt";
  if (/\bxlsx\b/iu.test(value)) return "xlsx";
  if (/\bcsv\b/iu.test(value)) return "csv";
  // Bare "ppt" is the common user-facing name for a modern PowerPoint
  // deliverable. Normalize it to the concrete OOXML target rather than
  // leaving the Runtime with only the broader presentation family.
  if (/\bpptx?\b/iu.test(value)) return "pptx";
  if (/\bpng\b/iu.test(value)) return "png";
  if (/\bjpe?g\b/iu.test(value)) return "jpg";
  if (/\bwebp\b/iu.test(value)) return "webp";
  if (/\bgif\b/iu.test(value)) return "gif";
  if (/\bsvg\b/iu.test(value)) return "svg";
  if (/\bwav\b/iu.test(value)) return "wav";
  if (/\bmp3\b/iu.test(value)) return "mp3";
  if (/\bm4a\b/iu.test(value)) return "m4a";
  if (/\b(?:ogg|opus)\b/iu.test(value)) return "ogg";
  // `Word`, `Excel`, `PowerPoint`, and their Chinese equivalents identify a
  // semantic family. They intentionally do not fabricate an exact extension.
  return undefined;
}

function implicitNativeTransformationFormat(
  intent: TaskIntentClassification,
  sources: readonly UploadedSourceSummary[],
): string | undefined {
  if (intent.artifactAction !== "transform" || intent.artifactKind !== "none") return undefined;
  const formats = new Set(sources.map((source) => sourceFormatFamily(source.extension, source.mimeType)));
  return formats.size === 1 ? [...formats][0] : undefined;
}

function artifactKindForNativeFormat(format: string): ArtifactKind {
  if (format === "ppt" || format === "pptx") return "presentation";
  if (format === "xlsx" || format === "xls" || format === "csv" || format === "tsv") return "spreadsheet";
  if (format === "html") return "html";
  if (["png", "jpg", "webp", "gif", "svg"].includes(format)) return "image";
  if (["wav", "mp3", "m4a", "ogg"].includes(format)) return "audio";
  if (["js", "ts", "py", "json", "yaml", "yml"].includes(format)) return "code";
  return "document";
}

function structuredOperationProfiles(
  intent: TaskIntentClassification,
  operation: StructuredTaskOperation,
  objective: string,
): readonly StructuredTaskOperationProfile[] {
  const profiles = new Set<StructuredTaskOperationProfile>();
  if (operation === "analysis" || operation === "composite") profiles.add("data_analysis");
  if (intent.sourceNeed !== "none") profiles.add("source_acquisition");
  if (explicitlyRequestsWebResearch(objective)) profiles.add("web_research");
  // API is a common subject identifier in factual lookup requests.  Source
  // grounding owns that work surface; it must not become a code-change task
  // merely because the subject happens to contain the token "API".
  if (intent.sourceNeed === "none" && /(?:\b(?:code|repo|repository|test|bug|fix|implement|refactor|compile|typescript|javascript|python|api|config|runtime|module)\b|代码|仓库|测试|修复|实现|重构|编译|接口|配置|模块)/iu.test(objective)) {
    profiles.add("code_change");
  }
  if (intent.deliverySurface === "workspace_artifact") profiles.add("artifact_build");
  if (profiles.size === 0 && /(?:\b(?:draft|rewrite|summari[sz]e|translate|compose|copy|brief|report|document|markdown|memo|email|proposal|story|article)\b|撰写|改写|总结|翻译|文案|简报|报告|文档|邮件|方案|材料)/iu.test(objective)) {
    profiles.add("content_generation");
  }
  if (profiles.size === 0) profiles.add("direct_answer");
  return [...profiles];
}

function explicitlyRequestsWebResearch(objective: string): boolean {
  return /(?:\b(?:web\s+search|search\s+(?:the\s+)?web|search\s+online|internet\s+search|web\s+research|web\s+sources?)\b|网页搜索|网络搜索|互联网搜索|网上(?:搜索|查询|查找)|在线搜索|从网上|从互联网|网页来源|网上来源|网络资料)/iu.test(objective);
}

export function artifactKindForReference(input: {
  readonly path: string;
  readonly name?: string;
  readonly mimeType?: string;
}): Exclude<ArtifactKind, "none"> {
  const signal = `${input.path} ${input.name ?? ""} ${input.mimeType ?? ""}`.toLowerCase();
  if (/(?:\.pptx?\b|powerpoint|presentationml)/u.test(signal)) return "presentation";
  if (/(?:\.xlsx?\b|\.xlsm\b|spreadsheetml|\bexcel\b|\.csv\b)/u.test(signal)) return "spreadsheet";
  if (/(?:\.html?\b|text\/html)/u.test(signal)) return "html";
  if (/(?:\.png\b|\.jpe?g\b|\.webp\b|\.gif\b|\.svg\b|image\/)/u.test(signal)) return "image";
  if (/(?:\.(?:aac|flac|m4a|mp3|oga|ogg|opus|wav|weba)\b|audio\/(?:aac|flac|mpeg|mp4|ogg|wav|webm))/u.test(signal)) return "audio";
  if (/(?:\.js\b|\.ts\b|\.py\b|\.json\b|\.yaml?\b|text\/x-)/u.test(signal)) return "code";
  return "document";
}

function structuredTaskOperation(
  intent: TaskIntentClassification,
  objective: string,
  uploadedSources: readonly UploadedSourceSummary[],
  collectionAggregation = false,
): StructuredTaskOperation {
  const uploadedInput = uploadedSources.length > 0;
  const dataAnalysis = isDataAnalysisIntent(objective) || collectionAggregation;
  const uploadedDataAnalysis = hasStructuredDataSource(uploadedSources) && dataAnalysis;
  if (intent.artifactAction === "transform" || (intent.artifactAction === "modify" && uploadedInput)) return "transform_artifact";
  if (intent.wantsArtifact && intent.sourceNeed !== "none") return "composite";
  // Uploaded tabular data is already Runtime-authorized source evidence. A
  // user asking to analyze it must not be downgraded to a direct reply merely
  // because no external lookup is required. If a deliverable is requested,
  // preserve the acquire/analyze/produce boundary as a composite task.
  if (uploadedDataAnalysis) return intent.wantsArtifact ? "composite" : "analysis";
  if (intent.wantsArtifact) return "create_artifact";
  if (intent.sourceNeed !== "none") {
    return dataAnalysis
      ? "analysis"
      : "lookup";
  }
  return collectionAggregation ? "analysis" : "answer";
}

function isDataAnalysisIntent(value: string): boolean {
  return /(?:分析|评估|比较|走势|趋势|统计|汇总|总结|analy[sz]|compare|trend|summar)/iu.test(value);
}

/**
 * Collection-wide grouping is analysis even when the requested output is
 * prose rather than a tabular artifact.  Both signals are required: ordinary
 * single-source summaries remain lookup/content work, while an aggregate over
 * a corpus receives an explicit acquisition-and-delivery boundary.
 */
function isCollectionAggregationIntent(value: string): boolean {
  const collectionScope = /(?:\b(?:all|entire|whole|across|collection|corpus|directory|folder|documents?|files?)\b|所有|全部|整个|全量|整批|一批|集合|语料|目录|文件夹|文档(?:库|集)?|文件(?:集)?|资料(?:库)?|知识库)/iu;
  const aggregation = /(?:\b(?:analy[sz](?:e|is)|classif(?:y|ication)|categori[sz](?:e|ation)|cluster(?:ing)?|group(?:ed|ing)?|aggregate|distribution|summari[sz](?:e|ation))\b|分析|分类|归类|归纳|聚类|分组|汇集|汇总|统计|分布|排行|排名)/iu;
  return collectionScope.test(value) && aggregation.test(value);
}

function hasStructuredDataSource(sources: readonly UploadedSourceSummary[]): boolean {
  return sources.some((source) => /(?:csv|tsv|xlsx|xlsm|xls|parquet|ndjson|json)/iu.test([
    source.originalName,
    source.extension,
    source.mimeType,
  ].join(" ")));
}

function structuredSubjectText(value: string): string {
  const withoutUploadContext = value.trim();
  const deliveryBoundary = /(?:[，,。；;]|\b)(?:(?:并|最后)\s*)?(?:输出|生成|创建|制作|交付|给出|落成|produce|generate|create|deliver)/iu.exec(withoutUploadContext);
  const subject = deliveryBoundary?.index === undefined
    ? withoutUploadContext
    : withoutUploadContext.slice(0, deliveryBoundary.index);
  return subject
    .replace(/\s+/gu, " ")
    .trim();
}

function structuredSubjectTerms(value: string): readonly string[] {
  return [...new Set((structuredSubjectText(value).match(/[\u3400-\u9fff]+|[\p{L}\p{N}]+/gu) ?? [])
    .map((token) => token.trim())
    .filter((token) => token.length > 1)
    .slice(0, 32))];
}

export function researchPolicyForIntent(input: TaskIntentInput): ResearchPolicy | undefined {
  const text = normalize([
    input.objective,
    ...(input.userConstraints ?? []),
    ...(input.successCriteria ?? []).flatMap((criterion) => [criterion.id, criterion.description]),
    ...(input.skillNames ?? []),
  ].join("\n"));
  const sourceNeed = input.evidenceDemand ?? inferSourceNeedFromIntent(text);
  return researchPolicyForIntentText(text, sourceNeed, input.selectedSourceKinds);
}

export function requestedArtifactKindsFromIntent(input: string): Set<Exclude<ArtifactKind, "none">> {
  const kind = classifyTaskIntent({ objective: input }).artifactKind;
  return kind === "none" ? new Set() : new Set([kind]);
}

/**
 * Artifact families explicitly named by user-authored text. Unlike the
 * primary summary projection above, this preserves every named family so
 * the conversation boundary can reject model-invented secondary deliverables.
 */
export function explicitArtifactKindsFromIntent(input: string): Set<Exclude<ArtifactKind, "none">> {
  const text = normalize(input);
  const kinds = new Set<Exclude<ArtifactKind, "none">>();
  if (/(?:\b(?:html|web\s?page|webpage|landing\s?page|site|website|frontend|ui)\b|网页|页面|首页|登录页|落地页|站点|网站|前端|界面)/iu.test(text)) kinds.add("html");
  if (/(?:\bpptx?\b|\bslides?\b|\bdeck\b|\bpresentation\b|演示文稿|幻灯片|课件)/iu.test(text)) kinds.add("presentation");
  if (/(?:\bpdf\b|\bdocx?\b|\bword\b|\bmarkdown\b|\bmd\b|\btxt\b|\bdocument\b|文档|报告书|材料文件)/iu.test(text)) kinds.add("document");
  if (/(?:\bxlsx?\b|\bexcel\b|\bspreadsheet\b|\bsheet\b|\bcsv\b|表格|工作簿)/iu.test(text)) kinds.add("spreadsheet");
  if (/(?:\bpng\b|\bjpe?g\b|\bwebp\b|\bgif\b|\bsvg\b|\bimage\b|\bposter\b|海报|图片|图像)/iu.test(text)) kinds.add("image");
  if (/(?:\b(?:aac|flac|m4a|mp3|oga|ogg|opus|wav|weba)\b|audio|音频)/iu.test(text)) kinds.add("audio");
  if (/(?:\b(?:bash|cjs|code|javascript|js|json|mjs|python|py|script|typescript|ts)\b|代码|脚本|程序)/iu.test(text)) kinds.add("code");
  return kinds;
}

export function requestsArtifactBuildFromIntent(input: string): boolean {
  return classifyTaskIntent({ objective: input }).wantsArtifact;
}

export function requestsPriorArtifactChange(input: string): boolean {
  const text = normalize(input);
  return matchedArtifactActions(text).length > 0
    || matchSignals(text, [
      ["qualitative_revision", /\b(?:redo|regenerate|rebuild|revise|improve|enhance|polish|upgrade|iterate|adjust|change|better|more|less|not enough)\b|重新|重做|再来|再生成|重新生成|改|修改|调整|优化|增强|提升|升级|迭代|不够|不太够|不满意|不像|不对|要有|要更|更好|高级|高端|高大上|专业|清晰|美观|丰富|精简|科技感/iu],
    ]).length > 0;
}

function inferArtifactAction(text: string, actionSignals: readonly string[]): ArtifactAction {
  if (actionSignals.includes("transform")) return "transform";
  if (actionSignals.includes("repair") || explicitNativeArtifactMutationRequested(text)) return "modify";
  if (actionSignals.includes("make") || actionSignals.includes("make_zh")) return "create";
  return "none";
}

function detectRequestedArtifactKind(text: string, action: ArtifactAction): ArtifactKind {
  if (action === "none") return "none";
  if (action === "create") {
    // Delivery format is user-owned output intent.  A source field can use
    // words such as “code” (for example, a company registration code), but
    // must never turn a factual query into a request for a code artifact.
    // Restrict classification to the delivery target and explicit “use/as
    // <format> ... create/deliver” declarations.
    const deliveryTarget = artifactCreationDeliveryTarget(text);
    const explicitKind = explicitDeliveryFormatKind(text, deliveryTarget);
    return explicitKind !== "none" ? explicitKind : detectArtifactKindSignal(deliveryTarget);
  }
  if (action === "transform") {
    const outputKind = detectArtifactKindSignal(artifactTransformationOutputClause(text));
    if (outputKind !== "none") return outputKind;
  }
  return detectArtifactKindSignal(text);
}

function explicitArtifactFormatKind(text: string): ArtifactKind {
  // A concrete format token is stronger than a generic content-surface word.
  // For example, a PPTX brief can naturally say “organize the pages”, but
  // “pages” describes slide content rather than changing its delivery type to
  // HTML. Generic UI words remain useful in detectArtifactKindSignal() only
  // when no explicit format was supplied.
  if (/(?:\bpptx?\b|\bslides?\b|\bdeck\b|演示文稿|幻灯片|课件)/iu.test(text)) return "presentation";
  if (/(?:\bpdf\b|\bdocx?\b|\bword\b|\bmarkdown\b|\bmd\b|\btxt\b)/iu.test(text)) return "document";
  if (/(?:\bxlsx?\b|\bexcel\b|\bspreadsheet\b|\bcsv\b)/iu.test(text)) return "spreadsheet";
  if (/(?:\bpng\b|\bjpe?g\b|\bwebp\b|\bimage\b|\bposter\b|海报|图片|图像)/iu.test(text)) return "image";
  if (/(?:\b(?:aac|flac|m4a|mp3|oga|ogg|opus|wav|weba)\b|audio\/(?:aac|flac|mpeg|mp4|ogg|wav|webm)|音频文件|音频)/iu.test(text)) return "audio";
  if (/(?:\bjson\b|代码|脚本|程序|应用)/iu.test(text)) return "code";
  if (/\bhtml\b/iu.test(text)) return "html";
  return "none";
}

function explicitDeliveryFormatKind(text: string, deliveryTarget: string): ArtifactKind {
  // Keep an explicit format that precedes its creation verb, such as
  // “用 HTML 格式做一个报告”.  This is deliberately a delivery-language
  // pattern rather than a scan of the whole task, so input/source formats do
  // not become output contracts.
  for (const qualifier of explicitDeliveryFormatQualifiers(text)) {
    const kind = explicitArtifactFormatKind(qualifier);
    if (kind !== "none") return kind;
  }
  // A request may name its concrete target before a later creation verb that
  // only describes content (for example, "make a PPTX ... then make an
  // introduction"). Preserve every creation-clause target rather than
  // treating the final verb as the sole authority. Each target is bounded at
  // content/source markers, so referenced inputs still cannot become outputs.
  for (const target of artifactCreationDeliveryTargets(text)) {
    const kind = explicitArtifactFormatKind(target);
    if (kind !== "none") return kind;
  }
  return explicitArtifactFormatKind(deliveryTarget);
}

function explicitDeliveryFormatQualifiers(text: string): string[] {
  return [
    ...text.matchAll(/(?:以|用)\s*([^，,。；;\n]{1,48}?)\s*(?:格式|文件(?:形式)?|文档)(?:形式)?\s*(?:来|去)?\s*(?:输出|生成|创建|制作|交付|呈现|写|设计|实现|搭建|构建|导出|做|落成)/giu),
    // The conversation resolver records compact constraints such as
    // "Deliverable format: PPTX". These labels are output-owned and therefore
    // safe to recognize; a bare "format:" remains intentionally ambiguous.
    ...text.matchAll(/(?:\b(?:deliverable|output)\b|交付(?:物|格式)?|输出格式)\s*(?:format)?\s*[:：]\s*([^，,。；;\n]{1,120})/giu),
  ].map((match) => match[1] ?? "");
}

function artifactCreationDeliveryTargets(text: string): string[] {
  const matches = [...text.matchAll(/\b(?:make|create|build|generate|produce|deliver|write|export|design|implement|materialize|form)\b|做|制作|创建|生成|形成|产出|输出|交付|写|设计|实现|搭建|构建|导出|落成/giu)];
  return matches.map((match, index) => {
    const end = matches[index + 1]?.index ?? text.length;
    const clause = text.slice(match.index, end);
    const boundary = /[，,。；;\n]|基于|根据|来自|从|读取|解析|提取|包含|包括|字段|来源|输入|上传|参考|关于/iu.exec(clause);
    return boundary?.index === undefined ? clause : clause.slice(0, boundary.index);
  });
}

function artifactCreationDeliveryTarget(text: string): string {
  const clause = artifactCreationClause(text);
  // These terms switch from naming the output to describing its contents,
  // sources, or fields.  Only the preceding target can determine its format.
  const boundary = /[，,。；;\n]|基于|根据|来自|从|读取|解析|提取|包含|包括|字段|来源|输入|上传|参考|关于/iu.exec(clause);
  return boundary?.index === undefined ? clause : clause.slice(0, boundary.index);
}

function artifactCreationClause(text: string): string {
  const matches = [...text.matchAll(/\b(?:make|create|build|generate|produce|deliver|write|export|design|implement|materialize|form)\b|做|制作|创建|生成|形成|产出|输出|交付|写|设计|实现|搭建|构建|导出|落成/giu)];
  const last = matches.at(-1);
  return last?.index === undefined ? text : text.slice(last.index);
}

function artifactTransformationOutputClause(text: string): string {
  const matches = [...text.matchAll(/\b(?:to|into|as)\b|转成|转为|转换成|转换为|导出为|输出为/giu)];
  const last = matches.at(-1);
  return last?.index === undefined ? text : text.slice(last.index + last[0].length);
}

function detectArtifactKindSignal(text: string): ArtifactKind {
  if (/(?:\b(?:html|web\s?page|webpage|landing\s?page|site|website|frontend|ui)\b|网页|页面|首页|登录页|落地页|站点|网站|前端|界面)/iu.test(text)) return "html";
  if (/(?:pptx?|slides?|deck|presentation|幻灯片|演示文稿|课件)/iu.test(text)) return "presentation";
  if (/(?:pdf|docx?|word|document|markdown|md|txt|文档|报告书|(?:总结|报告|方案|说明|文稿|材料).{0,8}文件|文件.{0,8}(?:总结|报告|方案|说明|文稿|材料))/iu.test(text)) return "document";
  if (/(?:xlsx?|excel|spreadsheet|sheet|csv|表格|工作簿)/iu.test(text)) return "spreadsheet";
  if (/(?:png|jpe?g|webp|image|visual|canvas|poster|artwork|art\s?piece|visual\s?study|海报|图片|图像|视觉|画布)/iu.test(text)) return "image";
  if (/(?:\b(?:aac|flac|m4a|mp3|oga|ogg|opus|wav|weba)\b|audio\/(?:aac|flac|mpeg|mp4|ogg|wav|webm)|音频文件|音频)/iu.test(text)) return "audio";
  // Code-like vocabulary is intentionally handled only by
  // explicitArtifactFormatKind() over the delivery target.  It frequently
  // occurs in source schemas and business fields and is not an output-format
  // declaration on its own.
  if (/(?:\b(?:report|summary|brief|memo|proposal|assessment)\b|报告|总结|简报|备忘录|方案|评估|评价材料)/iu.test(text)) return "document";
  return "none";
}

function explicitNativeArtifactMutationRequested(value: string): boolean {
  return /(?:\b(?:edit|modify|update|revise|repair|fix|restyle|redesign|reformat|retouch|crop|resize|replace|remove|delete|insert|append|rename|reorder|sort|filter|apply)\b|修改|更改|改动|改为|改成|调整|优化|修复|更正|美化|重设计|重新排版|改版|替换|删除|移除|新增|添加|插入|重命名|排序|筛选|套用|应用|统一.{0,8}(?:视觉|主题|风格|样式|版式|布局|配色|颜色|字体|背景)|(?:^|[，,。；;\n])\s*(?:请|麻烦|帮(?:我)?|给我|替我|需要|要|想要|希望|继续|务必|把|将)?\s*.{0,48}(?:改一下|改一改|改改|改得?|做得?|制作得?).{0,16}(?:更好|更专业|高级|高端|高大上|清晰|美观|丰富|精简|科技感))/iu.test(value);
}

function inferSourceNeedFromIntent(text: string): SourceNeed {
  if (/(?:\bapi\b|接口|入参|出参|参数|数据表|工商|法定代表人|统一社会信用代码|注册资本|经营范围)/iu.test(text)) {
    return "source_grounded";
  }
  if (/(?:strict source|official source|authoritative|标准全文|官方|权威|严格来源|精确条款|逐条核验)/iu.test(text)) {
    return "strict_user_source";
  }
  if (/(?:source[- ]grounded|source[_ -]summary|source[_ -]urls?|source\s+evidence|research|lookup|cite|citation|standard|policy|regulation|rating|certification|public\s+sources?|web\s+sources?|internet|来源|调研|检索|引用|标准|政策|法规|评级|认证|出处|互联网|联网|网上|公开资料|公开材料|公开信息)/iu.test(text)) {
    return "source_grounded";
  }
  if (hasFreshExternalLookupNeed(text)) return "lookup_lite";
  // A specific named external fact does not become safe to answer from model
  // memory merely because the user omitted words such as "search" or
  // "source". Keep this category deliberately structural: a factual question
  // plus an external-entity signal, never a product-, provider-, or phrase-
  // specific allowlist.
  if (HEADCOUNT_EXTERNAL_FACT_QUESTION_PATTERN.test(text)) {
    return "source_grounded";
  }
  if (QUANTIFIED_EXTERNAL_FACT_QUESTION_PATTERN.test(text) && EXTERNAL_ENTITY_SIGNAL_PATTERN.test(text)) {
    return "source_grounded";
  }
  if (SPECIFIC_EXTERNAL_FACT_QUESTION_PATTERN.test(text) && EXTERNAL_ENTITY_SIGNAL_PATTERN.test(text)) {
    return "source_grounded";
  }
  return "none";
}

function researchPolicyForIntentText(
  text: string,
  sourceNeed: SourceNeed,
  selectedSourceKinds: readonly SourceKind[] | undefined,
): ResearchPolicy | undefined {
  if (sourceNeed === "none") return undefined;
  // Evidence strength cannot select a channel. Before admission only an
  // explicit web request enables web policy; execution uses the exact source
  // kinds already authorized by the leaf binding, including mixed sources.
  const webSelected = selectedSourceKinds === undefined
    ? explicitlyRequestsWebResearch(text)
    : selectedSourceKinds.includes("web");
  if (!webSelected) return undefined;
  const freshnessNeed = hasFreshExternalLookupNeed(text)
    ? "current"
    : "none";
  if (sourceNeed === "strict_user_source") {
    return researchPolicy("strict", 2, 5, "official_required", freshnessNeed);
  }
  if (sourceNeed === "lookup_lite") {
    return researchPolicy("opportunistic", 1, 2, "quality_weighted", "current");
  }
  if (
    /(?:if available|when available|otherwise use|可用则用|能找到.{0,12}就用|找不到.{0,12}(?:靠|用|基于).{0,12}(?:知识|经验)|允许使用|可以使用|可参考|互联网能找到)/iu
      .test(text)
  ) {
    return researchPolicy("opportunistic", 1, 3, "quality_weighted", freshnessNeed);
  }
  return researchPolicy("bounded", 2, 5, "quality_weighted", freshnessNeed);
}

function researchPolicy(
  depth: ResearchPolicy["depth"],
  maxSearches: number,
  maxFetches: number,
  authorityNeed: ResearchPolicy["authorityNeed"],
  freshnessNeed: ResearchPolicy["freshnessNeed"],
): ResearchPolicy {
  return {
    schema: "agentloop.researchPolicy/v1",
    depth,
    maxSearches,
    maxFetches,
    authorityNeed,
    freshnessNeed,
    sourcePreference: [
      "direct_or_primary_sources_when_relevant_and_accessible",
      "reputable_independent_or_industry_sources",
      "cross_checked_secondary_sources",
      "low_quality_or_unattributed_sources_only_as_discovery_leads",
    ],
    lowValueSourceSignals: [
      "empty_or_tiny_body",
      "browser_upgrade_or_login_page",
      "http_error_or_forbidden",
      "aggregated_qa_or_copied_snippet_without_primary_url",
    ],
    stopWhen: [
      "source_summary_and_source_urls_are_recorded",
      "verified_partial_unverified_claims_are_separated",
      "missing_or_unverified_facts_are_explicit_caveats",
      "bounded_search_and_fetch_budget_is_spent",
    ],
  };
}

function matchedArtifactActions(text: string): string[] {
  return matchSignals(text, [
    ["make", /\b(?:make|create|build|generate|produce|deliver|write|export|convert|design|implement|materialize|form)\b/iu],
    ["repair", /\b(?:fix|repair|edit|update|correct|regenerate|rebuild|open|inspect|check)\b|修复|修改|更改|改动|改为|改成|更正|重新生成|重做|打开|检查|查看|乱码|不可读|打不开/iu],
    ["transform", /\b(?:convert|merge|combine|concatenate|join|split|rotate|encrypt|decrypt|watermark|compress|resize|transcode)\b|合并|拼接|拆分|分割|旋转|加密|解密|加水印|压缩|缩放|转码|转换|转成|转为/iu],
    ["make_zh", /做|制作|创建|生成|形成|产出|输出|交付|写|设计|实现|搭建|构建|导出|落成|转换|转成|转为|转/iu],
  ]);
}

function matchedArtifactSurfaces(text: string): string[] {
  return matchSignals(text, [
    ["format", /\.(?:png|pdf|md|markdown|html|svg|jpe?g|webp|gif|docx?|pptx|xlsx|csv|json|txt|wav)\b|\b(?:png|pdf|markdown|html|svg|jpe?g|webp|gif|docx?|word|pptx|xlsx|excel|csv|json|txt|wav)\b|音频文件|音频/iu],
    ["browser_ui", /\b(?:web\s?page|webpage|landing\s?page|site|website|frontend|ui)\b|网页|页面|首页|登录页|落地页|站点|网站|前端|界面/iu],
    ["artifact", /\b(?:artifact|file|dashboard|report|document|presentation|slides?|deck|canvas|poster|artwork|image|visual|app)\b|文件|档案|产物|报告|看板|材料|课件|演示|幻灯片|海报|图片|图像|视觉|画布|应用/iu],
  ]);
}

function matchedConversationAnswerSignals(text: string): string[] {
  return matchSignals(text, [
    ["explain", /\b(?:explain|describe|tell me|what is|how to|why|compare|review)\b|解释|说明|介绍|告诉我|怎么|如何|为什么|对比|评价/iu],
    ["snippet", /代码片段|示例代码|复制运行|可复制|方案|思路|建议/iu],
  ]);
}

function matchedSourceSignals(text: string): string[] {
  return [
    ...matchSignals(text, [
    ["strict", /strict source|official source|authoritative|标准全文|官方|权威|严格来源|精确条款|逐条核验/iu],
    ["source_grounded", /source[- ]grounded|source[_ -]summary|source[_ -]urls?|source\s+evidence|research|lookup|cite|citation|standard|policy|regulation|rating|certification|public\s+sources?|web\s+sources?|internet|来源|调研|检索|引用|标准|政策|法规|评级|认证|出处|互联网|联网|网上|公开资料|公开材料|公开信息/iu],
    ]),
    ...(hasFreshExternalLookupNeed(text) ? ["fresh"] : []),
  ];
}

// Keep the temporal vocabulary used for source need, research policy, and
// diagnostic signals in one place.  A bounded recent period still needs a
// live source even when the user does not explicitly say "search" or "web".
const FRESH_LOOKUP_PATTERN = /(?:latest|current|today|recent|最新|当前|今天|最近|近期|近\s*(?:一)?周|过去\s*(?:一)?周|近\s*七天|过去\s*七天|市场价格|价格|报价|行情|多少钱)/iu;
const LOCAL_EXECUTABLE_CONTRACT_REFERENCE_PATTERN = /(?:\b(?:load|inspect|read)\b|加载|读取|确认|查看).{0,48}(?:\b(?:skill|tool|renderer|render(?:er)?|schema|enum|parameter|capabilit(?:y|ies))\b|渲染(?:器|\s*schema|契约)?|合法参数|设计轴|工具|技能)/iu;

/**
 * Freshness can qualify either an external fact ("current price") or a
 * Runtime-owned contract ("load the current renderer schema"). The latter is
 * acquired through the already-authorized Skill/Tool interface, not web
 * research, and must not create a fictitious source-grounding requirement.
 */
function hasFreshExternalLookupNeed(text: string): boolean {
  return FRESH_LOOKUP_PATTERN.test(text) && !LOCAL_EXECUTABLE_CONTRACT_REFERENCE_PATTERN.test(text);
}
const SPECIFIC_EXTERNAL_FACT_QUESTION_PATTERN = /(?:\b(?:what|who|where|when|which)\s+(?:is|are|was|were|does|did)\b|是什么|指什么|什么意思|谁是|何时|什么时候|哪(?:个|些|家|项)|介绍一下|说明一下)/iu;
const HEADCOUNT_EXTERNAL_FACT_QUESTION_PATTERN = /(?:\b(?:headcount|employee\s+count|total\s+(?:employees?|staff|workers?))\b|(?:查(?:查|一下)?|查询|看(?:看|一下)?|统计|了解)?.{0,24}(?:员工(?:数|人数|总数)?|职工(?:数|人数|总数)?|在岗(?:员工|职工)?人数|人员规模|人力资源.{0,8}人数|有多少人|多少(?:名|位)?(?:员工|职工|人员)))/iu;
const QUANTIFIED_EXTERNAL_FACT_QUESTION_PATTERN = /(?:\b(?:how\s+many|headcount|employee\s+count|total\s+(?:employees?|staff|workers?))\b|(?:有|共|总共|合计|现在|当前)?.{0,12}(?:多少|几名|几位|几人|人数|员工数|职工数|人员规模|在岗人数|总人数|总数))/iu;
const EXTERNAL_ENTITY_SIGNAL_PATTERN = /(?:\d{2,}|["“”'][^"“”']{2,}["“”']|\b(?:company|corporation|group|organization|institution|agency|project|program|initiative|policy|standard|product|model)\b|集团|公司|机构|组织|部门|协会|学校|医院|项目|工程|计划|行动|政策|标准|产品|型号)/iu;

function matchSignals(text: string, patterns: readonly [string, RegExp][]): string[] {
  return patterns.flatMap(([id, pattern]) => pattern.test(text) ? [id] : []);
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, " ").trim();
}

function normalizePreservingCase(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}
