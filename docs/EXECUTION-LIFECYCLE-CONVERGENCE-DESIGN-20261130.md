# 执行链路的收敛责任与证据连续性

日期：2026-11-30，Asia/Shanghai。

状态：原始诊断与设计；当前实施范围及验证见[实施记录](./EXECUTION-LIFECYCLE-IMPLEMENTATION-20261130.md)。本文核对 hr-agent Run `038a130c-e373-44b2-acc6-78b630841b2d` 的归档、安装内核实现与当前仓库源码，并执行一次安装内核的只读证据投影重放。此段描述最初诊断阶段；其后已按本方案实施，未修改原业务 Run。不据此宣称报告已通过语义验收。

## 1. 必须成立的契约

Agent 可以探索、生成、检查和修复；Runtime 必须让每个执行片段最终进入有记录的成果审查、系统恢复、等待或终止，不能把进入审查的唯一条件设为执行模型主动停止调用工具。已有材料、产物及其可追溯证据不能因为换计划而无声失效；物理检查成功也不能被解释成业务目标完成。

这同时包含安全性和活性：不把未完成的工作冒充完成；也不让内部契约错误或无意义重试无限阻止已有成果进入审查。预算只能保证有限停止，不能代替有用的收敛。

## 2. 此 Run 的已确认事实

应用原始诊断：`/Users/zhujun/coding/hr-agent/outputs/run-038a130c-analysis.md`。

归档目录：`/Users/zhujun/coding/hr-agent/data/runtime-archives/43ef9cbf0ac8a043d3b3b13850c3de333c652041fa771431780a7d5104b74157/3545e14d30f8bcca71d1ba26692a809ba6461affc07e1b517a23db8877160782/`。

| 事件 seq | 已确认事实 |
| --- | --- |
| 580–581 | Recovery 创建 v2 修复计划，改为读取材料、撰写 Markdown、转换 DOCX |
| 636 | `read_source` 成功读取同一上传 PDF，返回 3/3 chunks，truncated=false；工具回执含 source_summary |
| 895 | DOCX 转换成功，19,714 字节 |
| 923 | 当前文件通用路径、非空、完整性检查通过；没有报告内容和实际版式验收的证明 |
| 951 | resume_review_report 正式目标绑定成功 |
| 978/981、1035/1038 | 两次重复检查均复用 seq 923 的原检查证据，没有执行新检查 |
| 1008 | 再次绑定相同文件 |
| 1040 | repeated_artifact_acceptance 中止；未读 Result 和未绑定目标均为空，只剩 source_summary 工具证据缺口 |
| 1041、1061 | 恢复续接失败，最终 STEP_NOT_COMPLETED；未发生第二次独立评估和正式终态交付 |

安装依赖为 `zhujun-agentloop-0.1.0-document-preview-1312a219557f.tgz`。分别调用安装包的 `deriveRuntimeStepEvidenceState`，仅取真实 seq 636 回执并比较两套真实来源生产者绑定：

| 投影绑定 | 来源生产者 | 结果 |
| --- | --- | --- |
| 原步骤 | uploaded_source_read/read_source，及原 Skill provider | source_summary 满足，nextAction=submit_completion_candidate |
| 修复步骤 | workspace_file_read/computer_* 文件工具 | source_summary 缺失，nextAction=acquire_source_evidence |

该重放仅隔离证明来源接纳差异，不证明完整修复步骤可完成。修复计划保留 requiredUploadedSourceIds，却没有为其保留上传来源能力，且实际工具目录仍允许 read_source。证据类型名称有生产者，不等于指定来源具有可达的证明路径。

模型最后几步的行动声明已承认“DOCX 已生成并物理验收”，但仍把绑定、校验当成交付前的下一件事。不能仅归因于上下文被压缩丢失，也不能从单次轨迹断言某一句提示是唯一原因。

## 3. 结构上的断点

### 3.1 把执行方案误当成证据真实性的边界

`tool-progress-policy.ts/applyAdmittedEvidenceProducerBindings` 先清除 required kind 的聚合状态，再仅接纳本步骤登记工具的回执。这有保护真实业务工作流的合理用途，例如必须完成某项指定审批动作；但将它普遍用于中性来源读取，会让“计划没有登记这个读取方法”表现成“没有读到资料”。

不能直接去掉所有生产者约束。需要分开三个问题：此动作是否获授权；这份观察实际证明了什么、覆盖何种来源及版本；当前义务是否明确要求特定生产者。来源真实性与严格业务流程约束不能共用一个工具名称白名单来表达。

### 3.2 把“尚未满足”误当成“不能进入评估”

当前 candidateReadiness 会因 missing_tool_evidence 阻止就绪；产物路径默认又不走 autoCompleteFromEvidence。`agent-loop.ts` 的 semanticArtifactReviewPending 分支为了保留内容修复能力而延迟收敛，候选准备主要依赖执行模型主动返回文本。

“不得未经评估就交付”是正确边界；“不得在缺证据时提交当前成果供评估”会阻断诊断。内部审查快照可以缺文件、缺来源或不完整，结论必须如实不通过；成功交付才需要满足强制条件。

### 3.3 防循环检测承担了终态判定

重复校验分支直接抛 STEP_NOT_COMPLETED，附 currentGap、repairExhausted，但不附当前步骤 failedBoundary。现有 `run-service.ts/repairFailedExecution` 需要该 failedBoundary 且 stepId 匹配才进入规范恢复。该 Run 因而没有把来源绑定冲突送回对应恢复路径。

防循环应该停止无收益动作并把控制权交回协调器。动作重复既不证明报告不合格，也不证明报告已完成。它应触发成果审查或契约恢复，不应独立决定目标失败。

### 3.4 多套投影仍可能给出不同义务

旧 Assessment Gap 说缺 artifact_path/artifact_non_empty；当前文件观察已表明产物存在；步骤证据视图仍缺 source_summary。旧 Gap 在重新审查前可以保持开放，但必须标为历史拒绝及当前修复状态，不能作为“当前文件缺失”再次要求生产。

已有 currentDecisionView、CanonicalRunState 和工作产品图值得保留。需要消除不同入口的策略分叉，不再添加另一份“最终真相”状态存储。

## 4. 建议的执行范式

保留 Goal → Plan → Action → Assessment → TerminalCommitter 的主干，将生命周期调度明确交给 Runtime。Plan 表达可替换的方案，Goal 保留用户义务与正式修订；模型负责材料解释、行动选择、撰写与语义判断，不能独占何时进入审查的控制权。

```text
用户目标与授权
      ↓
计划准入：需求—来源—可用能力—已有证据是否连通
      ↓
执行模型选择行动 → 执行并提交观察/副作用回执
      ↑                         ↓
      └── 具体修复任务 ← Runtime 统一协调
                                │
               ┌────────────────┼────────────────┐
               ↓                ↓                ↓
         冻结成果快照       契约/执行恢复       等待或停止
               ↓
         必要的内容审查
               ↓
      通过 / 具体缺口 / 证据不足 / 系统冲突
               ↓
         唯一终态提交边界
```

这些是现有状态和事件上的语义职责，不要求为每个框增加一个模型或持久化状态机。普通工具批次后用确定性派生更新状态；通常在成果边界、明确请求审查、无进展或预算边界进入必要审查，不对每个动作追加模型裁判。

### 4.1 证据按对象、覆盖与来源连续存在

复用既有 Result、Source、WorkProduct 和回执，不创建平行证据数据库。对“指定上传材料已取得”，接纳应核对来源身份、版本/hash、读取范围、完整性、授权范围与回执真实性。对“确实执行指定 Skill/审批/独立校验”，保留特定生产者要求。

生产者可接纳不等于事实判断正确；3/3 chunks 也只证明读取覆盖，不证明 PDF 抽取忠实、模型理解正确或报告结论可靠。

计划修订显式复用旧 Result，验证当前可访问性、作用域及适用版本。新计划可以改变方法，不能通过换工具名抹掉材料；用户指定必须使用某来源时，也不能用其他材料的同名 source_summary 替代。

### 4.2 准入验证具体义务的可达性

当前准入已检查 evidenceKind 是否存在可生产能力，但该 Run 说明还需检查“这个来源的这个义务”。每项必要输入必须能由合法已取得结果，或当前已授权可执行路径满足。否则在准入阶段返回系统契约诊断，让 Planner 修正绑定，不能让执行模型通过重复操作猜出内部缺口。

无需声称静态证明任意任务可完成。只能检查来源类别、范围、引用、能力和格式等可机械验证的连通条件。工具能读到不代表语义上有答案。

### 4.3 Runtime 可以构建不完整成果快照

基于当前正式 target binding、产物版本、Result、用户补充、已执行检查、模型已有声明和开放缺口，Runtime 随时能构造内部审查快照。快照是待判断对象，不自动宣称完成，也不补造缺失的业务结论。

成果满足可审查边界、模型明确请求收尾、连续动作无新证据、同一有效校验被重复请求或预算接近上限时，协调器选择进入审查、契约恢复或停止。不得因 receipt gap 未清零而连“不完整”的快照都无法形成。

若确需模型生成面向用户的说明，给一次有界的成果整理机会，返回候选、具体修复提案或阻塞说明。模型不能用任意普通工具调用无限续租整理阶段。新发现缺陷可经协调器返回执行，沿用已有授权；阶段调度不构成另一套用户授权，也不能撤销原有授权或伪造工具不可用。

### 4.4 物理检查、语义判断、交付提交分别负责

物理检查证明已观察的文件属性；语义审查依据用户目标、真实内容和来源判断材料是否支持结果；TerminalCommitter 仅提交与审查一致、当前版本有效的成果。避免在执行、独立评估和提交处重复维护三套业务条件。

语义缺口必须尽可能说明 requirement、观察依据、受影响对象/版本和需要改变的内容。对可选改进保留建议；用户真实要求和系统推导的检查方法分开，避免把每条生产要求都扩成额外独立验证关卡。

没有新候选内容、目标修订、有效证据或有关检查环境变化时，复用同一次审查结论，不反复问模型。不能只按 prose hash 判断是否新候选，也不能只靠事件序号变化宣布进展。

### 4.5 无进展转交控制，恢复必须改变条件

进展包括补齐来源覆盖、消除矛盾、产生新的有效产物、修复真实缺陷、确认外部效果或获得必要用户决定。失败探索可以降低不确定性，不能简单用“missing kind 没减少”禁止所有探索。

重复只读检查按文件版本、配置和相关检查环境复用；同一绑定可幂等返回。可变来源还要考虑时效。外部写入和效果未知的调用不能按文本相同重放，必须保留现有 Action、幂等与效果核对契约。

连续无有效变化应产生统一的执行停滞/契约冲突记录，带当前成果、具体缺口、尝试历史和责任归属。它可以进入 Recovery，无需伪装成一次 Assessor 拒绝。用既有 canonical Gap/Recovery 承接，必要时版本化扩展，不伪造已有 failedBoundary 的语义。

Recovery 只有在能力/绑定被修正、输入增加、策略出现实质变化或外部条件已改变时才能续接。同一 Gap 的累计预算跨 Step/Plan 保留，禁止改名重置。不能恢复时保留产物，准确报告未完成原因；系统接纳错误不应被说成用户材料缺失。

## 5. 按此设计，本例应该怎样走

1. 年限解析不足属于 Skill 输入解释问题。用户任务允许基于材料列出待核实项，Skill 应保留可见事实与未知项，不能把某个指标解析失败升级为整份辅助报告不可生产。用户自述也不能变成材料核实事实。
2. 若仍需修复计划，准入保留原始来源及 JD 结果的有效引用。选用 workspace_file_read 却要求上传来源时，必须通过合法旧 Result 复用或上传读取能力解决，不能仅凭相同 evidenceKind 通过。
3. 报告转换、当前版本检查、目标绑定后，形成待审查快照；语义审查关注“结论是否有材料支持、是否清楚标注未知、是否涵盖要求”。通用文件 accepted 不预先决定审查结论。
4. 模型重复请求检查时直接复用。协调器若发现来源回执真实存在但接纳失败，先路由契约恢复；没有这一冲突则进入成果整理/审查，不再绕回绑定—校验循环。
5. 审查通过才提交；不通过则修具体缺口。最终失败说明必须与正式状态一致，清楚区分“文件已产生”“可供查看的未完成产物”“正式交付完成”。

## 6. 实施顺序与兼容验证

先修正来源要求、Result 复用与接纳规则之间的不一致，并使停滞诊断能进入规范恢复；随后把成果快照及审查调度从执行模型主动停手的条件中解耦。最后合并冗余提示、收敛计数和不同入口的策略分叉，而非一直叠加保护分支。

| 边界 | 兼容要求与必要验证 |
| --- | --- |
| 公开 API、导出与工具 | 优先复用现有 Result、candidate、Action 接口；新调度为内核内部。若新增/调整枚举或必填字段，必须同步 Runtime、Desktop 和应用适配，不能静默改语义 |
| 证据与 Skill 扩展 | 保留明确指定生产者的业务工作流；普通读取按真实来源与覆盖判断。验证未授权来源、错来源、旧版本不能贡献证据，以及有效旧结果能跨修复复用 |
| 持久化与恢复 | 旧历史不补造新事实。显式版本化新字段/事件，统一当前规则，不提供旧策略兼容；恢复仍不得重放已完成副作用 |
| 审查与提交 | 缺证据允许内部审查但不得冒充成功；新文件版本不能继承旧检查。用户强制验证、可选检查缺失、真实内容缺陷、效果未知分别覆盖 |
| Runtime/Desktop | 普通执行、HIL 续接、重启、修复计划采用同一调度决策；流式候选与失败总结不能被当作终态成功，下载身份与提交身份一致 |
| hr-agent | 隔离复现本例及年限待核实任务，完整经历读取—生成—审查—提交—重开；用原固定内核作对照，不直接修改生产 Run |
| report-agent/data-agent | 分别验证报告及图表生成、既有 Result 复用、用户修改、缺可选检查时交付、强制检查无法执行时保留真实限制 |

只读历史重放用于确认首个断点和策略对照；受控模拟用于故意重复、缺候选和中断；隔离真实模型 Run 用于检验实际收敛与业务成果。三者不能相互替代。最初诊断时没有进行实现后的应用验收；后续实施及隔离验收见实施记录。

衡量首次可用成果时间、正式提交率、误报成功率、重复无效动作、系统错误导致的 HIL、同 Gap 的恢复次数、实际模型调用/token/耗时，以及重启后的证据/产物连续性。降低重复次数但让系统更早失败，不算完成了这个设计目标。

## 7. 关键源码定位

- `packages/agentloop/src/planning/admission.ts`：来源约束、执行绑定、assertEvidenceContractIsProducible。
- `packages/agentloop/src/runtime/tool-progress-policy.ts`：来源生产者接纳、步骤证据派生和自动候选策略。
- `packages/agentloop/src/runtime/current-decision-view.ts`：当前缺口、candidateReadiness 与 nextAction。
- `packages/agentloop/src/runtime/step-execution-strategy.ts`：模型阶段与完整授权工具目录的投影。
- `packages/agentloop/src/runtime/agent-loop.ts`：重复校验复用/终止、候选评估入口、semanticArtifactReviewPending。
- `packages/agentloop/src/runtime/run-service.ts`：repairFailedExecution 与恢复续接。
- `packages/agentloop/src/runtime/delivery-candidate.ts`：Runtime 依据正式目标绑定构造交付声明的现有基础。

源码定位说明设计适配位置；不代表本文已实现该设计。

## 8. 内核实施拆解：证据契约与准入

### 8.1 将“事实证据接纳”与“指定工作流生产者”分别表达

主要修改 planning/contracts.ts、planning/step-execution-binding.ts、planning/admission.ts、runtime/tool-progress-policy.ts。

现有 StepEvidenceProducerBinding 记录 evidenceKind、capabilityId、工具名和可选 skillId。建议在 Runtime 编译出的义务上区分中性观察与指定动作证明，复用 requiredFacts、sourceConstraint、inputResultRefs，不要求 Planner 枚举全量工具或另写一份任务事实。只有无法从现有字段无歧义表达时，增加版本化绑定元数据。

接纳匹配至少返回：义务身份、状态、贡献引用、覆盖范围，以及不接纳原因。原因需区分未观察、窗口不足、来源不符、版本过期、访问已失效、指定生产者不符与计划绑定冲突。给模型的投影可压缩，完整解释保留在正式诊断中。不能把所有原因压回 missing_source_summary。

中性来源证据只接纳内核认证的观察与来源链；工具正文自称 sourceId 或 source_summary 不足以证明来源。跨命名空间只允许有真实溯源关系的物化链，例如上传 PDF → materialize_source_file → 工作区文件，不按路径、文件名、正文相似度猜来源。指定 Skill、审批或独立验证要求继续约束生产者，不能因另一个工具返回同名 kind 就替代。

### 8.2 来源连通性要覆盖两个时刻

准入时：针对每个 required source，存在可验证旧 Result 或已授权可用读取路径；能力类别与真实来源一致。静态阶段只能验证可达性，不把“以后可读”记录成“已经读过”。对 Result 内容/来源的核对通过 Runtime 当前授权读取完成，不能把它变成未经检查的 Planner 自报。

执行时：授权、文件/来源版本可能变化，需在消费时重新检查。实际观察合法且符合当前义务，但工具没有登记在新计划中时，中性证据规则可接纳；明确动作要求仍按生产者约束。按用户后续明确要求统一当前语义，不增加旧规则分支。

### 8.3 原始证据、读取覆盖和模型理解继续分开

BoundResultPreparation 已保存完整性、精确窗口和独立 sourceCoverage。新接纳规则应消费这些能力，而不是把完整 Result payload 自动等同于完整上游来源。Assessment 只有看到相关正文才可作语义判断，缺窗口时使用既有 read_result。不能全局要求每个大 Result 都完整读一遍，也不能用一次非空窗口放行任意未见事实。

## 9. 内核实施拆解：修复计划与统一状态视图

### 9.1 修复计划继承必要依据

主要修改 runtime/recovery-result-selection.ts、run-service.ts 的 preparePlanRevisionRecovery、runtime-result.ts、bound-result-preparation.ts，以及相关规划准入。

当前自动恢复选择主要寻找带 outputBindings 的当前产物与计算回执，并不能作为完整的来源依赖继承器。扩展时按受影响目标、requiredFacts、明确来源和正式依赖关系选择输入，包含未成功发布 Step 下已经正式 committed 的合法 Tool Result。不把所有失败步骤的每个命令输出都继承为必需依赖。

保留 producer、原始 Result 身份与来源溯源，不将旧调用伪装成新步骤刚执行的调用。把“附加可供审计的结果”与“新步骤必须消费的依赖”分开，避免继承大量无关 Result 后触发预算或提交阻塞。依赖只要与新步骤必要事实有关，便不应因目标 owner 或 Step ID 更换而丢失。

### 9.2 当前视图解释当下，历史 Gap 保留审计

主要修改 current-decision-view.ts、tool-progress-policy.ts、canonical-run-state.ts 和 context-assembler.ts 的相关投影。

保持 candidateReadiness.readyForAssessment 现有语义，新增独立的内部审查/诊断入口条件，不能把旧布尔值直接解释成“任何快照都可成功完成”。视图需明确当前 receipt 缺口、历史拒绝、修复已产生的新证据、尚待重新评估的要求，以及契约冲突。

旧 Gap 不自动关闭，但不再把旧 assessment 的 artifact_path 缺失无条件投影为当前文件缺失。正式关闭仍由适用的新评估或系统诊断解决记录完成；文件存在也不能擅自关闭“内容不符合要求”。

## 10. 内核实施拆解：快照与生命周期协调

### 10.1 复用当前模型/工具执行，只收拢调度决策

主要修改 agent-loop.ts、step-execution-strategy.ts、artifact-repair-progress.ts、current-decision-view.ts，必要时提取内部纯函数模块 step-lifecycle-policy.ts。

已有自动证据候选、结构化工具候选、ArtifactRepairProgress 强制审查与正常文本候选入口。应让它们共享一个确定性的调度决策；不是新建一套平行 Agent 框架。决策可表示 continue_execution、prepare_review、assess_snapshot、recover、wait、stop 等内部动作，名称以实施时契约为准，不直接扩散为公开 Run status。

优先级为取消/新增用户输入/所有权失效 → 未确认副作用核对 → 当前契约冲突处理 → 已满足触发条件的成果审查 → 有界继续执行。新的用户消息必须在审查与提交前经过现有输入 checkpoint；不能基于旧请求完成新要求。

首次物理检查通过只表示可以进行成果检查，不强制立刻结束合法的多文件、多次写入。审查触发应结合当前目标覆盖、模型整理意图、已完成工作片段、重复无效动作与整体预算。文件有修改不代表语义改进；不能每次字节变化都重新发放无限执行机会。

shouldConvergeAfterToolStep 等宿主扩展仍保留其提示作用，不能升级为授权或成功判定。低层 agentLoop 调用未配置 evaluateCandidate 时，保留既有宿主自管行为；新托管生命周期不能悄悄把其无评估结果包装成“独立评估通过”。

### 10.2 内部审查快照不复用正式发布的身份

主要修改 runtime/contracts.ts、delivery-candidate.ts、agent-loop.ts 和 run-service.ts 的评估适配。

建议引入内部版本化快照描述，引用 run/plan/version/step、用户意图修订、正式目标、当前文件版本、合法 Result、已执行检查、已知缺口，以及候选文字的来源和用途。快照保存引用及必要元数据，大正文沿用 Result/ContentReference。它不是 published Step Result，不增加一种可下载的正式完成结果。

区分交付候选审查与停滞诊断。诊断文字不能因为非空、文件已存在或低成本 rule assessor 通过就变成用户答案。文件型任务可审查实际文件；对话型任务若没有实质回答，状态摘要只能产生诊断，不得通过终态提交。

执行模型明确返还候选可直接进入原评估入口。Runtime 触发整理时给有界机会；若返回工具请求，交给协调器判断是否确有未解决义务/缺陷需要处理。不执行普通调用来无限延长整理，也不伪造工具未授权；必要时经既有执行入口恢复工作。需要语义判断的行动价值仍由模型解释，Runtime 只执行可验证的阶段、预算和身份规则。

### 10.3 快照与决定可恢复

冻结快照、调度决定及对应 Action/评估使用稳定身份。用现有事件、Runtime Action 元数据和内容引用保存，不另建状态真相。重启时能区分尚未审查、已拒绝、已通过但未提交；从已有正式决定继续，不能重新生成同样文件或重做外部作用。

不能承诺任意断点下模型只被调用一次：请求已发出但响应未提交时仍可能需要受控重试。应保证正式评估、恢复决定和交付提交幂等，Action fence 和 lease 继续防止两个执行者同时推进。

## 11. 内核实施拆解：停滞、恢复、评估与提交

### 11.1 所有停滞出口使用同一协调路径

主要修改 artifact-acceptance-progress.ts、artifact-repair-progress.ts、agent-loop.ts、completion-failure.ts、run-service.ts。

同版本/相同相关配置的校验继续复用，重复请求成为无变化信号；绑定重复返回当前绑定，不计新增交付进展。重复保护不再单独决定 Run 失败。不同停滞检测器输出结构化信号，由协调器选择诊断、恢复或停止。输出截断、参数拒绝、缺执行能力、真实内容错误分别保留原因，统一出口不等于统一归因。

保留未知作用边界：如果写操作/外部操作结果未知，先通过现有 Action 效果核对和恢复策略处理，不能因“无进展”再次执行。同文件检查缓存也必须考虑检查方法/环境变化；若检查声明依赖外部状态，必须包含相关版本或时效条件。

### 11.2 系统诊断不能伪装成语义评估

主要修改 planning/contracts.ts、canonical-run-state.ts、run-service.ts 的 repairFailedExecution/applyAssessmentRepair，以及 Recovery 相关类型和序列化。

新增内部执行诊断输入，与现有 Assessor FailedBoundary 并列汇入恢复。诊断包含作用域、类别、观察引用、当前 snapshot、受影响义务、尝试历史与责任方；不能借新字段跳过准入、改变用户授权或减弱要求。

当前 onLocalRepairExhausted 会把部分运行诊断写成 deterministic assessment。新路径应明确 origin；真正的评估继续保存真实 criteria，未发生语义审查不能记录成“模型拒绝”。canonical Gap 可增加可选 origin/diagnostic metadata，或复用既有 Recovery Action 的正式记录承接；精确持久字段在实现时选一种，避免两份独立的诊断生命周期。

恢复继续使用同一 Gap 身份、累计预算与现有 Plan Revision 准入。记录“这次准备改变什么、哪些旧成果被复用、为何有望推进”；只把可机械检查的 binding/source/version 变化作为确定性依据，方法是否有价值仍需模型判断。内部绑定错误不能默认转成要求用户重新上传或批准重试的 HIL。

### 11.3 评估输入和复用身份对齐

主要修改 assessor.ts、assessment-context-projection.ts、assessment-evidence-references.ts、run-service.ts 的 selectAssessmentProfile/stepAssessmentSignature 及证据准备。

内容评估依据实际当前文件内容/来源窗口与用户要求；无正文或缺必要窗口时，返回具体证据不足。证据接纳诊断由共享的 Runtime 解析结果提供，Assessor 不再自行从工具名猜一遍来源是否成立。无需新增每条语句的独立核验，也不扩大原有强制检查集合。

审查复用依据相关目标与要求、候选文本/文件版本、Result 版本与窗口覆盖、用户决定、Skill/策略版本、相关检查配置和环境。事件数、重绑时间或相同检查的新调用 ID 不应单独导致重审；有实质修改必须重审。复用前重新检查当前授权和对象有效性，不能用缓存掩盖权限撤销或文件改变。

现有 boundResult 评估复用有意受限，不能为减少模型调用直接删除保护；只有在当前授权、完整性、窗口和引用均重新验证后才能扩展复用。先解决生命周期正确性，再评估是否有必要改这部分优化。

### 11.4 正式提交保留唯一权威并绑定审查快照

主要修改 step-result-committer.ts、terminal-committer.ts、run-service.ts 的完成入口和必要的评估记录类型。

不降低当前 criteria、bound Result、目标 claim、当前产物字节和用户输入排空检查。补充区分诊断快照与交付候选，核对当前 plan/intent/目标/文件与已通过审查一致；改变候选文字、文件或用户要求后不能提交旧批准。

在现有事务、输入 checkpoint、Action fence 和物理文件版本核对边界内实现。文件系统不能被数据库事务直接锁住，不宣称仅加一个 digest 就消除所有文件竞态。已有当前字节检查应继续沿实际下载/提交路径核对。

failure_report 继续只承担用户说明。结构化失败原因、可用阶段产物与正式成功事件分别投影，不能让“报告已生成”的失败总结获得成功交付语义。

## 12. 版本、存储、API 和下游改动清单

| 方面 | 计划影响与兼容办法 |
| --- | --- |
| 契约类型 | 新增内部证据匹配、审查快照、调度决定、执行诊断类型；公开 options/context 尽量增加可选字段。按用户明确要求统一当前接纳/生命周期语义，不增加 Run 策略版本或兼容分支 |
| 工具协议 | 保持 read_source/read_result/verify/bind 的名称与原输入输出可消费；新内部调度不要求 Skills 硬编码调用“完成工具”。复用回执维持来源引用，避免消费方把它误当新检查 |
| 模型请求 | 统一当前事实、开放义务和历史拒绝的解释；整理阶段与普通执行的职责明确。避免继续增加相互冲突的收尾指令；不要求新 Provider 能力或另一个模型 |
| 持久化 | 优先复用 execution_binding_json、assessment JSON、canonical state、Action metadata 和事件；内容走既有内容引用。若最终需新增列或索引，SQLite、Redis、TiDB、组合后端及迁移/归档同步，不能因用了 JSON 就忽略序列化验证 |
| Run 恢复 | 不实现历史策略兼容或迁移框架；当前执行和恢复统一新规则，不重新提交已结束业务 Run，不伪造缺失历史证据 |
| 执行入口 | 普通 Run、HIL 续接、重启、Plan 修复与 Round 续接采用一致生命周期；低层自管 API 保留既有模式，新增可选托管能力不得隐式接管宿主 |
| 宿主和界面 | 核对 Local Runtime、Multi Runtime、Desktop 的公开枚举/事件消费；新内部事件不直接增加 UI 状态。既有 running/等待/终态继续可用，明确阶段产物与正式交付 |
| 应用 | hr-agent 首先隔离验收；report-agent/data-agent 分别验证实际报告/图表、历史 Result 复用、用户修订和下载。业务 Skill 年限解析和待核实策略属于 hr-agent 单独修改，不进入通用内核 |

## 13. 实施批次和退出条件

1. **证据链闭合**：来源要求与准入一致、合法 Result 跨修复保留、接纳原因可解释。先用本例只读重放和真实契约测试证明问题消失；保留严格业务生产者与错误来源负例。
2. **停滞恢复闭合**：重复检查不再绕过规范恢复；执行诊断与语义评估分清，重启可恢复、同 Gap 不重置预算。这一批仍不能宣称完整解决模型不交候选。
3. **生命周期闭合**：Runtime 快照、统一调度、有界整理、诊断与正式候选区别、审查与提交版本绑定。受控模型故意始终调用工具时，系统能进入正确审查/恢复/停止，不能靠它恰好听提示通过测试。
4. **真实应用与简化**：隔离真实模型在 hr-agent、report-agent、data-agent 验证完整用户流程，覆盖 Local/Multi Runtime/Desktop 相关消费；稳定后删除被统一决策替代的重复提示和计数分支，避免长期双轨。没有必要的字段/接口扩展应撤掉。

必须覆盖的负例：错上传来源返回同名 evidenceKind；旧来源版本；部分窗口冒充全量；指定 Skill 被普通读取替代；用户临时增加要求；仅诊断文本被误当答案；首个文件检查通过但其他文件未完成；未确认副作用；重复请求与进程重启交错；检查后文件被改；可选检查缺失与用户强制检查失败；同文件新内容与纯重绑分别触发/不触发重审。

本节为设计目标；已完成的改动、实际验证和未覆盖边界以实施记录为准。
