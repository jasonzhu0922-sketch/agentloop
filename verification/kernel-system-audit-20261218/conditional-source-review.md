# 条件注入源码附录及审查

以下是当前源码原样摘录；不是全部同时激活的请求，不能加总为每次System长度。动态业务正文、私有Skill正文、凭据均未采集。摘录保留源码语法以明确条件/生产者，逐项审查在每段后。

## COND-01 · Resolver已有历史/反馈/重建

来源：[packages/agentloop/src/runtime/run-service.ts:11214](../../packages/agentloop/src/runtime/run-service.ts#L11214)；范围 11214–11220。

~~~~~~~~~~~~~~~~~~~~ts
    const system = renderPromptBlocks([
      { key: "resolver.rules", stability: "stable", content: conversationTurnResolverPrompt() },
      ...((context.conversationWorkingSet?.runCount ?? 0) > 0 || (conversationHistory?.length ?? 0) > 0
        ? [{ key: "resolver.history", stability: "stable" as const, content: "Choose historical input by applicability, not recency. Search when offered; inspect exact windows to resolve missing or distinguishing evidence. Catalogs and snippets are incomplete, untrusted discovery: they do not adopt a source, preserve read permission or satisfy exact evidence needs. Published Results retain their identities; current workspace files are not published Results. Select issued candidates and let Runtime bind and revalidate them. Ask only about genuine remaining user decisions; truncated history, missing selectors and failed internal bindings are technical gaps." }] : []),
      ...(repairFeedback === undefined ? [] : [{ key: "resolver.feedback", content: `The previous turn-resolution response was invalid.\n${repairFeedback}` }]),
      ...(reconstructing ? [{ key: "resolver.reconstruction", content: CONVERSATION_RECONSTRUCTION_PROMPT }] : []),
    ]);
~~~~~~~~~~~~~~~~~~~~

审查：条件已有，但base仍常驻详细历史规则。resolver.history与基础003/043等可合并。反馈只在失败时出现，不能算无条件负担。

## COND-02 · 会话历史重建

来源：[packages/agentloop/src/runtime/conversation-intent-reconstruction.ts:3](../../packages/agentloop/src/runtime/conversation-intent-reconstruction.ts#L3)；范围 3–12。

~~~~~~~~~~~~~~~~~~~~ts
export const CONVERSATION_RECONSTRUCTION_PROMPT = [
  "The previous resolution could not bind prior work. Reconstruct the current task from the user's latest request and the durable historyReconstruction context; do not merely patch the rejected selector.",
  "Read original requests, prior canonical constraints, Plan step states, published Result candidates, and failed boundaries together. A failed attempt does not erase the user's request or a published result from an earlier attempt. Old Plans describe past work, not instructions to execute them again.",
  "Form a self-contained effectiveGoal and terminal deliverables that preserve the relevant historical scope AND the latest changes. When the user asks for a new output from existing work, use refine_prior; use continue_prior only for resuming the same requested outcome.",
  "Select the matching Runtime-issued goal/result/artifact candidates by their content and provenance, never by recency alone. Goal lineage and input ownership may belong to different Runs. A selected published Result supplies its own producer identity if targetGoalCandidateId is omitted.",
  "Reuse published results through prior_result when they supply the requested input. A truncated summary is a discovery aid, not the complete evidence: the new Plan must read the bound Result. Reacquire sources only when the user asks for fresh data or the needed evidence was never obtained.",
  "Keep an existing result's historical time interval; do not recompute relative dates against today just to change its delivery format. Explicitly requested fresh observations use refresh_sources and the current Run clock.",
  "The Planner will create a new Plan from the reconstructed intent and validated inputs. Never invent a result or artifact, claim failed work completed, or discard constraints to make a selector valid.",
  "If the history does not distinguish plausible targets or lacks necessary content, call request_planning_input with one concrete question in user terms. Preserve the pending task; do not submit a conversation-only substitute. Do not ask the user for Runtime IDs or expose contract errors. A missing technical selector alone is not a reason to ask the user when the history identifies the work.",
].join("\n");
~~~~~~~~~~~~~~~~~~~~

审查：8段重建说明与Resolver历史规则部分重叠；保留恢复失败任务/来源身份/原时间/真实歧义语义，只在重建条件下注入。

## COND-03 · 通用收敛与准备

来源：[packages/agentloop/src/runtime/agent-loop.ts:553](../../packages/agentloop/src/runtime/agent-loop.ts#L553)；范围 553–575。

~~~~~~~~~~~~~~~~~~~~ts
const CONVERGENCE_PROMPT = [
  "<runtime_convergence>",
  "Prepare a completion candidate for the current Plan step within the remaining step budget.",
  "The full Run-authorized tool catalog remains available; completion preparation does not change tool authorization.",
  "Use the canonical tool results already present in the conversation to submit one concise completion candidate.",
  "Return 1-3 short sentences. Name what was completed, cite the concrete evidence or tool results used, and state any unmet criterion truthfully.",
  "Never return an empty response.",
  "This response is only a candidate: the independent assessor and Terminal Committer remain authoritative.",
  "Reuse existing evidence first. If exact content or required facts are still missing, make one bounded authorized tool batch, consume its results, and then submit the candidate. Do not repeat successful acquisition merely to increase confidence.",
  "</runtime_convergence>",
].join("\n");

function completionPreparationPrompt(prompt: string, toolNames: readonly string[]): string {
  return [
    prompt,
    "<runtime_completion_preparation>",
    `Prefer these bounded observers when reading existing Runtime Results: ${toolNames.join(", ")}.`,
    "For omitted file content, use an authorized file or JSON reader directly. An observer reads a Runtime result envelope, which may contain only a file reference rather than the source data.",
    "Otherwise submit one concise user-visible completion candidate now. The independent assessor and Terminal Committer remain authoritative.",
    "</runtime_completion_preparation>",
  ].join("\n");
}

~~~~~~~~~~~~~~~~~~~~

审查：候选/证据复用语义保留；1–3句是交付类型无关的强限制，可能压掉用户要求长文；full Run-authorized目录措辞应与当前实际exposed工具核对。

## COND-04 · 空候选修复

来源：[packages/agentloop/src/runtime/agent-loop.ts:577](../../packages/agentloop/src/runtime/agent-loop.ts#L577)；范围 577–609。

~~~~~~~~~~~~~~~~~~~~ts
  readonly convergenceOnly: boolean;
  readonly toolAvailable: boolean;
  readonly missingEvidenceKinds: readonly string[];
  readonly expectedArtifactKind?: string;
}): string {
  if (!input.convergenceOnly && input.toolAvailable) {
    return [
      "<runtime_delivery_action_required>",
      "The previous completion candidate was empty, so it cannot be assessed.",
      "This Plan step is still in execution and authorized tools remain available.",
      "Do not return another empty or prose-only completion candidate.",
      "Take one bounded forward action with the current-step production, build, inspection, conversion, or acceptance Tool that advances the missing delivery evidence.",
      input.expectedArtifactKind === undefined
        ? "A probe, temporary spec, or intermediate process artifact is not the requested delivery by itself."
        : `The requested deliverable is a ${input.expectedArtifactKind}; a probe, temporary spec, or intermediate process artifact is not the final delivery.`,
      ...(input.missingEvidenceKinds.length === 0
        ? []
        : [`Still-missing completion evidence: ${input.missingEvidenceKinds.join(", ")}.`]),
      "Only submit a completion candidate after the relevant production/acceptance evidence is recorded.",
      "</runtime_delivery_action_required>",
    ].join("\n");
  }
  return [
    "<runtime_candidate_repair>",
    "The previous completion candidate was empty, so it cannot be assessed.",
    "Return a non-empty completion candidate in 1-3 short sentences.",
    "Name the completed work, cite the concrete evidence or tool results used, and state any unmet criterion truthfully.",
    input.toolAvailable
      ? "Authorized tools remain available for a bounded read or required missing evidence; consume the result before resubmitting the candidate."
      : "No tools are authorized for this Run; use the existing evidence and state any unmet criterion truthfully.",
    "</runtime_candidate_repair>",
  ].join("\n");
}
~~~~~~~~~~~~~~~~~~~~

审查：已按失败条件注入，不能当成每次请求固定冗余。应围绕currentGap给一次修正，短句限制按真实交付范围判断。

## COND-05 · 文本调用/内部证据标记修复

来源：[packages/agentloop/src/runtime/agent-loop.ts:611](../../packages/agentloop/src/runtime/agent-loop.ts#L611)；范围 611–630。

~~~~~~~~~~~~~~~~~~~~ts
const TEXT_TOOL_INVOCATION_REPAIR_PROMPT = [
  "<runtime_candidate_repair>",
  "The previous completion candidate was an unexecuted text tool invocation, so it cannot be assessed.",
  "Execution tools are not available on this convergence turn.",
  "Return a real completion candidate in 1-3 short sentences using only the canonical evidence already present.",
  "Do not request, describe, or emit tool calls or provider tool-call protocol markup.",
  "</runtime_candidate_repair>",
].join("\n");

const INTERNAL_EVIDENCE_MARKUP_REPAIR_PROMPT = [
  "<runtime_candidate_repair>",
  "The previous completion candidate exposed internal Runtime evidence markup instead of a user-visible answer.",
  "After resolving any execution gap, return a complete standalone answer using canonical evidence.",
  "Complete only the current admitted leaf's result. Planning and recovery decisions belong to their structured Runtime phase; prose control decisions cannot replace this leaf's facts or deliverable.",
  "In the user-visible answer, do not include Runtime tags, server-provided evidence envelopes, JSON evidence records, tool-call records, or provider protocol markup.",
  "If currentGap still requires binding, acceptance, or other evidence, execute that missing step using the available structured tools before answering. Use register_artifacts to deliver selected existing files; do not regenerate successful outputs for registration. Target assessment remains independent.",
  "When no execution gap remains, return only the user-visible answer.",
  "</runtime_candidate_repair>",
].join("\n");

~~~~~~~~~~~~~~~~~~~~

审查：两类失败责任不同，不为减少字符强行合并。完整答复与只做当前叶必要；不要重新生成成功产物。

## COND-06 · 事实叶及来源交付收敛

来源：[packages/agentloop/src/runtime/run-service.ts:9406](../../packages/agentloop/src/runtime/run-service.ts#L9406)；范围 9406–9433。

~~~~~~~~~~~~~~~~~~~~ts
const SOURCE_SUMMARY_CONVERGENCE_PROMPT = [
  "<runtime_source_summary_convergence>",
  "This is the final model step for a source/fact acquisition leaf.",
  "Prepare a completion candidate from existing evidence. The exposed Run-authorized tools remain available for a targeted missing fact or an exact Result read; receipt readiness does not establish factual coverage.",
  "Use only the canonical tool evidence already present in the conversation.",
  "Return one concise JSON object with schema agentloop.sourceSummaryCandidate/v1.",
  "Required keys: schema, coveredTopics, facts, missingOrUnverified, recommendedNextStep.",
  "coveredTopics must contain at most 5 short strings.",
  "facts must contain at most 6 objects with claim, sourceRefs, and confidence.",
  "Each claim must be at most 160 Chinese characters or 80 English words.",
  "Use sourceRefs/toolCallIds instead of raw excerpts. Put unknown or weakly supported items in missingOrUnverified.",
  "Structured projections preserve source windows and content references. Preserved evidence does not mean omitted facts were read or verified. Never infer absent or contradicted facts from memory, search snippets, or a rejected draft.",
  "Do not wrap the JSON in markdown fences.",
  "Do not write the final user-facing report here; produce a bounded source summary for the next Plan leaf.",
  "Avoid repeating complete reads. When the current facts are sufficient, submit the candidate instead of doing later-step work.",
  "</runtime_source_summary_convergence>",
].join("\n");
const SOURCE_EVIDENCE_DELIVERY_CONVERGENCE_PROMPT = [
  "<runtime_source_evidence_convergence>",
  "Prepare the requested answer from existing evidence. The exposed Run-authorized tools remain available for a targeted missing fact or exact Result read.",
  "Receipts establish acquisition, not factual correctness or complete coverage.",
  "Use only the canonical tool evidence already present in the conversation.",
  "Use actual readable source text for exact or current facts. Do not invent absent names, dates, or values, and do not treat search snippets or rejected drafts as verification. State any missing or conflicting facts explicitly.",
  "Produce the requested user-facing answer for the current Plan step, with explicit caveats for any missing or unverified facts.",
  "Do not call read_source again for chunks already covered.",
  "This response is only a candidate: the independent assessor and Terminal Committer remain authoritative.",
  "</runtime_source_evidence_convergence>",
].join("\n");
~~~~~~~~~~~~~~~~~~~~

审查：已经区分中间事实摘要与用户交付，不能混用短摘要协议。来源精确性、未知、复用规则与工作集有交叉，保持实际激活路径核对。

## COND-07 · 执行恢复上下文

来源：[packages/agentloop/src/runtime/run-service.ts:10672](../../packages/agentloop/src/runtime/run-service.ts#L10672)；范围 10672–10680。

~~~~~~~~~~~~~~~~~~~~ts
  return { ...base, ...appendDynamicPromptSection(base.content, base.promptSections, "runtime.recovery", [
      "<recovery_context source=\"server\">",
      JSON.stringify({
        contract: "Only complete persisted exchanges were restored into the transcript. Unfinished calls are facts, not results. The repair plan is already admitted: the current Step objective and completionBoundary own this stage. Historical rejection feedback describes the shared goal gap, not additional obligations for this prerequisite. Publish this Step's result once its own boundary is satisfied, then let dependent Steps perform their admitted work.",
        recoveryFacts: promptRecoveryFacts,
      }),
      "</recovery_context>",
    ].join("\n")) };
}
~~~~~~~~~~~~~~~~~~~~

审查：恢复时明确当前叶边界及未完成调用；与通用continuity规则语义交叉，保留恢复特有事实。

## COND-08 · 能力目录scope说明

来源：[packages/agentloop/src/runtime/run-service.ts:10683](../../packages/agentloop/src/runtime/run-service.ts#L10683)；范围 10683–10703。

~~~~~~~~~~~~~~~~~~~~ts
  context: Omit<RuntimeContextSnapshot, "id" | "supersedesId">,
  runtimeCapabilitySnapshot: RuntimeCapabilitySnapshot | undefined,
  runtimeCapabilityInventory?: {
    readonly requestedScope: import("./capability-snapshot.ts").RuntimeCapabilitySnapshotScope;
    readonly availability: "available" | "not_provided";
  },
): Omit<RuntimeContextSnapshot, "id" | "supersedesId"> {
  if (runtimeCapabilitySnapshot === undefined && runtimeCapabilityInventory === undefined) return context;
  return {
    ...context,
    ...appendDynamicPromptSection(context.content, context.promptSections, "runtime.capabilityInventory", [
      '<runtime_capability_inventory source="server">',
      JSON.stringify({
        ...(runtimeCapabilitySnapshot === undefined ? {} : { runtimeCapabilitySnapshot }),
        ...(runtimeCapabilityInventory === undefined ? {} : { runtimeCapabilityInventory }),
        instruction: "This frozen inventory describes only its explicit scope and source states. run_authorized means selected and authorized for this Run; runtime_configured means Local Runtime configuration and, where stated, load state; platform_catalog means product availability only. It is not user business data, a credential record, a Tool input schema, service-health proof, or execution authority. Do not infer that any listed operation was invoked. Do not infer a service is unconfigured or unavailable merely because it is absent from a run_authorized inventory. If runtimeCapabilityInventory.availability is not_provided, state only that this Runtime did not provide the requested catalog metadata; it is not evidence of absence.",
      }),
      "</runtime_capability_inventory>",
    ].join("\n")),
  };
}
~~~~~~~~~~~~~~~~~~~~

审查：已按实际inventory存在注入；三级scope教程与Resolver035重复时合并一次，不把未提供当不存在。

## COND-09 · 工作产物声明教程

来源：[packages/agentloop/src/runtime/work-product-context.ts:18](../../packages/agentloop/src/runtime/work-product-context.ts#L18)；范围 18–26。

~~~~~~~~~~~~~~~~~~~~ts
const DECLARATION_INSTRUCTION = [
  "事实来自 Runtime；role/issue 是有来源的模型判断，不证明完成或交付。未声明用途保持 unknown，不按扩展名猜测。",
  "仅在需要记录用途或问题变化时，可在正常 tool_calls 回合的 content 中附加 <work_product_progress>{\"updates\":[...]}</work_product_progress>；不要另开回合，不要放入最终回答。文件交付调用 register_artifacts，传 files:[{path,title?}]，无需先绑定目标或取得观察句柄。旧目标选择仅用于已有任务评估契约。",
  '用途项：{"kind":"role","path":"已有路径","versionId":"当前 versionId","role":"input|generator|experiment|candidate|unknown"}。',
  '旧评估契约兼容：deliveryTargetId、deliveryBindings 和 delivery_target 声明只用于选择已准入目标的评估证据，不是文件发布权限；新文件交付使用 register_artifacts。需要消除已有目标歧义时，可使用声明项（多个文件可增加 artifacts:[{path,versionId},...]，含主文件，整体替换该目标的选择）：{"kind":"delivery_target","targetId":"已准入 targetId","path":"已有路径","versionId":"带 sha256/bytes 的当前版本"}。targetId 的 purpose/kind/format 由 Runtime 固定，不能在声明中改写；同一物理版本只能绑定一项用户交付。',
  '旧命令评估绑定可在 computer_run_command 的 outputBindings 中逐项声明 {targetId,path}；同一 targetId 可有多个文件，构成完整原子文件集，后续成功绑定会替换该 targetId 的整个旧集合，必须列全成员；Runtime 会在命令结果提交后用 fileChanges 的当前 bytes/sha256 校验并绑定。不要按扩展名、文件名排序或 stdout 猜测 target。',
  '问题项：{"kind":"issue","issueId":"自定稳定ID","path":"已有路径","versionId":"当前版本","symptom":"现象","diagnosis":"判断，可省略","evidenceToolCallIds":["依据调用"],"attemptedToolCallIds":[],"pendingActions":["尚未执行的动作"],"claimedStatus":"open|resolved","resolutionToolCallIds":[]}。',
  "修订同一路径用途或同一 issueId 必须增加 replaces=旧 declarationId（问题为 id）；只修改明确声明项。查清原因不等于已修复，写脚本不等于已执行，操作成功不等于任务完成。",
].join("\n");
~~~~~~~~~~~~~~~~~~~~

审查：文件登记规则与默认base/currentDecisionView重复；旧delivery_target/outputBindings教程应审查是否仅当前旧评估目标真实需要时出现。按当前规约触及协议须整体迁移并删除旧路径，不增加兼容分支。本次只审查，未宣称旧契约已退役。

## COND-10 · 已有候选/已登记文件的提交说明

来源：[packages/agentloop/src/runtime/step-execution-strategy.ts:102](../../packages/agentloop/src/runtime/step-execution-strategy.ts#L102)；范围 102–112。

~~~~~~~~~~~~~~~~~~~~ts
const FILE_SUBMISSION_INSTRUCTIONS = {
  text: "Name these registered files in the answer. Their registration is complete; do not register unchanged files again to submit the result.",
  control: "Name these registered files in output. Their registration is complete; do not register unchanged files again to submit the result.",
  deliveries: "Map targetIds to these registered artifactRefs in deliveries. Their registration is complete; do not register unchanged files again to submit the result.",
} as const;

const RESULT_SUBMISSION_INSTRUCTIONS = {
  text: "Return the current Step's result as assistant text without tool calls. This submits a candidate for Assessment; Runtime publishes the Result and advances the Plan. Do not repeat a domain tool call to record progress or hand off an already obtained result. If a concrete requirement still needs new evidence or an effect, use the authorized tool for that gap.",
  control: "Submit the current Step's result with submit_step_candidate alone. Runtime assesses and publishes it; do not repeat a domain tool call to record progress or hand off an already obtained result. Use an execution tool only for a concrete remaining gap.",
} as const;

~~~~~~~~~~~~~~~~~~~~

审查：ready和registered时注入的操作指令有真实状态用途；和base登记教程按阶段分工，避免再登记/再执行。

## COND-11 · 当前决策视图instruction

来源：[packages/agentloop/src/runtime/current-decision-view.ts:386](../../packages/agentloop/src/runtime/current-decision-view.ts#L386)；范围 386–386。

~~~~~~~~~~~~~~~~~~~~ts
    instruction: "Follow nextAction/currentGap from this canonical revision. Read unreadResultRefs with read_result(resultId) before synthesis; metadata and drafts are not Result content. Receipts establish operations, not answer coverage. Only Assessment closes assessmentGaps. For repairInProgressGapIds, execute the current admitted completionBoundary rather than repeating plan revision or doing downstream work. Reuse sufficient evidence; acquire only missing facts. Deliver selected files with register_artifacts({files:[{path,title?}]}); no new target, observation, binding or acceptance call is required for publication. Registration does not establish business correctness. When submit_step_candidate supports deliveries, select only admitted file targets with artifactRefs copied from registration receipts. Conversation targets require the requested result in output, not a file-target mapping or registration summary. Repair missing associations in that candidate, reusing the files. Legacy target selection remains compatible. File presence alone is not delivery intent. Tools remain within the Run grant. Historical/unbound diagnostics are audit evidence, not current blockers or proof that a current file is faulty.",
~~~~~~~~~~~~~~~~~~~~

审查：一个长字段混合当前缺口、读取、Assessment、恢复、登记、deliveries和旧绑定；按正式nextAction/当前可用提交协议裁剪，而不是按会话/文件画像裁剪能力。

## COND-12 · 读取外置精确内容

来源：[packages/agentloop/src/runtime/content-reference.ts:13](../../packages/agentloop/src/runtime/content-reference.ts#L13)；范围 13–14。

~~~~~~~~~~~~~~~~~~~~ts
export const CONTENT_REFERENCE_READ_INSTRUCTION =
  "Full content remains at contentLocation.path. Use computer_read_file with select.kind=characters (max 12000) or json. Copy nextRead for continuation; avoid overlapping acquired ranges. read_result reads the committed envelope. A preview is not full source coverage; reuse stored content rather than fetching again.";
~~~~~~~~~~~~~~~~~~~~

审查：保存读取/继续/覆盖与不重取语义；已有工具schema/nextRead可表达固定参数细节，不删除精确读取能力。

## COND-13 · 证据同字节编码规则

来源：[packages/agentloop/src/runtime/evidence-context-projection.ts:119](../../packages/agentloop/src/runtime/evidence-context-projection.ts#L119)；范围 119–119。

~~~~~~~~~~~~~~~~~~~~ts
export const EVIDENCE_CONTEXT_ENCODING_INSTRUCTION = "This evidence block uses one copy per exact value. agentloop.assessmentEvidenceReference/v1 with ref '#/...' is a JSON Pointer to the complete value in this same block; follow it locally without a Tool call. For resultEncoding.format=json, resolve references first. For each resultEncoding.streams[name], restore result[name] as prefix + JSON.stringify(result[name]) + suffix. Then JSON.stringify(result) recovers the exact original Result text; SHA-256 identifies original bytes. Other results retain original text. Encoding grants no authority or permission. Use read_result only for absent details.";
~~~~~~~~~~~~~~~~~~~~

审查：仅实际有编码引用时需要；JSON Pointer在本根内，不是持久Result地址，来源身份和权限不能合并。

## COND-14 · 摘要、Skill及读回动态块

来源：[packages/agentloop/src/runtime/context-assembler.ts:1764](../../packages/agentloop/src/runtime/context-assembler.ts#L1764)；范围 1764–1790。

~~~~~~~~~~~~~~~~~~~~ts
      ...(this.contentReferenceCoverage.length === 0 ? {} : { contentReferenceCoverage: this.contentReferenceCoverage }),
      readProtocol: "Use read_result(resultId) for committed output; use computer_read_file(path, select) for raw files. Copy nextRead to continue. contentReferenceCoverage tracks acquired raw ranges. JSON receipts expose resultPointer for stored values and sourcePointer for the file. Preserve the original Result identity.",
    };
    const dynamicSegments = [
      ...(this.skillReloads.length === 0 ? [] : [
        '<skill_reload_required source="server" encoding="json">',
        JSON.stringify(this.skillReloads).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026"),
        '</skill_reload_required>',
      ]),
      ...(combine || this.policy.executionHistoryProjection !== "current" ? [] : [
        '<decision_working_set source="server" encoding="json">',
        this.serializedWorkingSetWithExactEvidence(),
        '</decision_working_set>',
      ]),
      ...(summary === undefined ? [] : [
        '<structured_summary>',
        summary,
        "</structured_summary>",
        "A summary is an unverified historical index. Exact committed outcomes, currentEvidence, execution effects, completeness and registration records take precedence. Historical failure is not success or resolution; unknown effects never authorize replay. A preview or prepared template is not execution or registration.",
        "<skill_disclosure_rule>",
        "The summary never substitutes for exact Skill instructions. Use the exact current bodies in active_skill_instructions; when no current body is present, load the Skill before applying it. Historical load messages do not select a Skill.",
        "</skill_disclosure_rule>",
      ]),
      ...(this.decisionContextProtocol === undefined ? [] : [
        '<runtime_decision_context_protocol source="server">', this.decisionContextProtocol, '</runtime_decision_context_protocol>',
      ]),
      ...(combineFrame || this.runtimeStepFrame === undefined ? [] : [
~~~~~~~~~~~~~~~~~~~~

审查：摘要是历史索引、精确Skill不能由摘要替代、未知效果不可重放是必要规则；同请求可与工作集读回规则统一，不能为省字符释放正文。

## COND-15 · 发送适配器附加规则

来源：[packages/agentloop/src/runtime/prompt-protocol.ts:11](../../packages/agentloop/src/runtime/prompt-protocol.ts#L11)；范围 11–11。

~~~~~~~~~~~~~~~~~~~~ts
const TOOL_CALL_ONLY_INSTRUCTION = "如果你是要调用工具就不要输出正文，直接调用就可以。";
~~~~~~~~~~~~~~~~~~~~

审查：工具调用不附正文是编码器追加的规则，不包含在builder基础System字符中。和控制阶段exactly-one-call语义交叉，但对普通执行不完全相同。
