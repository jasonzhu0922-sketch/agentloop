# 阶段上下文精简：S0 首批实施与验证

日期：2026-12-17。
范围：当前发送项与目标字段清单、装配期字段测量、最终 SDK 请求组成、两个历史 Run 基线。
状态：本文件记录 S0 当时的源码实现及定向回归；S0 本身没有删除模型字段、裁剪工具或改变默认布局，不能据此声称已降低业务 Token。后续 S1–S5 已继续实施，候选、实模结果及未完成业务边界见[后续实施记录](context-minimal-view-s1-s5-results-20261218.md)；未安装或重启。

依据：[阶段上下文精简方案](context-minimal-view-optimization-plan-20261217.md)。

## 1. 本批实现

沿 `assembleStageContext → prepareStageContextRequirements → renderPromptBlocks/contextNeeds → prepareContextPresentation → SDK observeWire → promptDiagnostics → model.request.completed/failed` 复用已有身份和记录。新增内容只有派生诊断，不进入供应商参数、授权、CanonicalRunState 或持久化运行协议。

- 在阶段拥有者声明 required/supporting 时测量选中结构化值：字符、UTF-8 字节、ASCII/非 ASCII 启发式 Token 估算、值摘要及提供状态。来源身份、版本、scope、selection 使用已有投影身份的独立哈希；整个 sourceKey 与现有 `contextSourceKey` 对齐。原生用户消息单独标注 native。
- `matching` 只表示选中值与本阶段声明值相等；`missing`、`unmatched`、`inapplicable` 独立保留。它们不能替代最终 need/provision 决策。supporting 的拥有者、必要性与来源覆盖保持 unknown，不从字段名猜测。
- 在最终 SDK 编码边界测量 Chat 的 messages/tools，Responses 的 instructions/input/tools。统计包括序列化包装；与装配前字段大小不相加，与供应商 usage 不混用。
- 字段测量复用 needs 数组的临时 WeakMap 与 section 的现有绑定时机。section 修改后丢弃旧测量；序列化或旧代理丢失绑定时为 unknown。保留完整既有输入，不创造跨代理的提供证明。
- 每个装配最多 64 字段、请求最多 8 段；报告聚合最多 256 字段。记录明确省略数量。字段名、source/version/scope/selection 和值只留哈希，不保存业务正文、凭据或私有推理。
- `stage-context-inventory.mjs` 从当前源码 AST 派生声明清单和源码摘要，包含生产者、行号、scope 表达式、required/sourceId/role/carrier、supporting 与未解析动态项。它不是 Runtime catalog，也不授予删除权限。
- `context-archive-summary.mjs` 只读已有归档，核验 manifest 和全部事件 segment 的校验和、连续 seq 与 Run 身份，再生成组成报告；不恢复、不删除、不重放 Run。
- 现有 `summarize-prefix-cache.mjs --context-composition` 复用同一报告器，补充实际发送统计、字段观测和 usage 样本数；原缓存报告输出保持。

## 2. 当前 → 目标清单

完整当前字段清单：[source-inventory.json](../verification/context-minimal-view-s0-20261217/source-inventory.json)。本次找到 8 个装配点，覆盖 6 个生产文件；动态 recovery 字段和 supporting spread 明确保留为动态项，不伪装成已穷举。

| 阶段与当前载体 | 正式来源/投影与必要保留 | Runtime 可确定项与模型真选择 | 目标与迁移消费方 |
| --- | --- | --- | --- |
| Resolver：userText、humanLoopAnswers、sources、visibleDirectories | 当前用户原文保持原生角色；已接受 HIL；当前授权输入短目录。scope 由 run/intent、resolverBasis、context 身份提供 | 身份和目录由 Runtime 绑定；模型判断目标关系、历史适用性与未决用户解释 | 保留精确当前要求，核对更正替换；不得按领域关键词删除历史。拥有者与消费方均在 RunService resolver，随后进入 canonical intent/admission |
| Resolver：availableSkills、availableTools、runtimeCapabilityInventories；supporting conversationWorkingSet/historyDiscovery/priorPreferences | Skill/grant/Runtime 配置与正式历史的派生目录，偏好是 advisory。已配置不等于已加载或已授权 | Runtime 投影当前可用性；模型仅选合法实现或历史输入 | S1 同源归属后合并重复目录；S3 移除教程/schema 与无关历史正文。涉及 Local/Multi 的目录与快照生产者、Connector/MCP 与 resolver schema |
| Planner：userAuthority、canonicalRunState、sources、visibleDirectories、availableCapabilities | 当前权威、canonical 精确阶段视图、输入目录与当前能力；必要规划仍使用 v2 | 唯一来源/版本/范围绑定由 Runtime 完成；模型选择必要工作图/方法 | 保留规划控制，合并 canonical/authority 重复部分；审查 workspaceFacts、conversationWorkingSet、memoryProjection、扩展上下文与 evidenceContractPolicy。消费方为 ModelPlanner/compiler/admission |
| Planner correction：userAuthority、candidate、diagnostics；revision/currentChoices/feedback | 未执行候选及对应版本诊断，不是执行事实；当前权威不能被候选覆盖 | expectedRevision 与可修改路径由 Runtime 确定；模型做诊断范围内真修正 | 只在失败时提供结构化诊断，审查 feedback/instruction 重复。消费方为 draft correction 与重新准入 |
| Execution：userAuthority、currentPlanStep、resultBindings、decisionLedger、resolvedOperationBindings | 当前工作/交付标准、已接受决定、正式 Result 绑定及精确必需值；不是全局 Plan 的另一份事实 | 来源/协议/操作身份由 Runtime 确定；模型选择当前合法局部方法 | S1/S2 后收敛相关 schema；S3 核对 currentPlanStep 的标准与 supporting stepSemanticFrame/planStepHandoffFrame/downstreamPlanSteps 的重复。消费方为 execution context policy、ContextAssembler、AgentLoop 与候选提交 |
| Execution 动态追加：loopStepFrame、decisionWorkingSet、runtimeResultContext、Skill、summary、directive、domain/host augmentations | 来自 current canonical decision、Action/Result、grant/Skill、工作产物及宿主。追加层当前不都在阶段 required 清单内 | 已唯一确定的当前工作和读回目标无需模型重述；未决缺口/方法仍由模型判断 | 本批只统计最终载体整体，不补造逐字段来源覆盖。后续按正式生产者分别登记并核对共享根；保持精确当前值、原生配对及高优先级尾部 |
| Assessment：canonicalIntent、userAuthority、resultContext；submissionContract、记忆、能力/Skill 快照、temporalEvidenceGap | 用户要求、候选提交与验收契约；精确证据由 AssessmentEvidenceReferences/projectAssessmentContext 投影，候选不等于已执行 | Runtime 绑定提交身份、证据与验收边界；模型判断标准是否满足 | S3 审查能力快照与无关尝试；证据读取单独受控。消费方为 assessor、证据引用、正式发布及下游 Result |
| Recovery/Replan：currentGoal/userAuthority、failedBoundary、canonicalGap/openGoalGap、unresolvedActionEffects、proposedPlan 与 contractInputs | 当前权威、正式失败与未知效果；currentPlan/Action/Result 是进展与尝试事实。动态 contractInputs 包括 deliveryScope、currentDecisionView、availableResults、recoveryGraphContract 等 | Runtime 确定当前来源/读取权限、新身份与禁止重放；模型围绕目标重建工作图 | S3 按必要证据投影历史，不能继承旧叶标准成为新义务。消费方为 RecoveryContext、recovery evidence reader、Planner/compiler/admission、替换工作 |
| 用户中途输入：messageText、canonicalState、validationFeedback；persistedEvidence/message 身份 | 原生当前输入、canonical 状态与当前诊断，保留既有未知效果 | Runtime 绑定消息身份/seq；模型判断 answer/amend/clarify/cancel | 核对更正和约束替换语义，迁移 run-input decision 与 canonical amendment/recovery 消费路径 |
| 失败报告：userText、canonicalState、plan、lastFailureBoundary；observedFailures/throughSeq | 当前原要求、正式状态、失败及证据边界，不能将失败标为完成 | Runtime 选当前失败和可信进展；模型解释具体缺口 | 保留真实失败事实；不允许通过摘要隐藏效果未知。消费方为 RunService failure report 与 UI |
| 所有阶段工具：RuntimeTool name/description/inputSchema → 模型 tools | 当前定义由注册拥有；grant/admission 独立授权。当前仍有静态 CAPABILITY_TOOL_BINDINGS、source-level 归属与 name-only fallback | Runtime 从真实候选派生相关操作；模型在合法替代方法中选择 | S1 按既有能力归属方案整体迁移 Kernel/Local/Multi/Connector/MCP/配置与持久化；本批不新建能力映射、不裁剪目录 |

共同失效条件：当前用户要求或 canonical revision 改变、选择范围/版本改变、来源/授权撤销、Skill 更新、当前工作切换、候选或失败被正式替代时重建相应视图。身份哈希只标识当前所选视图，不证明原来源全范围覆盖。supporting 当前缺少细粒度正式来源的字段须在 S3 迁移时补齐或合并，不能据名字或旧 usage 直接删除。

编码与代理消费链：阶段生产者 → ContextAssembler/promptSections（含 host/time/bound Result 追加）→ OpenAI Chat/Responses SDK → ProviderTransport 实际发送 → Multi model proxy/Local model host → 供应商。代理前后的 metadata 丢失仍是 unknown，本批不改变代理协议或默认布局。

## 3. 历史基线复核

读取现有 PostgreSQL 历史对象的 archive 引用，校验本机归档。只将有界指标写入 [PDF 报告](../verification/context-minimal-view-s0-20261217/pdf-e77decdf.json) 与 [路线报告](../verification/context-minimal-view-s0-20261217/route-7ca89b63.json)；未复制原文或归档正文。

| 样本/阶段 | started / completed / failed | 供应商输入 Token（完成事件） | 工具数 首/末/峰 | 工具定义字符 首→末 | Runtime 字符 首→末 |
| --- | --- | ---: | --- | --- | --- |
| PDF Resolver | 2 / 2 / 0 | 33,089 | 2/2/2 | 19,319→19,319 | 20,570→20,570 |
| PDF Execution | 7 / 7 / 0 | 227,790 | 37/38/38 | 40,650→42,874 | 38,928→72,664 |
| 路线 Resolver | 2 / 2 / 0 | 43,497 | 4/4/4 | 22,724→22,724 | 24,526→24,526 |
| 路线 Execution | 6 / 5 / 1 | 178,304 | 34/21/34 | 37,918→15,382 | 45,548→52,940 |
| 路线 Replan（phase=planning） | 1 / 1 / 0 | 58,039 | 2/2/2 | 8,691→8,691 | 110,981→110,981 |

PDF 完成请求 9 次，输入 260,879、输出 2,379、已报告缓存读取 81,792 Token。路线完成请求 8 次，另有 1 次失败；完成事件输入 279,840、输出 7,427、已报告缓存读取 89,728 Token。失败请求没有 usage 时保持未观测，不能计为零消耗。

PDF 校验 237 个事件，读取归档共 710,079 字节；路线校验 259 个事件，读取归档共 1,259,116 字节。该字节数是本次离线分析 I/O，不是 Runtime 新增存储成本。

历史样本的 contextPresentation 存在，但没有本批 inputMeasurements/wireComposition：字段大小、语义重复、精确 wire range、装配 CPU 与新增诊断存储开销均未实测。本批不能追溯补造这些证明。聚合桶的增长也不能全部归因为正文重复。

## 4. 验证与兼容边界

已执行：
- Kernel `tsc --noEmit`，Local Runtime 与 Multi Runtime 的现有消费方 `tsc --noEmit` 通过；公共导出与供应商参数未改变，未制作或安装候选包。
- 最终 Kernel 定向回归 **159 项通过**，包含上下文投影/呈现、阶段装配/需求、ContextAssembler、Execution policy、缓存/历史前缀、请求日志、字段观测、组成 CLI 与归档完整性。日志：[kernel-tests.log](../verification/context-minimal-view-s0-20261217/kernel-tests.log)。
- Multi 模型代理与 Local 模型配置/持久化/重开定向回归 **25 项通过**。日志：[consumer-tests.log](../verification/context-minimal-view-s0-20261217/consumer-tests.log)。这些测试使用模拟模型/HTTP，不是实际模型业务验收。
- Chat/Responses × legacy/stable-prefix/history-prefix 六条实际 SDK 编码路径由 mock HTTP 验证：测量不进入供应商 body；缺失/过期输入不因 wireVerified 而满足；0/false/null 保留；相同值的不同拥有者保留不同身份；映射丢失/内容变化为 unknown；样本有界。
- 只读历史归档两个样本与 schema/checksum/seq/Run 身份核验通过。测试包含伪校验和、事件断档、跨 Run 及 segment 篡改拒绝。
- 新增测试纳入标准 kernel suite。

未验证：精简后真实模型首次决策与业务交付、Data Agent 问数/恢复、Skill 真实产物/撤权/宿主重开、Desktop 用户流程、实际代理后的字段覆盖、候选包构建/安装/重启、真实装配 CPU/存储开销。源码消费方类型检查不等于候选包或业务兼容验收。

## 5. 复现与下一实施边界

```sh
node packages/agentloop/scripts/stage-context-inventory.mjs > source-inventory.json
node packages/agentloop/scripts/summarize-prefix-cache.mjs EVENTS.json --context-composition
node packages/agentloop/scripts/context-archive-summary.mjs ARCHIVE_ROOT MANIFEST_KEY SHA256
```

离线工具使用 Node 26；源码清单复用 Node 去类型及现有 acorn，不增加依赖。Node 当前会提示去类型 API 为 experimental，不影响 Runtime 执行。

S0 已交付可核对的当前字段清单、目标视图、观测实现与指定样本旧基线；当前诊断局限和后续样本缺口明确保留。下一批 S1 继续现有[能力归属迁移方案](capability-tool-ownership-migration-plan-20261216.md)，先冻结真实注册生产者/当前配置/消费者，再迁移并删除旧归属路径。S2 的范围只可从迁移后的真实候选、当前工作及 admission 派生，不能用历史调用列表证明安全裁剪。
