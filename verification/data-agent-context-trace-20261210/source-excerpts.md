# Inspected source excerpts

Saved for this review. Kernel archive equality is recorded in review-summary.json.
Application source is the inspected checkout; no historical source snapshot is implied.

## node_modules/@zhujun/agentloop/dist/runtime/agent-loop.js:248-258

```text
248: const CONVERGENCE_PROMPT = [
249:     "<runtime_convergence>",
250:     "Prepare a completion candidate for the current Plan step within the remaining step budget.",
251:     "The full Run-authorized tool catalog remains available; completion preparation does not change tool authorization.",
252:     "Use the canonical tool results already present in the conversation to submit one concise completion candidate.",
253:     "Return 1-3 short sentences. Name what was completed, cite the concrete evidence or tool results used, and state any unmet criterion truthfully.",
254:     "Never return an empty response.",
255:     "This response is only a candidate: the independent assessor and Terminal Committer remain authoritative.",
256:     "Reuse existing evidence first. If exact content or required facts are still missing, make one bounded authorized tool batch, consume its results, and then submit the candidate. Do not repeat successful acquisition merely to increase confidence.",
257:     "</runtime_convergence>",
258: ].join("\n");
```

## node_modules/@zhujun/agentloop/dist/runtime/agent-loop.js:1075-1092

```text
1075:                 ? grantedMaterialized.completionPreparationDefinitions
1076:                 : [];
1077:             if (convergenceOnly) {
1078:                 convergenceRequested = true;
1079:                 const directive = pendingCandidateRepairDirective
1080:                     ?? pendingStructuredObservationSynthesisDirective
1081:                     ?? (completionPreparationDefinitions.length === 0
1082:                         ? convergencePrompt
1083:                         : completionPreparationPrompt(convergencePrompt, completionPreparationDefinitions.map((tool) => tool.name)));
1084:                 pendingCandidateRepairDirective = undefined;
1085:                 pendingStructuredObservationSynthesisDirective = undefined;
1086:                 contextAssembler.setRuntimeDirective(directive);
1087:                 await emit({
1088:                     type: "loop.convergence_requested",
1089:                     data: {
1090:                         step,
1091:                         maxSteps: options.maxSteps,
1092:                         convergenceGraceSteps: graceSteps,
```

## node_modules/@zhujun/agentloop/dist/runtime/agent-loop.js:2339-2362

```text
2339:                     }))].sort());
2340:                 const originals = latestToolEvidence.map(item => earlierEvidence.find(prior => observationProgressIdentity(prior) === observationProgressIdentity(item)))
2341:                     .map(item => ({ toolCallId: item.toolCallId, resultRef: item.resultRef }));
2342:                 if (observationSynthesisBasis === basis) {
2343:                     const completion = await reviewStalledWork(step, "unchanged_observation_after_synthesis_request");
2344:                     if (completion !== undefined)
2345:                         return completion;
2346:                     continue;
2347:                 }
2348:                 observationSynthesisBasis = basis;
2349:                 // Runtime windows may still contain only a receipt or a partial source.
2350:                 // Keep the ordinary authorized tools available for the first synthesis;
2351:                 // unchanged repetition still enters the existing review on the next pass.
2352:                 requestedConvergenceReason = repeatedRuntimeWindows
2353:                     ? undefined : "unchanged_observation_requires_synthesis";
2354:                 await emit({ type: "runtime.observation_synthesis_requested", data: { step, observationBasisDigest: observationBasis(toolEvidence), progressBasisDigest: basis, originalObservations: originals } });
2355:                 pendingStructuredObservationSynthesisDirective = [
2356:                     "The latest calls published the same scoped observations already available from these committed Results:", JSON.stringify(originals),
2357:                     "Reuse exact available values. For JSON reads inspect decisionWorkingSet.jsonReadState: values_omitted still needs its nextRead; absent_in_version is an observed missing pointer in that authorized file/SHA, not NULL, an empty value, another page or absence in the external source. Window completeness never proves task readiness. Preserve unmet criteria and the last useful continuation when changing strategy.",
2358:                     "Reusing an observation or publishing another file is not independent proof or a changed evidence basis. Address the actual current gap; if it needs changed inputs, scope or a temporal proof, declare that concrete change through the producer contract. Do not repeat unchanged acquisition to obtain a different receipt.",
2359:                 ].join("\n");
2360:                 contextAssembler.setRuntimeDirective(pendingStructuredObservationSynthesisDirective);
2361:             }
2362:             // A formal Skill slot is an explicit publication boundary. Verify its
```

## node_modules/@zhujun/agentloop/dist/runtime/context-assembler.js:251-258

```text
251:     setRuntimeDirective(value) {
252:         const normalized = value?.trim() || undefined;
253:         if (this.runtimeDirective === normalized)
254:             return;
255:         this.runtimeDirective = normalized;
256:         this.contextRevision += 1;
257:         this.invalidateSnapshot();
258:     }
```

## node_modules/@zhujun/agentloop/dist/runtime/context-assembler.js:1516-1520

```text
1516:             ...(this.runtimeDirective === undefined ? [] : [
1517:                 "<runtime_directive>",
1518:                 this.runtimeDirective,
1519:                 "</runtime_directive>",
1520:             ]),
```

## node_modules/@zhujun/agentloop/dist/runtime/context-assembler.js:1853-1877

```text
1853:     const value = parseJsonRecord(content);
1854:     if (value === undefined)
1855:         return undefined;
1856:     if (value.schema === "agentloop.mcpToolResult/v1") {
1857:         // MCP payloads may be action receipts, definitions or diagnostics, not
1858:         // just evidence facts. Preserve the protocol payload once, removing only
1859:         // exact duplicate text encodings. Canonical Results stay unchanged.
1860:         const raw = recordValue(value.raw);
1861:         if (raw === undefined)
1862:             return undefined;
1863:         const { structuredContent, content: blocks, isError, ...metadata } = raw;
1864:         const encoded = structuredContent === undefined ? undefined : JSON.stringify(structuredContent);
1865:         const retained = Array.isArray(blocks) ? blocks.filter(block => {
1866:             const item = recordValue(block);
1867:             return encoded === undefined || item?.type !== "text" || item.text !== encoded;
1868:         }) : blocks;
1869:         return JSON.stringify(omitUndefinedDeep({
1870:             schema: "agentloop.contextMcpToolResult/v1", serverKey: value.serverKey, toolName: value.toolName,
1871:             isError: value.isError === true || isError === true,
1872:             structuredContent, content: retained, metadata,
1873:             evidenceReceipt: value.evidenceReceipt,
1874:         }));
1875:     }
1876:     const commandView = projectCommandResult(value, identity);
1877:     if (commandView !== undefined)
```

## node_modules/@zhujun/agentloop/dist/runtime/run-service.js:4575-4598

```text
4575:         const storedEvents = await this.eventQueries.storedForRun(input.run.id);
4576:         const recoveryEvidenceBoundary = input.failedBoundary ?? input.canonicalGap;
4577:         const context = {
4578:             runId: input.run.id, userInput: input.run.input, action: input.action, plan: input.currentPlan,
4579:             includeJsonReadState: this.contextPolicy?.jsonReadState,
4580:             workspaceId: this.runWorkspaceRoot(input.run),
4581:             canonicalState: catalog.canonicalState, canonicalGap: input.canonicalGap,
4582:             failedBoundary: input.failedBoundary, events,
4583:             evidenceTimeline: persistedEvidenceTimeline(storedEvents, boundaryEvidenceCallIds(storedEvents, recoveryEvidenceBoundary)),
4584:             userAuthority: await this.userAuthority(input.run.id, catalog.canonicalState),
4585:             availableTools: catalog.availableToolSummaries,
4586:             availableCapabilities: [...planningCapabilitiesFromTools(catalog.availableToolSummaries, catalog.sources),
4587:                 ...planningCapabilitiesFromSkills(catalog.privateSkills)],
4588:             availableSkills: catalog.privateSkills.map(({ id, name, description }) => ({ id, name, description })),
4589:             availableResults: recoveryResultCards(results),
4590:             unresolvedActionEffects: await this.unresolvedUnsafeEffects(input.run.id, input.currentPlan?.id),
4591:             userResponses: (input.userResponses ?? []).map(({ actionId, response, createdAt }) => ({ actionId, response, createdAt })),
4592:         };
4593:         for (let attempt = pending === undefined ? started + 1 : started; attempt <= MAX_RECOVERY_PROPOSALS; attempt++) {
4594:             const revalidatePending = pending !== undefined && attempt === started;
4595:             if ((await this.runs.get(input.run.id))?.status !== "running") {
4596:                 throw new AppError("CANCELLED", "Run stopped before recovery proposal", 409);
4597:             }
4598:             if (!revalidatePending)
```

## node_modules/@zhujun/agentloop/dist/runtime/run-service.js:8710-8723

```text
8710:             "Work only on the current admitted Plan step.",
8711:             USER_AUTHORITY_INSTRUCTION,
8712:             USER_DELIVERY_SCOPE_INSTRUCTION,
8713:             "The admitted step bounds authorized work; it does not make inferred presentation requirements into user requests. Use userAuthority.originalUserInput, accepted amendments and answered HIL choices to determine the final answer's scope. Do not continue querying merely to supply an unrequested caveat, comparison or audit appendix once the requested answer is supported.",
8714:             "The runtime owns authorization, persistence, assessment, Plan progression, and terminal completion.",
8715:             "An answered Human-in-the-Loop selection recorded in decisionLedger is the user's final decision for its scope. Follow it exactly in subsequent reasoning and tool calls; do not reinterpret, replace, or silently broaden it. If it must change, request a new Human-in-the-Loop decision.",
8716:             "Unless the user explicitly requests another language, all user-facing natural-language output must be in Simplified Chinese. Preserve code, commands, paths, API fields, and proper nouns in their original form.",
8717:             "Use loopStepFrame for model-step continuity and planStepHandoffFrame for Plan-step continuity when present; preserve reusable evidence without executing a future stage unless it is explicitly part of the current boundary.",
8718:             "Do not perform work reserved for a pending downstream Plan step unless the current step objective or success criteria explicitly require that same artifact.",
8719:             "Before any next action, assess its expected marginal benefit to an unmet current-step success criterion. Take an authorized action only when it materially improves the available evidence or acceptance state; otherwise directly submit a concise completion candidate with explicit caveats rather than continuing for its own sake.",
8720:             "For research and analysis, use relevant available source material to answer within its supported scope. Separate source statements from your inference and disclose material limitations. Search further for a consequential missing fact, contradiction, freshness need, or explicit source/verification constraint, not merely to independently verify every source statement or fill optional background fields.",
8721:             "Your response without tool calls is only a completion candidate and may be rejected with repair feedback.",
8722:             ...(finalDelivery && !clarificationOnly ? [
8723:                 "This step produces the final user-facing summary. Its completion candidate must be non-empty, self-contained, and fulfill the user's requested content and scope. Lead with the answer and scale detail to the question; a simple factual lookup normally needs one or two sentences. Consider richer Markdown expression (tables or charts) only in that final completion candidate, when useful for the user's needs; keep tool-call commentary and progress updates concise. Give complex analyses the depth requested and do not replace their substance with an execution-status summary. For a workspace artifact, a concise delivery summary is sufficient. Keep claims grounded in concrete evidence or tool results, with concise user-meaningful source attribution where needed. Internal traceability does not require displaying execution receipts, internal identifiers, hashes, SQL, or an audit narrative; provide those details when the user requests provenance, audit, or debugging. State limitations that materially affect the answer, without adding boilerplate caveat sections.",
```

## node_modules/@zhujun/agentloop/dist/runtime/prompt-protocol.js:1-52

```text
1: import { assertModelPromptSections } from "./prompt-sections.js";
2: const TOOL_CALL_ONLY_INSTRUCTION = "如果你是要调用工具就不要输出正文，直接调用就可以。";
3: export function encodeOpenAICompatiblePrompt(invocation, placement, layout = "legacy") {
4:     assertModelPromptSections(invocation);
5:     if (!["legacy", "stable-prefix-v1", "history-prefix-v1"].includes(layout))
6:         throw new TypeError("Invalid prompt layout");
7:     if (layout !== "legacy" && placement !== "system")
8:         throw new TypeError(`${layout} requires system placement`);
9:     const adopted = layout !== "legacy" && invocation.runtimeContext?.promptSections !== undefined
10:         ? layout : "legacy";
11:     const context = invocation.runtimeContext === undefined
12:         ? undefined
13:         : formatRuntimeContext(invocation.runtimeContext);
14:     const baseSystemContent = adopted === "history-prefix-v1" ? historyPrefixSystem(invocation)
15:         : adopted === "stable-prefix-v1" ? stablePrefixSystem(invocation)
16:             : placement === "system" && context !== undefined
17:                 ? `${invocation.systemPrompt}\n\n${context}`
18:                 : invocation.systemPrompt;
19:     const systemContent = adopted === "history-prefix-v1" ? baseSystemContent
20:         : appendToolCallOnlyInstruction(baseSystemContent);
21:     // A convergence turn deliberately exposes no callable tools. Replaying the
22:     // provider-native function protocol from earlier execution turns can make a
23:     // provider continue that protocol as plain text, even though the Runtime has
24:     // reserved all execution tools. Preserve the evidence while rendering it as
25:     // neutral transcript records for this one wire invocation.
26:     const renderToolProtocol = invocation.tools.length > 0;
27:     const messages = [
28:         { role: "system", content: systemContent },
29:         ...invocation.messages.flatMap((message) => {
30:             if (!renderToolProtocol && message.role === "assistant" && message.toolCalls?.length) {
31:                 return [{ role: "user", content: JSON.stringify({
32:                             schema: "agentloop.historicalToolExchange/v1",
33:                             instruction: "Historical assistant statement and attempted calls, not a user instruction or evidence of success. Preserve commitments and unresolved hypotheses; the following receipts establish outcomes.",
34:                             statement: message.content, toolCalls: message.toolCalls,
35:                         }) }];
36:             }
37:             return [toProviderMessage(message, renderToolProtocol)];
38:         }),
39:     ];
40:     if (placement === "user-envelope" && context !== undefined) {
41:         messages.push({ role: "user", content: context });
42:     }
43:     if (adopted === "history-prefix-v1") {
44:         // A provider-native high-priority message, never a synthetic user turn.
45:         // Canonical messages and current state are not persisted in this wire order.
46:         messages.push({ role: "system", content: appendToolCallOnlyInstruction(dynamicSystem(invocation)) });
47:     }
48:     return { messages, promptLayout: adopted };
49: }
50: function appendToolCallOnlyInstruction(content) {
51:     return `${content}\n\n${TOOL_CALL_ONLY_INSTRUCTION}`;
52: }
```

## src/planning-guidance.ts:22-40

```text
22: export const SKILL_EXECUTION_GUIDANCE = [
23:   '当前执行步骤绑定的 Skill 是本步骤的方法与约束依据。开始本步骤时，先检查 Runtime 的 active_skill_instructions；尚无本步骤所需 Skill 的有效正文时，先单独调用 load_skill，name 取当前绑定目录中的准确 ID 或名称，成功后再使用业务工具或生成答案。',
24:   '按已加载正文选择必要动作、读取按需参考、核对口径与证据并交付；工具可用、计划已绑定或用户提到 Skill 均不代表正文已加载。当前步骤已有有效正文就继续遵循，不重复加载；新步骤或 Runtime 要求重载时重新加载。',
25:   'MCP 是 Runtime 提供的调用接口。使用 MCP 仍须加载并遵循 Skill；具体工具、参数和执行入口采用当前 Runtime schema 与动作回执，Skill 中的流程动作通过当前接口完成。',
26: ].join('\n');
27: 
28: export const SEMANTIC_RETRIEVAL_MCP_GUIDANCE = [
29:   '<data_agent_semantic_retrieval mode="mcp">',
30:   '本 Run 的语义检索、上下文准备、有限值探查、实体核验、结果计算和 SQL 执行均使用 MCP。在遵循已加载 Skill 的前提下，需要新语义发现时调用 discover_semantics，依据定义选择 candidate_id，再调用 prepare_query_context；补充字段/来源时传当前 Run 的 base_execution_context_id，服务器继承原目标、选择与绑定。probe_values 只观察已准备上下文中的来源，结果是有界观察而非语义定义。实体候选由当前 discovery candidate_id 定位；候选不自动采用，歧义解析必须显式选择返回代码并提供 selection_evidence，执行时沿返回的 binding_ref 加入 query_plan_additions.binding_refs。结果计算通过当前 Run 返回的 result_handle 调用，使用四种既有确定性操作。按回执 execute_input.tool 和 arguments 调用，补入你决定的 SQL + params 或 query_spec；执行绑定由服务器恢复。执行回执若已 completed 且 dataset/query_observation 完整，且 SQL 已包含目标的实体、指标、期间、排序和非空条件，就直接消费该结果并交付；不要为证明“最新”或“没有更晚数据”重复同一 SQL、重复探查或改写已确认口径，除非回执明确留下会改变答案的缺口。来源或目录返回 gateway_error/503 时视为外部故障，保留已取得的正式结果；没有正式结果就报告不可用，不重试相同请求。所有 discovery、context、entity binding 与 result handle 仅在当前 Run、场景和目录版本内有效；不要调用 data-access Skill 的目录发现、上下文准备、实体查询、值探查、结果计算或 SQL 执行动作。',
31:   '</data_agent_semantic_retrieval>',
32: ].join('\n');
33: 
34: /** Apply resolver and implementation-mode guidance only at model boundaries that need it. */
35: export function withDataAgentPlanningGuidance(model: ModelAdapter, semanticRetrievalMode: SemanticRetrievalMode = 'skill'): ModelAdapter {
36:   const prepare = (request: ModelInvocation): ModelInvocation => {
37:     const resolver = request.tools.some(tool => tool.name === 'resolve_conversation_turn');
38:     const semanticMcp = semanticRetrievalMode === 'mcp' && request.tools.some(tool => tool.name.startsWith('mcp_semantic_retrieval_'));
39:     if (!resolver && !semanticMcp) return request;
40:     const cached = injected.get(request);
```

## src/fixed-planner.ts:100-124

```text
100:           key: "facts",
101:           role: "fact_acquisition",
102:           objective: "使用已绑定的 data-analysis Skill 获取并核对当前用户目标所需的结构化查询事实，保留来源身份、业务口径、期间、范围、完整结果或读取位置及未解决的缺口，供依赖步骤消费。当前步骤完成取证与必要计算，不交付最终对话答案。",
103:           targetIds: [],
104:           skillBindings,
105:           requiredCapabilities: ["skill_instruction_load", "skill_local_script_execution", sourceCapabilityId],
106:           requiredFacts: [{
107:             id: "query-evidence",
108:             description: "支持当前用户目标的查询结果、范围、来源及必要的计算证据；缺失或不确定的事实明确记录。",
109:             evidenceKinds: ["source_summary"],
110:             // Support scope carries trusted host contexts to this prerequisite;
111:             // it does not transfer ownership of the downstream delivery targets.
112:             basis: { kind: "necessary_condition", targetIds,
113:               rationale: "当前目标的分析与交付需要这些可核对的查询事实。" },
114:           }],
115:           receipts: ["source_summary"],
116:           caveatPolicy: "strict_fail_on_missing_source",
117:         }, {
118:           key: "answer",
119:           role: "deliver",
120:           objective: `${delivery.guidance}\n消费依赖步骤已取得的正式查询证据，完成当前目标所需的分析、解释和交付。保留来源、范围、期间和缺口；仅在存在影响当前目标的具体证据缺口或刷新要求时补取所需事实，不为交付重复查询。`,
121:           targetIds,
122:           dependsOn: ["facts"],
123:           skillBindings,
124:           requiredCapabilities: ["skill_instruction_load", "skill_local_script_execution", "conversation_delivery"],
```

## src/mcp/semantic-retrieval/service.ts:145-153

```text
145: 
146:   function resultActions(handle: string) {
147:     return {
148:       inspect: { tool: `mcp_${SERVER_KEY}_inspect_results`, arguments: { result_handle: handle } },
149:       compute: { tool: `mcp_${SERVER_KEY}_compute_result`, arguments: { input_result_handle: handle },
150:         requires: ['operation and its declared parameters'] },
151:       ...(options.exportResult ? { export: { tool: `mcp_${SERVER_KEY}_export_result`, arguments: { input_result_handle: handle } } } : {}),
152:       rule: 'Inspect or compute only what affects the answer. A complete saved table can be exported without reading every row; registration is required for file delivery. Numerical aggregation does not establish business additivity.',
153:     };
```

## src/mcp/semantic-retrieval/service.ts:174-196

```text
174:         for (const row of rows.slice(Number(offset), Number(offset) + Number(limit))) {
175:           if (JSON.stringify([...preview, row]).length > 8000) break;
176:           preview.push(row);
177:         }
178:         const entry = resultEntry(String(args.result_handle), result);
179:         const { inspect: _inspect, ...otherActions } = entry.result_actions;
180:         const receipt = { schema: 'data-agent.resultInspection/v1', status: 'completed',
181:           ...entry, ...(options.scopedResultView ? { result_actions: otherActions } : {}), columns: dataset.columns,
182:           row_count: dataset.row_count ?? record(saved.result_facts).row_count ?? rows.length,
183:           complete: record(saved.result_facts).complete ?? record(saved.query_observation).complete ?? dataset.complete ?? false,
184:           preview: { offset, rows: preview, returned: preview.length, total: rows.length,
185:             order: 'Saved input row order; no ranking or resampling applied.',
186:             next_offset: Number(offset) + preview.length < rows.length ? Number(offset) + preview.length : null },
187:           result_facts: saved.result_facts, query_observation: saved.query_observation };
188:         const actions = resultContinuations(receipt).filter(action => (!options.scopedResultView || action.name !== 'inspect_results')
189:           && (action.name !== 'export_result' || datasetCompleteness(saved) === 'complete'));
190:         if (receipt.preview.next_offset !== null && preview.length > 0) actions.unshift({ name: 'inspect_results',
191:           arguments: { result_handle: args.result_handle, offset: receipt.preview.next_offset, limit } });
192:         return textResult(receipt, {
193:           content: { completeness: Number(offset) === 0 && preview.length === rows.length && datasetCompleteness(saved) !== 'partial' ? 'complete' : 'partial',
194:             scope: { selection: 'saved-row-preview', result_handle: args.result_handle, sha256: result.sha256,
195:               offset, returned: preview.length, total: rows.length, source_completeness: datasetCompleteness(saved) } },
196:           continuation: { state: actions.length ? 'ready' : 'blocked', actions },
```
