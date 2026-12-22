# AgentLoop 内核驱动逻辑审计

2026-12-22 · 基于本地工作树，HEAD 为 `2f0a595e`。包含尚未提交的重构和新增源码。本文记录审计与清理建议，未更改运行逻辑。

> 后续实施与当前逐项结论见 [内核驱动重构](kernel-drive-refactor-20261222.md) 及 [47 项处置清单](kernel-drive-refactor-disposition-20261222.md)。本文保留原审计时点的证据和风险描述。

## 结论

**最值得先删的是各入口自己决定“接下来怎么办”的代码。** 当前已经有正式的目标、步骤、动作、结果、缺口、等待请求、恢复决定和交付认领。首次执行、插话、回答、恢复、换计划、重开进程仍各自拼一段“读状态 → 选路 → 做事 → 收尾”。同一任务从哪条路进入，会影响能否继续、看到哪些证据、能否提交，以及用户最终收到什么。

本次列出 **47 项**。其中 P0 有 16 项，P1 有 25 项，P2 有 2 项，另有 4 项重点保护边界。优先级按可能影响排序，包含结构性风险和验证任务，不能等同于 47 个已复现缺陷。建议先读 A1、A3、B3、D2、E1、E5。

以下三个例子分别说明恢复、输入与交付的干扰。

- **重启改变命运。** 合成任务发生流中断，正式状态是等待恢复。关闭 SQLite、重建服务并做宿主启动对账，Run 变成执行权丢失。期间没有工具调用，也没有过期的在途工具租约。
- **中途修正改变证据边界。** 正常新 Step 通过已选 Result 获得材料。插话后的特殊路径把已退役和运行中步骤的历史拼在一起，给每个未完成 Step 同一份起始消息和工具记录。局部换工作可能让未选择的旧观察重新参与判断。
- **交付正文受调度顺序影响。** 最终渲染先取无后继的叶子，再靠子串和集合补齐已验收内容。独立目标的相同文本、被另一段正文包含的短答案会丢失独立呈现。验收时的身份到了输出时消失了。

共同问题是后面的代码拿到简化信号，又做了一次正式记录已经回答过的判断。

## 1. 从入口到终态，谁在推动 Run

| 时点 | 现有实现 | 唯一需要解决的问题 | 应当如何推进 |
|---|---|---|---|
| 接单 | [run-service:921](../packages/agentloop/src/runtime/run-service.ts#L921)、[run-service:983](../packages/agentloop/src/runtime/run-service.ts#L983)、[run-service:2687](../packages/agentloop/src/runtime/run-service.ts#L2687) | 谁委托、在哪个 Runtime、以什么授权和时钟开始 | 保留同步返回、异步接单、会话入口差异。都进入同一执行体。接单回执只证明已接单 |
| 理解与绑定 | [run-service:2919](../packages/agentloop/src/runtime/run-service.ts#L2919)、[conversation-resolution:62](../packages/agentloop/src/runtime/conversation-resolution.ts#L62)、[resolver-binding:430](../packages/agentloop/src/runtime/resolver-binding.ts#L430) | 本轮用户改变了什么，哪些事实已确定 | Resolver 只判变化，Runtime 绑定输入、时间和目标。未提交的解析事件可帮助断点续接，已提交版本优先 |
| 建立工作 | [goal-execution:305](../packages/agentloop/src/planning/goal-execution.ts#L305)、[initial-planning:38](../packages/agentloop/src/planning/initial-planning.ts#L38)、[run-service:3443](../packages/agentloop/src/runtime/run-service.ts#L3443) | 是否已有明确工作，还缺方法选择还是确需依赖图 | 继承固定方法，只对未决项规划。普通工作、工作图和应用固定工作都接受同一准入与版本核验 |
| 调度 | [run-service:4532](../packages/agentloop/src/runtime/run-service.ts#L4532)、[scheduler:5](../packages/agentloop/src/planning/scheduler.ts#L5)、[plan-repository:161](../packages/agentloop/src/planning/plan-repository.ts#L161) | 哪个在用 Step 已具备条件 | 当前可恢复工作先核对身份，其余按依赖调度。没有就绪项必须区分等待、完成、冲突 |
| 执行 | [agent-loop:1531](../packages/agentloop/src/runtime/agent-loop.ts#L1531)、[agent-loop:2269](../packages/agentloop/src/runtime/agent-loop.ts#L2269)、[agent-loop:4596](../packages/agentloop/src/runtime/agent-loop.ts#L4596)、[runtime-action-repository:395](../packages/agentloop/src/runtime/runtime-action-repository.ts#L395) | 下一动作是否需要判断、是否已经发生 | 可唯一准备的输入由 Runtime 备齐。执行器承接动作，Action 和 Result 持久化，以当前回执更新下一视图 |
| 变更 | [run-service:4100](../packages/agentloop/src/runtime/run-service.ts#L4100)、[run-service:6187](../packages/agentloop/src/runtime/run-service.ts#L6187)、[run-service:6616](../packages/agentloop/src/runtime/run-service.ts#L6616) | 哪个前提失效，原有成果哪些仍有效 | 用户纠正改变意图，方法调整改变工作绑定，失败恢复处理缺口。各自保留独立的变更依据，复用准入、提交、重新进入执行的路径 |
| 等待与恢复 | [run-service:1253](../packages/agentloop/src/runtime/run-service.ts#L1253)、[run-service:2013](../packages/agentloop/src/runtime/run-service.ts#L2013)、[run-service:2140](../packages/agentloop/src/runtime/run-service.ts#L2140)、[run-service:2415](../packages/agentloop/src/runtime/run-service.ts#L2415) | 下一决定还缺用户信息、已批准续办、需要新判断，还是确实失去执行权 | 等待请求、已准入的恢复决定、当前租约和已提交结果决定去向。宿主启动只重建这些事实 |
| 定稿与提交 | [run-service:5501](../packages/agentloop/src/runtime/run-service.ts#L5501)、[run-service:5940](../packages/agentloop/src/runtime/run-service.ts#L5940)、[step-result-committer:22](../packages/agentloop/src/runtime/step-result-committer.ts#L22) | 当前成果符合哪些目标，哪些仍未满足 | 执行定稿。审阅意见只供参考。Runtime 独立核验来源、实际覆盖、当前版本、应用检查和回执 |
| 继续或交付 | [round-progress:13](../packages/agentloop/src/runtime/round-progress.ts#L13)、[run-service:3779](../packages/agentloop/src/runtime/run-service.ts#L3779)、[terminal-committer:237](../packages/agentloop/src/runtime/terminal-committer.ts#L237) | 继续本轮、进入下一轮，还是交付已完成目标 | 用正式进展取唯一去向，提交时再核验一致性。最终展示、事件和扩展通知消费相同提交 |

### 应收敛到的驱动方式

1. 每次开始或重新进入工作，先读当前拥有者与版本。终态停止，取消及已接收输入按现有事务边界处理。等待用户时只响应当前有效请求。
2. 有已批准决定就执行它。只有前提失效时才找对应决定者。新事实必须能说清改变了哪个目标、输入、工作、授权或结果。重开、重试、换模型本身都不改变用户目标。
3. 当前工作尚未完成时，依据实际依赖与 Result 准备输入、执行动作。完成时提交成果。剩余目标、缺口和当前准入共同决定下一步。没有合法下一步时给出对应冲突或明确限制。
4. 入口只负责接收事件与恢复上下文。共用现有提交者、调度器和进展判断，不新增总控模型、运行状态表或第二份计划。授权、来源、版本和发布核验在使用时仍独立执行。

**判断能否删除一条分支的标准**是，去掉它之后，是否可以由已有正式事实唯一得到答案。需要用户选择、真实失败处置或新授权时保留语义差异。仅因入口、历史故障名称、输出措辞或出现顺序不同而重复作答时，删除第二次判断。

## 2. 本次可复核的证据

| 编号 | 仅改变一个条件的检查 | 当前观察 | 能够证明的范围 |
|---|---|---|---|
| V1 | [服务重开](verification/kernel-drive-20261222/probes.cjs#L6)，模拟模型先返回部分文本再中断 | 第一个 RunService 报 `running / waiting_recovery / model_stream_interrupted`。重开同一数据库，对账 1 项后为 `failed / EXECUTION_AUTHORITY_LOST` | 含真实 RunService、SQLite、关闭重开与失败事件。未启动线上宿主 |
| V2 | [恢复记录](verification/kernel-drive-20261222/probes.cjs#L87)，只换等待原因 | 流中断、已提交结果交接失败均被记为 `worker_lease_expired`，等待记录消失。普通 HIL 等待保留。旧状态缺失按历史语义终止。自动修正新建 Action 但无等待行 | Action 仓库级，交接失败未注入真实工具故障 |
| V3 | [同一个方法提案](verification/kernel-drive-20261222/probes.cjs#L136)，只换推荐名单 | 无额外依赖的同一结构化技能在首次目录内。未推荐时产生 `planning.draft.rejected`，推荐时直接接受 | 方法选择函数级，测试在首次拒绝处截停，未调用模型 |
| V4 | 同一脚本，用户只要求阅读 PDF 并在对话回答，构造错误的 PDF 文件提案 | 格式保留为 pdf，文件请求依据诊断为空 | 两个校验函数不能区分输入格式与输出义务。未宣称整个 Run 必定生成错误文件 |
| V5 | 同一脚本，聊天、PDF、表格三个交付只互换后两项顺序 | 三个正式目标都在。单值摘要从 xlsx 变为 pdf，两次 `wantsConversationAnswer` 均为 false | 有损派生视图可复现，未证明下游每个消费者都会漏交 |
| V6 | [输出合成](verification/kernel-drive-20261222/probes.cjs#L211)，已验收目标正文相同或互相包含 | 两个独立“相同”只补一个。终叶“已完成”使独立“完成”被跳过 | 用最小结构调用实际接纳判断和渲染函数，未走全程发布 |
| V7 | 同一脚本，3000 字符的已核验来源只给首字符 | available 为真，complete 为假 | 这是有用的独立事实。只能证明两者不同，不能由此断言发生错误发布 |
| V8 | 同一脚本，工具正文数值相同，仅嵌入的 resultId 改变 | Round 指纹不同 | 内容哈希包含易变身份。是否实际多开一轮还受开放目标、Gap、轮次限制 |

## 3. 逐项清单

P0 表示先守住状态、用户决定与交付，P1 表示随后消除干扰和重复工作，P2 表示有覆盖后移除历史结构。编号是清理工作单元。V 标记本次执行证据，其余按源码判断风险，未把推演当成已发生的事故。

### A. 接单、重开、等待与恢复

| 编号 | 特殊分支和干扰 | 归属与处理 | 反例和验收 |
|---|---|---|---|
| A1 P0 | [runtime-action-repository:233](../packages/agentloop/src/runtime/runtime-action-repository.ts#L233) 把匹配等待记录的 recovery_required 称为 legacyPaused，按少量原因豁免。[run-service:6914](../packages/agentloop/src/runtime/run-service.ts#L6914) 和 [run-service:6961](../packages/agentloop/src/runtime/run-service.ts#L6961) 仍生产新原因，[run-service:2496](../packages/agentloop/src/runtime/run-service.ts#L2496) 随即终止。V1、V2 | **删除按未列入白名单推定历史失权的逻辑。** 旧协议归 [run-service:1067](../packages/agentloop/src/runtime/run-service.ts#L1067)。当前有效等待由 Recovery 管，只有已派发动作的租约、fence 或正式失权事实能证明执行权丢失 | 中断前后等待原因一致，交接失败复用原 Result；真实过期、旧协议、外部 Runtime 仍各自独立处置 |
| A2 P0 | [runtime-action-repository:369](../packages/agentloop/src/runtime/runtime-action-repository.ts#L369) 复用本 Run 最新任一待恢复 Action，未在此比对 Step、Plan、原因、Gap。[runtime-action-repository:296](../packages/agentloop/src/runtime/runtime-action-repository.ts#L296) 自动修正使用 pauseRun=false，新建时去掉等待行。[run-service:2421](../packages/agentloop/src/runtime/run-service.ts#L2421) 启动续修只捞有等待行的 assessment_failed_boundary | **对齐创建和恢复条件。** 恢复由当前未完成决定的正式身份定位。核对内部修正从建 Action 到提交决定之间的可恢复性。复用同一工作，换工作要关闭旧边界 | 在建 Action、提交提案、准入前后分别崩溃。每个边界只有一个合法后继。V2 证实行形状，未实测所有断点 |
| A3 P0 | [recovery-planning:122](../packages/agentloop/src/runtime/recovery-planning.ts#L122) 允许补问缺失输入，[run-service:2366](../packages/agentloop/src/runtime/run-service.ts#L2366) 固定构造 approval/confirm，[human-loop:166](../packages/agentloop/src/runtime/human-loop.ts#L166) 不接受普通填值，[run-service:1395](../packages/agentloop/src/runtime/run-service.ts#L1395) 拒绝即取消 | **移除统一转确认。** 缺信息走已有字段、选择或文本 HIL，真正确认才允许同意或停止。回答归属具体请求，不能从“确认”推导事实或授权 | 缺日期可填日期，缺对象可选对象，明确拒绝恢复才停；两个连续请求各自回答 |
| A4 P0 | [run-service:2073](../packages/agentloop/src/runtime/run-service.ts#L2073)、[run-service:7117](../packages/agentloop/src/runtime/run-service.ts#L7117) 先准入 waiting_user，再单独建 HIL。[run-service:1358](../packages/agentloop/src/runtime/run-service.ts#L1358) 接受答案的事务结束后，[run-service:1391](../packages/agentloop/src/runtime/run-service.ts#L1391) 另写恢复回答，[run-service:1411](../packages/agentloop/src/runtime/run-service.ts#L1411) 才提交普通续办 | **合并同次状态迁移。** 请求、等待状态和对应事件要可一起恢复。回答已接受但尚未推进时，从现有记录幂等续做。模型调用放在提交之外 | 等待无请求、已答仍等待、重发答案、双端并发、重启时重复提交都要覆盖 |
| A5 P1 | [run-service:2069](../packages/agentloop/src/runtime/run-service.ts#L2069) 和 [run-service:7099](../packages/agentloop/src/runtime/run-service.ts#L7099) 两套恢复决定分发。resume_step 一处置 ready_to_resume 等待调用，另一处直接调用；ask_user、失败、换图重复实现 | **合并决定应用。** 人工推进与自动继续的交互差异放调用边界。准入、修订、待答问题、失败输出及后继选择共享一处 | 对同一已提交决定，自动、手工和重开入口准入结果、版本与事件相同，不重调规划模型 |
| A6 P1 | 初跑 [run-service:3719](../packages/agentloop/src/runtime/run-service.ts#L3719)、续办 [run-service:2242](../packages/agentloop/src/runtime/run-service.ts#L2242)、换图后 [run-service:6823](../packages/agentloop/src/runtime/run-service.ts#L6823) 的 catch 不对称。续办兜底 [run-service:2290](../packages/agentloop/src/runtime/run-service.ts#L2290) 恢复旧等待，未走另两处的模型流中断识别 | **统一按失败事实处置。** 交接失败检查已提交 Result，流中断查真实 Action 顺序，业务缺口回负责阶段。入口只传运行身份和失败记录 | 三入口分别注入同一错误。已有工具回执、无工具流中断和真实失权必须区分，已发生操作绝不重放 |
| A7 P2 | [run-service:2025](../packages/agentloop/src/runtime/run-service.ts#L2025)、[run-service:2162](../packages/agentloop/src/runtime/run-service.ts#L2162)、[recovery-planning:247](../packages/agentloop/src/runtime/recovery-planning.ts#L247) 仍给 assessment_continuation 特殊待遇。[run-service:2117](../packages/agentloop/src/runtime/run-service.ts#L2117) 已拒绝旧评估重试；[run-service:2464](../packages/agentloop/src/runtime/run-service.ts#L2464) 还识别旧检查点 | **条件退役。** 此次在当前生产树中未找到新建该原因的路径。检查已存版本和外部生产者后，把退役处理收口到协议入口，保留历史检查 | 旧候选可查，不恢复旧裁决。现行 advisory、应用验收和真实 HIL 均不能依赖旧原因 |
| A8 P1 | [Multi Host](../apps/agentloop-multi-runtime/src/runtime-host/main.ts#L201) 与 [平台](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts#L168) 调完整对账。[Local](../packages/agentloop-local-runtime/src/service/local-runtime-factory.ts#L400) 另算活跃 Run，只调规划和输入对账 | **统一重入语义。** 宿主保留所属实例、唤醒方式和活跃计数。先解决 A1，再验证是否应共用启动检查，不能直接复制一条调用 | Desktop/Local 和 Multi 用同一批等待、已答、失权、在途和跨实例记录重开，比较可执行后继 |

### B. 首次理解、中途纠正与上下文重建

| 编号 | 特殊分支和干扰 | 归属与处理 | 反例和验收 |
|---|---|---|---|
| B1 P0 | [resolver-binding:235](../packages/agentloop/src/runtime/resolver-binding.ts#L235) 默认 reply，文件、点名技能可推 execute。[resolver-binding:272](../packages/agentloop/src/runtime/resolver-binding.ts#L272)、[resolver-binding:422](../packages/agentloop/src/runtime/resolver-binding.ts#L422) 却用原 mode 判断部分历史继承；[resolver-binding:430](../packages/agentloop/src/runtime/resolver-binding.ts#L430) 再按聚合改最终 mode，同时写 requiresExecution。[run-input-decision:119](../packages/agentloop/src/runtime/run-input-decision.ts#L119) 直接传 execute，[run-service:4224](../packages/agentloop/src/runtime/run-service.ts#L4224) 未改输入时又可保留旧 mode | **拆开行动、交付、证据、继承。** 继承由关系、范围变化及实际选择决定。Runtime 绑定一次，模式若仍需要只做单向投影。显式行动要求须保留 | 同一续办省略或显式填写可推导模式，时间、来源、既定方法都应相同。插话只换交付时不能残留冲突的模式 |
| B2 P0 | [run-service:3000](../packages/agentloop/src/runtime/run-service.ts#L3000) 先算 responseOnly，[run-service:3205](../packages/agentloop/src/runtime/run-service.ts#L3205)、[run-service:3305](../packages/agentloop/src/runtime/run-service.ts#L3305) 先投影工具和候选，[run-service:3350](../packages/agentloop/src/runtime/run-service.ts#L3350) 才处理排队输入。[run-service:3401](../packages/agentloop/src/runtime/run-service.ts#L3401) 重取 canonicalState，但 [selected-inputs:49](../packages/agentloop/src/planning/selected-inputs.ts#L49) 仅重投影上传与目录。[run-service:3551](../packages/agentloop/src/runtime/run-service.ts#L3551) 仍用早先布尔值 | **按最新意图重建受影响视图。** 将直接答、方法目录、明确要求、记忆用途与扩展输入的生产挪到消费当前版本处。固定的授权上限继续保留 | 初次提案前、提案后、准入前分别把问答改制作，反向也测。比较首次方法可见性、目标以及最终请求 |
| B3 P0 | [run-service:4436](../packages/agentloop/src/runtime/run-service.ts#L4436) 汇集退役和运行中步骤的 transcript，按 toolCallId 合并；[run-service:4443](../packages/agentloop/src/runtime/run-service.ts#L4443) 给所有未完成叶同一份历史和工具证据，再走 [run-service:4869](../packages/agentloop/src/runtime/run-service.ts#L4869)、[run-service:4918](../packages/agentloop/src/runtime/run-service.ts#L4918)、[run-service:5180](../packages/agentloop/src/runtime/run-service.ts#L5180) | **删除跨叶全量注入。** 同 Step 续办保留合法原生交换，新 Step 仅按绑定准备已授权 Result。旧失败和动作事实保留诊断用途。尚未证明发生越权读取 | 两个互不相关 Step，只改一方来源。另一方历史工具结果不得进入新请求、重复判断或完成依据，原记录仍可查 |
| B4 P1 | [run-input-decision:150](../packages/agentloop/src/runtime/run-input-decision.ts#L150) 用目标全文相等参与无变化及换输入判断。[run-service:4226](../packages/agentloop/src/runtime/run-service.ts#L4226) 仅因重选输入就重算 evidenceDemand，保留 strict，其余可能归 none。[run-service:4284](../packages/agentloop/src/runtime/run-service.ts#L4284) 收集全部活动步骤退役，虽另有保留成果逻辑 | **按变化范围失效。** [selected-inputs:72](../packages/agentloop/src/planning/selected-inputs.ts#L72) 已能追踪消费者。允许重建工作图，已验收成果不重做，目标措辞不同不代表证据要求改变 | 同义改写、同目标换文件、只改时间、仅修一个独立目标，与原始任务比较有效绑定和已交付项 |
| B5 P0 | [conversation-task-intent:54](../packages/agentloop/src/runtime/conversation-task-intent.ts#L54) 全句搜格式名，[conversation-task-intent:79](../packages/agentloop/src/runtime/conversation-task-intent.ts#L79) 有格式可跳过文件请求依据，无格式要求 purpose 命中原话。[resolver-binding:285](../packages/agentloop/src/runtime/resolver-binding.ts#L285) 只对部分关系做检查。[run-input-decision:120](../packages/agentloop/src/runtime/run-input-decision.ts#L120) 另走格式处理。V4 | **文件义务先于文件编码。** Resolver 判用户是否索取输出，Runtime 核对该项依据和明确格式。输入提及、例子、否定、目录建议不能证明用户要文件。业务目的可自然表达 | 读 PDF 只回复、输出 PDF、不要 PDF、接受上轮建议、修改已有文件、文件引用纠正只改变本项 |
| B6 P1 | [task-intent:297](../packages/agentloop/src/runtime/task-intent.ts#L297) 和 [task-intent:392](../packages/agentloop/src/runtime/task-intent.ts#L392) 取最后一个文件，聊天意愿取反；[run-service:10076](../packages/agentloop/src/runtime/run-service.ts#L10076) 又从目标与标准重分类，[run-service:10129](../packages/agentloop/src/runtime/run-service.ts#L10129) 再覆盖部分字段。V5 | **去掉从单值摘要恢复多目标的路径。** 交付由当前 targetIds 对应实例提供。无正式意图的直接 API 单独核查，不让词表覆盖已绑定任务 | 混合交付调换顺序、前置叶提到输出格式、纯聊天提到附件，当前叶责任不变 |
| B7 P1 | [conversation-resolution:62](../packages/agentloop/src/runtime/conversation-resolution.ts#L62) 以是否有历史、附件、目录和 2000 字作为首次合并决策入口。[first-decision:28](../packages/agentloop/src/runtime/first-decision.ts#L28) 固定 execute、空点名方法；[conversation-resolution:154](../packages/agentloop/src/runtime/conversation-resolution.ts#L154) 又分探索、局部修正与普通理解 | **保留能省调用的实现，去掉语义差异。** 相同事实的解析、约束和合法选项不应因长短变化。只有确实缺上下文时再发现 | 1999/2001 字、空历史/无关旧轮、点名约束、草案重开配对，比较第一次有效决定与调用数 |
| B8 P1 | [runtime-clock:421](../packages/agentloop/src/runtime/runtime-clock.ts#L421) 的引文校验、[runtime-clock:551](../packages/agentloop/src/runtime/runtime-clock.ts#L551) 的局部词表、[run-input-decision:125](../packages/agentloop/src/runtime/run-input-decision.ts#L125) 的当前消息引用、[recovery-planning:461](../packages/agentloop/src/runtime/recovery-planning.ts#L461) 的修订入口并存 | **分清语义与计算。** 沿用已确认时间对象及适用目标。新时间语义回负责阶段，日历推导、时区、来源、版本和过期范围重验由 Runtime 保留 | 只换载体不重算相对日期。固定期间、行程内容、业务过滤、待确认日期与跨期修订分开测 |

### C. 规划、准入和方法

| 编号 | 特殊分支和干扰 | 归属与处理 | 反例和验收 |
|---|---|---|---|
| C1 P0 | [plan-compiler:103](../packages/agentloop/src/planning/plan-compiler.ts#L103) 根据分析画像和**可用**数据能力、推荐角色等推断形状。[plan-compiler:150](../packages/agentloop/src/planning/plan-compiler.ts#L150) 只对会话交付强制 fact_acquisition → deliver；[plan-compiler:321](../packages/agentloop/src/planning/plan-compiler.ts#L321) 在无 roundScope 时硬验。历史有失败或未完成也参与 recovery 画像 | **移除无真实依赖的强制拓扑。** 需要独立产出、审批、并行或消耗前一结果才建边。保留必要来源与覆盖要求。仅影响走工作图编译的路径 | 同目标切换聊天/文件，添加一个未选数据库，或无关旧失败，不应强制增叶。真依赖不能跳过 |
| C2 P0 | [plan-compiler:476](../packages/agentloop/src/planning/plan-compiler.ts#L476) 连续改写来源、证据、交付。[plan-compiler:762](../packages/agentloop/src/planning/plan-compiler.ts#L762)、[plan-compiler:941](../packages/agentloop/src/planning/plan-compiler.ts#L941) 按全局载体和是否终叶增删交付契约 | **由目标归属派生。** 每叶只从它承担的目标获得要求。无后继的准备叶仍是准备叶，有后继的用户交付仍需验收 | 并列聊天和文件、已交付叶被后续引用、前置研究、临时 Round、修复叶分别对比 |
| C3 P1 | [goal-execution:323](../packages/agentloop/src/planning/goal-execution.ts#L323)、[plan-compiler:741](../packages/agentloop/src/planning/plan-compiler.ts#L741)、[admission:215](../packages/agentloop/src/planning/admission.ts#L215) 分别为普通工作、单叶上传转换、初次单叶补输入；[goal-execution:325](../packages/agentloop/src/planning/goal-execution.ts#L325) 默认并入上轮所有 resultRefs | **合并唯一分配。** 当前工作消费的输入与可发现集合分开。仅在正式需要和消费者唯一时绑定，换轮和恢复不应重做已决定的选择 | 一份资料一个使用者、两资料分属两叶、上轮有无关观察、未授权或过期结果。不可为简化而全给 |
| C4 P1 | [plan-compiler:688](../packages/agentloop/src/planning/plan-compiler.ts#L688) 专门识别“把已绑定技能的人类名称误填进来源 ID”，静默移除。[admission:1265](../packages/agentloop/src/planning/admission.ts#L1265) 在能力有限时，用叶 ID 和中英文动词猜纯加载步骤 | **移除文本纠偏。** 来源用真实注册身份限制，错误只回来源字段。加载由 Runtime 准备，业务叶以消费和产出判断。不把未注册来源悄悄变成无限制 | 名称与合法来源同名、用户确实要阅读操作说明、纯激活空叶、应用固定来源均覆盖 |
| C5 P1 | [plan-compiler:518](../packages/agentloop/src/planning/plan-compiler.ts#L518)、[plan-compiler:1034](../packages/agentloop/src/planning/plan-compiler.ts#L1034) 过滤未要求的增强项，已标记 result_requirement 有单独保护；[plan-compiler:1209](../packages/agentloop/src/planning/plan-compiler.ts#L1209) 又用严格质量词表控制 checksRequired | **把标准和强度还给已有依据。** 消费明确要求、必要条件和应用检查的来源，删除仅靠“严格、导航、图表”等词判强制性的路径。物理交付核验继续独立 | “无需终检”和“必须可打开”、用户验收与可选润色分别验证。改措辞不得改变检查强度 |
| C6 P0 | [work-policy:31](../packages/agentloop/src/runtime/work-policy.ts#L31)、[run-service:8407](../packages/agentloop/src/runtime/run-service.ts#L8407) 与 [goal-execution:77](../packages/agentloop/src/planning/goal-execution.ts#L77) 对同一技能使用不同门槛。带清单而未被推荐的技能可能被排除，普通无角色技能不受此门槛。变更 [run-service:5193](../packages/agentloop/src/runtime/run-service.ts#L5193) 和恢复 [run-service:6006](../packages/agentloop/src/runtime/run-service.ts#L6006) 又按实际依赖判断。V3 | **删除推荐名单的否决权。** 一次产生经授权可行的候选，同源投影。短目录可排序和按需发现。授权、显式来源、依赖、已指定方法仍强制 | 相同提案只变推荐、目录大小或入口，应得到相同合法性。撤权、包变更、缺依赖必须失败 |
| C7 P1 | [run-service:8542](../packages/agentloop/src/runtime/run-service.ts#L8542) 低置信扩大池、强胜者截断、再补分析者；[run-service:8932](../packages/agentloop/src/runtime/run-service.ts#L8932) 对海报、设计、演示、HTML 等加分。[plan-compiler:144](../packages/agentloop/src/planning/plan-compiler.ts#L144) 以可用技能数生成 skillBound | **移交召回与排序，删除候选冒充绑定。** 明确区分可发现、建议、已选、已准入和已实际加载。搜索排序可保留，不得授予或撤销方法 | 无关记忆、工具改名、候选排列、格式变化只允许影响相关排序。无候选仍有业务能力可选 |
| C8 P1 | [run-service:3369](../packages/agentloop/src/runtime/run-service.ts#L3369) 将相同集合再包成 capabilityRecovery，[planner:725](../packages/agentloop/src/planning/planner.ts#L725) 从中重新找缺口、去重、补推荐 | **先核增量再合并。** 该生产路径没有额外原始目录，但计算过程中可能有筛选差异和新角色。只保留真正新增的事实或发现能力 | 测授权内新能力、完全同集、只有角色变化、真实来源不足，比较修正前后可用集合与额外调用 |
| C9 P1 | [initial-planning:116](../packages/agentloop/src/planning/initial-planning.ts#L116)、[goal-execution:169](../packages/agentloop/src/planning/goal-execution.ts#L169)、[run-service:3687](../packages/agentloop/src/runtime/run-service.ts#L3687)、[run-service:4330](../packages/agentloop/src/runtime/run-service.ts#L4330)、[run-service:6106](../packages/agentloop/src/runtime/run-service.ts#L6106) 分别限制修正、转独立工作、请求重试、按报错文本或提案判停 | **同一拒绝只处理一次。** 复用原决定的字段诊断、已提交前提及真实进展；外层预算限制总代价，不给相同未解决定重新发一次机会。可独立推进的工作继续 | 仅改无效 ID、调序或改报错文字不能续命。合法局部修正、授权变化、独立可用输入必须继续 |

### D. 调度、动作、上下文与进度

| 编号 | 特殊分支和干扰 | 归属与处理 | 反例和验收 |
|---|---|---|---|
| D1 P0 | [run-service:4532](../packages/agentloop/src/runtime/run-service.ts#L4532) 用叶完成判循环，forcedStepId 可绕过正常就绪选择，查无 Step 就 break。[round-progress:23](../packages/agentloop/src/runtime/round-progress.ts#L23) 可返回 continue_round，[run-service:3855](../packages/agentloop/src/runtime/run-service.ts#L3855) 只处理 next_round，其余返回 false，[run-service:3788](../packages/agentloop/src/runtime/run-service.ts#L3788) 随后尝试终态提交 | **完整处理已有三种进展。** 续办只针对已验证的当前步骤。未完成必须继续调度、等待或报状态冲突。发布层会再拦截不完整，未发现可直接假完成的证据 | 活动叶只有 running、failed、空集、过期恢复 ID，Plan 完成但正式状态未满足。每例都不应先尝试发布 |
| D2 P0 | [run-service:5168](../packages/agentloop/src/runtime/run-service.ts#L5168) 修改任务启用策略，[agent-loop:516](../packages/agentloop/src/runtime/agent-loop.ts#L516) 按同路径曾读过，把省略模式甚至显式 create 改写成 overwrite。[computer-tools:569](../packages/agentloop/src/tools/computer-tools.ts#L569) 明示 create 只创建新路径 | **删除执行循环对显式写语义的改写。** 修改目标不代表每个读过的文件都可覆盖。确定性绑定限当前目标和版本，动作语义交执行器。现有授权检查仍在 | 同时读目标和参考件，分别尝试显式创建、覆盖、追加、读后版本改变。审计未执行任何覆盖 |
| D3 P1 | [agent-loop:2855](../packages/agentloop/src/runtime/agent-loop.ts#L2855)、[agent-loop:4354](../packages/agentloop/src/runtime/agent-loop.ts#L4354)、[agent-loop:4596](../packages/agentloop/src/runtime/agent-loop.ts#L4596)、[agent-loop:4614](../packages/agentloop/src/runtime/agent-loop.ts#L4614) 在批处理、流式、实际执行和观察前多次调 guard。[execution-failure-guard:315](../packages/agentloop/src/runtime/execution-failure-guard.ts#L315) 会改变半开状态 | **分开只读预判与一次状态推进。** 保留实际调用前授权、真实观察身份、配额和顺序。流式与普通工具都按同一回执记一次进度 | 同一合法调用在两种传输下尝试和提交次数一致。流式尾部失败后已经派发的动作仍有回执 |
| D4 P1 | [agent-loop:1437](../packages/agentloop/src/runtime/agent-loop.ts#L1437) 定义 recordOutcome，但自动验收 [agent-loop:2138](../packages/agentloop/src/runtime/agent-loop.ts#L2138) 手工重复一段 guard、证据和事件处理；普通调用 [agent-loop:2964](../packages/agentloop/src/runtime/agent-loop.ts#L2964) 与自动准备 [agent-loop:1575](../packages/agentloop/src/runtime/agent-loop.ts#L1575) 走共用逻辑 | **合并提交后处理。** 来源不同只决定生成何种调用。统一错误、凭据、域更新、观察及下轮可见性。未核明独立插件副作用前不机械替换 | 手动、自动做同一核验，比较 Action、Result、事件、上下文以及插件回调次数 |
| D5 P1 | [agent-loop:1627](../packages/agentloop/src/runtime/agent-loop.ts#L1627)、[agent-loop:2450](../packages/agentloop/src/runtime/agent-loop.ts#L2450)、[agent-loop:3063](../packages/agentloop/src/runtime/agent-loop.ts#L3063)、[agent-loop:3203](../packages/agentloop/src/runtime/agent-loop.ts#L3203)、[agent-loop:3336](../packages/agentloop/src/runtime/agent-loop.ts#L3336)、[agent-loop:3447](../packages/agentloop/src/runtime/agent-loop.ts#L3447) 各自触发停滞审查。方法拒绝按缺失项集合与当前观察哈希判重，只在本循环生效；[execution-failure-guard:312](../packages/agentloop/src/runtime/execution-failure-guard.ts#L312) 另有 read_result 例外 | **保留不同事实的比较，合并停滞后的去向。** 相同缺失项不能单独证明其他工作都无解。保留可用成果、独立动作和受控读回。不能把动作指纹当执行授权 | 同缺口另一条合法路线、新读回窗口、有无新产物、相同拒绝重开各测；无进展只停当前修正 |
| D6 P2 | [agent-loop:3562](../packages/agentloop/src/runtime/agent-loop.ts#L3562) 与 [agent-loop:3643](../packages/agentloop/src/runtime/agent-loop.ts#L3643) 相同的最后一轮额外机会发放和事件，另有 [agent-loop:3408](../packages/agentloop/src/runtime/agent-loop.ts#L3408)；截断计数 [agent-loop:1664](../packages/agentloop/src/runtime/agent-loop.ts#L1664)、[agent-loop:2588](../packages/agentloop/src/runtime/agent-loop.ts#L2588)、[agent-loop:3242](../packages/agentloop/src/runtime/agent-loop.ts#L3242) | **先合并完全相同的发放块。** 区分输出被截断、已获新事实待综合、候选待修正。各自触发原因要保留，不增加默认轮次 | 同轮并发命中只加一次。恰好到预算边界、有已提交动作、连续空截断三组对照 |
| D7 P1 | [execution-context-policy:470](../packages/agentloop/src/runtime/execution-context-policy.ts#L470) 按工具名称中 write/read 等词补共享证据提示，[step-semantic-frame:231](../packages/agentloop/src/runtime/step-semantic-frame.ts#L231) 从标准文本猜导航，[context-assembler:2528](../packages/agentloop/src/runtime/context-assembler.ts#L2528) 按工具名和 schema 特化展示 | **去除从名称推业务需要。** 用已声明能力、依赖、来源、覆盖与实际目标决定需要。JSON、文件、表格等精确读取编码保留。展示风险与权限问题分开 | 只改工具名称不改契约，必要输入和 QA 要求一致。Chat、Responses 最终发送体核对撤权和原生配对 |
| D8 P1 | [run-service:4913](../packages/agentloop/src/runtime/run-service.ts#L4913) 继承直接依赖工具证据，[run-service:4948](../packages/agentloop/src/runtime/run-service.ts#L4948) 另准备精确 Result，[run-service:5528](../packages/agentloop/src/runtime/run-service.ts#L5528) 又合并候选证据。[bound-result-preparation:131](../packages/agentloop/src/runtime/bound-result-preparation.ts#L131) 区分可用和完整，[step-result-committer:86](../packages/agentloop/src/runtime/step-result-committer.ts#L86) 使用 available。V7 | **区分便于导航的历史与满足当前要求的证据。** 全量任务核对同来源版本、范围和选择覆盖；局部任务不强制读完整源。保留 [result-window-budget:5](../packages/agentloop/src/runtime/result-window-budget.ts#L5) 和 [result-assessment:40](../packages/agentloop/src/runtime/result-assessment.ts#L40) | 已见首字符不能证明全表。局部窗口可以支持对应局部结论。来源撤权、换版、零行、零值、空文本须独立检查 |
| D9 P1 | [agent-loop:3462](../packages/agentloop/src/runtime/agent-loop.ts#L3462)、[agent-loop:3510](../packages/agentloop/src/runtime/agent-loop.ts#L3510)、[agent-loop:3577](../packages/agentloop/src/runtime/agent-loop.ts#L3577) 分文件回执、结构化工具直出、综合候选等先后顺序。[agent-loop:1415](../packages/agentloop/src/runtime/agent-loop.ts#L1415) 停滞也可产生候选。[agent-loop:3905](../packages/agentloop/src/runtime/agent-loop.ts#L3905) 支持多种历史正文形状 | **先确定候选的目标和用途。** 结构化结果可作为材料，受权直出须有明确依据。收口候选进入执行定稿的条件。保留诊断与可交付快照的区分 | 仅有来源摘要、工具自带成文、正式文件加聊天、相同正文新版本、无可交付成果。未核完外部生产者前不删旧形状 |

### E. 提交、轮次和终态

| 编号 | 特殊分支和干扰 | 归属与处理 | 反例和验收 |
|---|---|---|---|
| E1 P0 | 开始 Step [run-service:4546](../packages/agentloop/src/runtime/run-service.ts#L4546)、评估 [run-service:4938](../packages/agentloop/src/runtime/run-service.ts#L4938) 在同一事务推进两边。完成时 [step-result-committer:124](../packages/agentloop/src/runtime/step-result-committer.ts#L124) 经 [plan-repository:161](../packages/agentloop/src/planning/plan-repository.ts#L161) 提交 Plan 与已发布结果，返回后 [run-service:5952](../packages/agentloop/src/runtime/run-service.ts#L5952) 单独提交 Canonical 状态。[plan-repository:184](../packages/agentloop/src/planning/plan-repository.ts#L184) 失败写入又没有相同的运行中条件 | **让一次 Step 完成有一个事务边界。** 复用现有数据库事务、输入栅栏、Plan 版本和 Canonical revision。外层失败不得覆写已提交成果。昂贵读取与外部调用不能为此包进长事务 | 注入完成写入后、正式状态提交前故障与过期版本、取消竞争。结果应一起生效或一起未生效，已提交工具回执不重放。当前为源码确认的窗口 |
| E2 P1 | [run-service:3854](../packages/agentloop/src/runtime/run-service.ts#L3854) 决定下一轮，[terminal-committer:115](../packages/agentloop/src/runtime/terminal-committer.ts#L115) 和 [run-round-repository:117](../packages/agentloop/src/runtime/run-round-repository.ts#L117) 分别构造本轮和上轮进展键。[round-evidence:10](../packages/agentloop/src/runtime/round-evidence.ts#L10) 依赖整个正文和含包装字段的回执。V8 | **统一派生有意义的进展。** 比较同一义务下的新覆盖、有效结果与解决的缺口。保留原始版本和身份，不删除业务数据中的同名字段。继续保留轮次预算 | 同事实只换包装 ID、同内容不同授权来源、真实新增窗口及需求变更四组。比较能否推进，不能只看哈希是否变化 |
| E3 P1 | [run-service:3885](../packages/agentloop/src/runtime/run-service.ts#L3885) 先提交下一轮，[run-service:3895](../packages/agentloop/src/runtime/run-service.ts#L3895) 再争规划租约。失败抛冲突，外层还有 [run-service:3748](../packages/agentloop/src/runtime/run-service.ts#L3748) 的整 Run 终止路径，[run-service:2542](../packages/agentloop/src/runtime/run-service.ts#L2542) 同时可拾取未持租约的轮次 | **提交后以当前所有权为准。** 失去竞争的旧调用不能替新持有者判失败。区分已被领取、未开始与确实不可恢复 | 下一轮事务后暂停，第二个服务先领取，原服务继续。核对仅一次规划和一个当前持有者。并发窗口待实测 |
| E4 P1 | [run-service:9457](../packages/agentloop/src/runtime/run-service.ts#L9457) 选完成原因，[step-result-committer:138](../packages/agentloop/src/runtime/step-result-committer.ts#L138) 再判断 caveat，[terminal-committer:52](../packages/agentloop/src/runtime/terminal-committer.ts#L52)、[terminal-committer:139](../packages/agentloop/src/runtime/terminal-committer.ts#L139) 两条完成分支又分别扫描。[terminal-committer:83](../packages/agentloop/src/runtime/terminal-committer.ts#L83) 是单项转调 | **合并完成分类和共用核验。** 仍需提交时查最新状态、阻塞项、当前来源、版本、发布和 HIL。非阻塞说明不可变成额外否决，也不可放行核心缺口 | 多项提示同时存在、退役旧叶、阻塞和非阻塞并存、应用真实验收、auto_approve 与 advisory |
| E5 P0 | [run-service:10367](../packages/agentloop/src/runtime/run-service.ts#L10367) 先取终叶正文，再用 includes 与 Set 补独立接纳项。调度拓扑、字符串包含关系参与最终呈现。V6 | **以 [canonical-run-state:887](../packages/agentloop/src/runtime/canonical-run-state.ts#L887) 的目标及认领身份组织交付。** 允许共享相同正文，但保留每一项与实际版本的对应关系。普通叙述、轮次摘要和正式交付分开 | 两个相同答案、短句被包含、一个目标对应多文件、被替换的步骤已交一部分、辅助叶末尾有文本 |
| E6 P0 | 首次 [run-service:3611](../packages/agentloop/src/runtime/run-service.ts#L3611)、续办 [run-service:2236](../packages/agentloop/src/runtime/run-service.ts#L2236)、插话澄清 [run-service:4091](../packages/agentloop/src/runtime/run-service.ts#L4091)、恢复后直接完成 [run-service:6730](../packages/agentloop/src/runtime/run-service.ts#L6730) 和换图后 [run-service:6819](../packages/agentloop/src/runtime/run-service.ts#L6819) 分别发终态事件。首次还通知扩展并处理历史目标更新 [run-service:3622](../packages/agentloop/src/runtime/run-service.ts#L3622) | **合并正式提交后的投影。** 以提交的最终 Plan 与 Outcome 为准，利用已有事件事务及幂等机制。明确同一种完成对扩展和会话历史的承诺；不能让通知故障抹掉已经发生的交付 | 五个入口比较正式结果、事件顺序、会话取代关系、下载项和 [模板反馈](../packages/agentloop-plan-template/src/plugin.ts#L149) 次数。注入提交后断连 |
| E7 P1 | [automatic-registration:18](../packages/agentloop/src/runtime/automatic-registration.ts#L18) 以整批最新成功及历史中从无登记调用等条件触发自动登记，[candidate-deliveries:33](../packages/agentloop/src/runtime/candidate-deliveries.ts#L33) 还允许拿内部 artifactId 补 artifactRef | **保留确定性登记，清理用调用历史代替当前版本的判断。** 明确已登记、失败、版本变化、待选多候选和完整集合。先统一对外引用生产者，再清掉错误字段别名 | 一次登记失败后修正、文件改版、多选歧义、同名不同版本、并行无关失败，既不重复登记也不漏验 |

### F. 宿主策略、业务例外与真正应该保留的分支

| 编号 | 现在的行为 | 处理边界和验收 |
|---|---|---|
| F1 P1 | [Router](../apps/agentloop-multi-runtime/src/router/api/task-submission.ts#L45) 按云端策略给默认值，[Host](../apps/agentloop-multi-runtime/src/runtime-host/service/runtime-host-service.ts#L304) 固定 true 又在 374 行校验布尔值，[Local](../packages/agentloop-local-runtime/src/service/local-run-admission.ts#L129) 默认 false，[Desktop](../apps/agentloop-desktop/src/api/desktop-api.ts#L278) 主动传 true | 浏览器不可覆盖服务端策略已有[明确约定](cloud-default-tools-fix-20261205.md)。区分浏览器字段、可信调度值和实例实时授权。核清可信 false 是否应生效，再删除重复赋值或无效参数。当前不定性为越权。测浏览器、内部调度和模块拒绝 |
| F2 P1 | [run-service:5260](../packages/agentloop/src/runtime/run-service.ts#L5260) 接应用的零行业务证明，[canonical-run-state:467](../packages/agentloop/src/runtime/canonical-run-state.ts#L467) 重写唯一文件目标为聊天，[run-service:6266](../packages/agentloop/src/runtime/run-service.ts#L6266) 在内核构造专门的英文业务步骤。原因为 [524c52e2](report-empty-result-20261219.md) | **业务空值由应用证明，交付替代须有正式依据。** 按应用约定保留合法空结果处理，核对“即使无数据也请给空表”的显式要求。通用层只核准许的目标变化和正式回执。空、部分失败、无权限、批量部分为空不可混淆 |
| F3 保留 | [应用](../apps/agentloop-multi-runtime/agents/report-agent/module.mjs#L29) 声明方法、输入和回执，[领域判定](../apps/agentloop-multi-runtime/agents/report-agent/src/report-continuation.mjs#L73) 检查公司、期间、完整零行，[交付集合](../apps/agentloop-multi-runtime/agents/report-agent/src/report-continuation.mjs#L181) 校验文件 | 这些条件提供业务事实，留在应用。不能据此猜测每个用户都要求某个格式、固定附件数或固定工作图。[required-result-inputs:41](../packages/agentloop/src/runtime/required-result-inputs.ts#L41) 的声明依赖、受控物化和正式回执保留 |
| F4 保留并合并投影 | [capability-catalog:199](../packages/agentloop/src/planning/capability-catalog.ts#L199) 在 [run-service:4643](../packages/agentloop/src/runtime/run-service.ts#L4643) 与 [execution-tool-scope:32](../packages/agentloop/src/runtime/execution-tool-scope.ts#L32) 复用；[run-service:4744](../packages/agentloop/src/runtime/run-service.ts#L4744) 对直接命令另做限制 | 区分可供已准入动作委托的工具与模型可直接调用的工具。可把直接调用条件归入现有 directStepToolNames，不能简单删除命令限制。检查同种方法在不同载体下可行性、未授权 shell、撤权与包换版 |
| F5 保留 | [run-input-repository:44](../packages/agentloop/src/runtime/run-input-repository.ts#L44) 输入幂等、[runtime-action-repository:175](../packages/agentloop/src/runtime/runtime-action-repository.ts#L175) 派发前检查、[runtime-action-repository:414](../packages/agentloop/src/runtime/runtime-action-repository.ts#L414) 提交 fence、[step-result-committer:92](../packages/agentloop/src/runtime/step-result-committer.ts#L92) 重读来源、[terminal-committer:247](../packages/agentloop/src/runtime/terminal-committer.ts#L247) 复核文件 | 分别保护不同时间点的真实变化。删重复业务推断不能删这些核验。撤权、版本竞争、失败回执、已经提交后交接失败都应测试 |
| F6 保留 | [run-service:5513](../packages/agentloop/src/runtime/run-service.ts#L5513) 限制复核，[run-service:5833](../packages/agentloop/src/runtime/run-service.ts#L5833) 区分应用检查和意见，[terminal-committer:63](../packages/agentloop/src/runtime/terminal-committer.ts#L63) 拒绝用模型意见批准发布；[redis-run-event-journal:73](../packages/agentloop/src/runtime/redis-run-event-journal.ts#L73) 处理事务完成与丢弃，[model-provider-transport:101](../packages/agentloop/src/runtime/model-provider-transport.ts#L101) 核对发送尾部 | 审阅、发布、事务耐久性、供应商编码各有独立事实。清理时保留用户明确外部验收、模型失败可继续定稿、事件序列、缓存前缀与撤权。不能把兼容或 catch 字样直接当作删除依据 |

## 4. 哪些确实是历史问题留下的补偿

下表区分能查到的引入机制和本次推断。提交号用于核查当时的表达，不代表当前文件整段都来自同一提交。工作树里拆出的新文件沿函数名追溯，未找到原始需求的不虚构 Run。

| 历史证据 | 原先要解决的事情 | 当前如何保住原价值 |
|---|---|---|
| `95227fa2`、`64d25371`，以及 [旧等待迁移测试](../packages/agentloop/tests/runtime-actions.test.ts#L394) | 失权旧等待不应永久挂住。后续又有流中断和交接失败的正式等待 | A1 显式识别历史记录，增加当前有效等待的反向测试。保留真实租约失效终止 |
| `0424ddc3`、[执行定稿改造](execution-led-assessment-results-20261220.md) | 旧评估完成后续办，后来撤掉模型批准权 | A7 清理活动协议中的旧续办条件，不抹去历史评估和候选 |
| `33178cc2`、`47fc75b6`、[方法职责记录](skill-planning-ownership-20261218.md) | 早期 Plan-first 依赖词法和角色区分工作，避免加载空步骤或错挑文件生成器 | C4、C6、C7 交由正式任务、方法选择和绑定。旧词法最多用于召回 |
| `5f4d9afa`、`19853227` 通过 git log -S 跟踪拓扑、名称纠正函数 | 把数据取得与交付分开，修正模型误填来源 | C1、C4 保留强制来源与正式输入，去掉无实际依赖的固定图和静默改写 |
| [交付权威](delivery-authority-20261221.md)、[方法选择修正](method-selection-repair-92b4f475.md) | 防止擅自增文件，避免一项方法错误让其余工作都停止 | B5、C9 保留请求依据与部分有效选择，删除由格式词和全文匹配代替决定的路径 |
| `5fcaf34d`、`1397915f`、[自动登记](goal-artifact-registration-results-20261220.md) | 历史修改文件写入归一、结构化工具结果综合、文件存在却缺登记 | D2、D6、D9、E7 分开保存动作语义、合成机会、登记和交付。提交只证明代码来源，未证实每一分支对应哪个业务请求 |
| [决策边界实施](decision-boundaries-implementation-20261221.md)、[任务语义继承](task-semantic-inheritance-20261221.md)、[上一轮回归](method-availability-e165eb5c.md) | 已经统一输入、目标、方法依赖与交付的若干路径 | B2、B3、C2、D5、F4 复查新旧交界。不要把已撤销的默认附件数量、旧模式过滤依赖再报作当前缺陷 |

## 5. 实施次序与验收

| 批次 | 先集中处理 | 能够删掉的条件 | 必须通过的对照 |
|---|---|---|---|
| 1 先让状态可重入 | A1–A6、A8、D1、E1、E3 | 未识别等待原因即失权，入口各自应用恢复决定，完成和正式状态分次生效，继续本轮误入终态 | 进程重开、崩溃断点、两个服务争用、取消、连续 HIL。以真实数据库读回为准。D2 的显式写语义可独立先处理 |
| 2 再统一首次与变更 | B1–B8、C6、F1 | 旧视图残留、跨叶注入、交付与来源互推、推荐二次裁决 | 同一最终用户意图分别走首次、插话、答复、恢复。有效目标、输入版本、当前可行方法一致。真实授权差异只影响依赖项 |
| 3 精简规划与动作 | C1–C5、C7–C9、D3–D9、F4 | 预设形状、层层修案、同一调用多处推进计数、按名称推需要、重复宽限 | 普通任务不额外建图。真多源、调用失败修正、工具并发、流中断、跨叶精确材料。核对首个有效动作、重复查询、轮次、时间和 Token |
| 4 统一成果和发布 | E2、E4–E7、F2 | 以末叶、子串、包装 ID、调用历史代替真实目标进展，多个入口各自收尾 | 混合目标、独立同文、换版、空结果、局部失败、重开与全链路下载。已验收项都有正式关联，核心未交付不标完成 |
| 5 清理退役路径 | A7 及上述各项仅为旧协议存在的别名、字段和测试夹具 | 只在生产者、消费者和存量迁移已查明后删除。历史事实保留可查 | 对已有运行明确区分可继续、须迁移、只读历史。确认当前宿主无双读、双写或静默恢复旧协议 |

可以直接开展的小改动包括合并 D6 的两份相同发放逻辑、删除 [run-service:10397](../packages/agentloop/src/runtime/run-service.ts#L10397) 对 isPlanLeafComplete 的纯转调、统一 E2 的进展键序列化。它们只减少维护点，不能替代第一批的状态问题。

每批都需验证内核、默认 Resolver/Planner、固定模板、Local/Desktop、Multi Runtime 和应用扩展。先比较实际有效决策和交付，后看开销。涉及请求时核对 Chat 与 Responses 最终发送体、稳定前缀和撤权。涉及持久化时分别验证 SQLite 与实际部署后端。data-agent 的 `src/application-planner.ts:3–16` 仍引用旧规划器，须在消费方迁移验证，不能在内核恢复一套旧入口。

## 6. 范围与复核

[逐文件清单](verification/kernel-drive-20261222/inventory.tsv)由[语法扫描](verification/kernel-drive-20261222/inventory.cjs)生成。覆盖 packages 和 apps 各 src、应用 agents 下的 src 与 module.mjs，含未跟踪文件。排除声明、测试、夹具、vendor、dist 和依赖目录。另查了应用模块、相关业务脚本、测试与历史文档，未把所有 Python、外部插件、其他仓库、已安装包和线上实例纳入语法统计。

| 范围 | 文件 | 源码行 | if | 条件表达式 | catch |
|---|---:|---:|---:|---:|---:|
| 内核 runtime | 185 | 54,734 | 4,406 | 3,395 | 210 |
| 内核 planning | 41 | 10,592 | 780 | 519 | 12 |
| 内核其他 | 104 | 25,445 | 1,911 | 1,036 | 136 |
| 其他包，含 Local、默认模块、模板、记忆、连接器 | 93 | 17,863 | 1,362 | 1,001 | 93 |
| Multi Runtime、Desktop、账户服务 | 114 | 12,022 | 1,538 | 502 | 95 |
| 合计 | 537 | 120,656 | 9,997 | 6,453 | 546 |

统计只用于界定范围和定位。没有把 9,997 个 if 都判成问题。逐项分析集中在能改变运行去向、有效输入、正式目标、权限范围、进展和发布的分支。源码链接行号对应本次工作树。

在仓库根目录使用 Node 26、现有依赖和 ripgrep 即可重复检查。

```sh
node --disable-warning=ExperimentalWarning docs/verification/kernel-drive-20261222/inventory.cjs
node docs/verification/kernel-drive-20261222/probes.cjs
```

第二条使用临时 SQLite 和内存库、合成输入、模拟模型，临时工作区结束后清理。诊断脚本输出观察值，不把错误行为锁成应通过的断言。改变实现后应将相应正反例转成正式回归。此次未跑全量测试、未进行真实模型与业务验收、未重放私有请求、未重启或部署，也没有修改运行逻辑。
