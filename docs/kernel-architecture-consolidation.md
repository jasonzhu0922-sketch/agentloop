# AgentLoop 内核架构排查与收口

本台账以当前工作树及实际入口为准。2026-12-22 两份实施记录用于定位路径；其验收数字属于旧候选。开始时已有 209 个已跟踪文件在修改，本轮不重置这些内容。

| 区域与事实 | 实际入口和正式拥有者 | 分叉判定、处理与反例 |
| --- | --- | --- |
| 1. 有效意图、目标、来源 | 默认 Resolver 与运行中输入各自提出草案，进 `resolveTaskIntent`。`CanonicalRunStateRepository` 记录当前意图，`RunInputRepository` 记录插话处理，`HumanLoopRepository` 记录问题与回答 | 草案场景不同可以保留。核对旧目标、时钟、作用域和已确认输入的继承。重点复验运行中纠正、HIL 和重开 |
| 2. Plan、准入与当前工作 | 默认 Planner、普通工作、固定方法、插话和 Recovery 经 RunService 进入 PlanRepository 与 Canonical 绑定 | 新建与修订有不同前置条件。检查保留 Step 与修订版本的真实关系。追踪当前 Plan 版本到 Step 发布 |
| 3. 授权、动作与 Result | ToolRegistry、Skill/executor、MCP、RuntimeActionRepository、RuntimeResultRepository | schema 可见性、调用、结果读取和发布归属在不同时间点验证。核对授权变化与回执，保留这些独立核验 |
| 4. 恢复、等待与停止 | 初始规划恢复、当前 Step 恢复、运行中输入、HIL、取消和宿主重开；正式事实分别来自 Action、HIL、输入队列和恢复记录 | 保留两类恢复生命周期，检查预算和终态传播。失败事件仍由多个调用方生成，检查哪些只是展示和哪些写正式状态 |
| 5A. Step 发布 | StepResultCommitter 根据当前 Plan、评估和证据生成 Result，PlanRepository 提交 Step | 确认需要修复。旧事务只核对 Step 仍在 running，缺 Plan 版本比较。反例是在准备发布以后改变仍在运行的 Step 所在的 Plan 版本 |
| 5B. Round 和 Run 使用哪条评估 | Step Result 明确绑定 assessmentRef 和 publication decision。TerminalCommitter 的 Round / Run 各自再选最新评估，RunService 还单独从最后一条评估决定 caveat | 确认重复消费。合并到 TerminalCommitter，以正式回执关联评估，继续独立核验实际目标、版本、文件、合同和规则。反例是发布后插入一条未参与发布的评估，Round 或 Run 的回执和终态应保持不变 |
| 6. 阶段视图、发送和遥测 | Resolver/Planner/Execution/Assessment/Recovery 各有选证职责，统一视图与模型适配器负责派生和编码，Chat/Responses 各有原生协议 | 发送角色、精确来源和权限必须按实际发送体核验。不同协议编码保留。未看到当前阶段工具 schema 可以代替 grant 的依据 |

## 宿主边界

Local factory 和 Multi factory 构造 RunService，Desktop 通过 Local Runtime 请求运行。Multi Host 还拥有派发与查询映射。data-agent 在独立仓库，当前依赖固定的 vendor tarball，已有自定义 Planner、执行器和运行设置。验证源码、候选及应用链路时分别记录，不能用现有安装的旧包代替候选。

## 实际收口和删除的路径

| 项 | 删除或迁移 | 现行正式入口 | 反例及结果 |
| --- | --- | --- | --- |
| P1 Step 的发布版本 | 删除只凭相同 Step ID 和 running 状态即可提交的路径。内部唯一生产者迁移到传递预期 Plan 版本的 `completeStep`。将通用 `markPlan` 收为内部运行状态辅助方法 | StepResultCommitter 准备 Result。PlanRepository 在同一事务核验输入队列、Run 状态、Step 状态、Plan 版本并提交。Canonical 同事务绑定 | [Canonical 回归](../packages/agentloop/tests/canonical-run-state.test.ts) 用仍在运行的 Step 对比旧 Plan 和当前 Plan。旧版本准备和写入均拒绝，当前版本仍可发布。独立事务回滚用例核对无 Round、无 Canonical 终态 |
| P2 Round 和 Run 的发布凭据 | 删除 Round 与 Run 各按最后一条 Assessment 判通过的分支、RunService 的另一次完成原因选择和 Outcome 的三个完成入口。停止公开导出仅供内部持久化的 RunOutcomeRepository，历史行可读。当前仓库及 data-agent 未找到其外部调用 | TerminalCommitter 从已发布 Step Result 关联 assessmentRef，核对 Canonical 的评估与 Result 身份，独立检查当前 Plan、目标、版本、应用合同、文件和 HIL。Round 与 Run 消费同一组正式凭据，Run 完成原因依已发布 caveat 推导 | [跨轮回归](../packages/agentloop/tests/round-scope.test.ts) 和 [终态回归](../packages/agentloop/tests/canonical-run-state.test.ts) 在发布后追加未参与发布的模型评估。两条入口均保留原评估，完成和后续读回成功。已保留的文件评估可跨无关 Plan 修订使用 |
| P3 文件组的正式成员 | 删除 RunService 候选验收重新读取并解析 Skill stdout 的路径，以及只返回整个 Result 地址的专有缺口。Report 的应用回调增加现有产物槽 ID，已迁移唯一生产方。通用候选继续用原有 `deliveries` 参数，现有登记工具、终态和下载协议不变 | Report/Skill 解释完整成员。命名动作将应用声明与该次已核实的工作区路径、字节数、SHA-256 配对，写入已有 `skillAction.deliveryOutputs` 及已选槽的正式输出绑定。Runtime 沿用相同集合做自动登记和候选验证。部分候选给出缺失路径及可用登记句柄 | [命名动作和真实执行器回归](../packages/agentloop/tests/skill-invocation-boundary.test.ts) 对照正确版本与伪造版本，保留失败时实际观察的效果。合成正文及附录由真实本地命令生成，自动登记一次、发布一次，重开可下载且字节匹配。[部分候选回归](../packages/agentloop/tests/candidate-deliveries.test.ts) 核对缺口不因改写正文消失，完整选择可继续 |

本轮未新增并行发布、二次登记或报告专属恢复协议。旧数据库的结果及评估仍可检查，未迁移或重放正在运行的旧版 Report 动作。部署前需要验证带旧包和旧动作回执的在途 Run；不能从旧记录推造新的附件成员。动态产物必须可被本次执行器观察，文件观察截断或版本不匹配时会返回拒绝并保留实际副作用。

## Report Agent 原始案例

`3b730e76` 的日志在第 240 和 287 条事件重复报告同一个生成回执的文件成员缺失。第 262、263 条只确认文件验收工具成功。第 288 条记录缺口未变化，第 305 条以 `STEP_NOT_COMPLETED` 结束。尚未进入终态发布。触发拒绝的代码由上一轮 `243b1d82` 引入。

源码复核确认这个检查在 Report 模块只用于禁入供应商报告的 `report/generate`。普通 DOCX 报告路径会生成正文与两份独立附件，ZIP 路径可将其作为一个文件，合法的主件限定也可能只产生一个文件。原命名动作声明只有 `output` 入口路径，候选校验又从 stdout 按另一套规则读取实际集合。两份契约无法保证给出同一选择。此次修复解决这个结构矛盾。原附件没有生成回执正文和候选登记清单，未独立核实该 Run 当时具体缺了哪一份，也未用真实业务数据重跑原 Run。

## 生命周期覆盖与仍存在的重复

| 区域 | 核对的实际生产者、消费者与重开 | 本轮处置和边界 |
| --- | --- | --- |
| 意图与生效 | 默认 Resolver 的首次和历史入口，经 `resolver-binding` 绑定；运行中输入经 `run-input-decision` 绑定；二者共用 `resolveTaskIntent`。Canonical 消费工作、目标和来源，HIL 与 RunInput 分别存正式回答和处理记录。Local、Desktop 和 Multi 走相同 RunService | 未重写。首次决策与插话仍要求模型同时填有效目标和逐字约束，出现两条真实原话合并或改写后被拒的实模失败。来源、授权与事实绑定仍须独立核对。需收敛约束的表达和纠正契约，禁止用容许改写来降低约束权威 |
| 规划与准入 | 默认 Planner 由 Local 和 Multi 注入，普通工作、方法选择、固定工作、Plan 图与恢复经 RunService；PlanRepository 持久化创建、修订和版本快照；Canonical 拥有有效任务与当前 Plan 绑定 | 本轮收口发布对 Plan 版本的继承。普通 / 固定 / 变更 / Recovery 的选择前提有差异，保留独立提案入口。插话、变更、Recovery 仍各自在 RunService 组织 Plan 和 Canonical 的提交事务，未提取统一事务协调，未证明所有故障点等价 |
| 执行与证据 | RuntimeTool 和 Skill manifest 投影工具及步级授权；MCP、命名动作进入 ToolRegistry 和标准执行器，Action/Result 独立记录，Workspace 观察从动作提交派生；Result 读取有 Run 内、跨 Step、跨 Run 的来源作用域 | 收口正式文件组与选中版本。schema、实际调用的 grant、持久化事务及发布重核覆盖不同时间点。回归覆盖撤权、动作结果承接、精确读回；未压测全部远程连接器和后端并发 |
| 失败与续接 | 对照执行失败边界、初始规划恢复、运行中输入尝试、Step Recovery 提案、HIL、取消和 Local/Multi `reconcileInterruptedRuns`；Outcome 负责停止状态，事件供显示 | 仍有多处无进展记忆。RunService 的方法/源缺口指纹、AgentLoop 的候选与证据指纹、Recovery 提案预算分别运行。其中相同缺口换入口是否能重获机会没有全量证明。停止状态统一进 Outcome，异常原因事件仍由多个调用点写，未收口为单一投影 |
| 定稿与发布 | 候选、应用显式检查、Step Result、Round、Canonical、Outcome、Host 下载投影 | P1 至 P3 已收口。`auto_approve` 无内部审阅，`advisory` 是有限建议。登记、正式发布与下载授权独立核对。部分成果不能关闭缺失的交付目标。未做旧版在途 Report 和生产部署验收 |
| 上下文与工具协议 | Resolver、Planner、Execution、评估、Recovery 各自装配；Adapter 与 SDK 负责编码，权限及运行版本来自 Runtime。核对 `history-prefix-contract`、`prefix-cache-contract`、`run-input` 和 Multi proxy 的发送回归 | Chat 和 Responses 的实际发送角色、工具 schema 和精确数据有本地传输边界测试。阶段选证职责合理独立。当前上下文仍有目标原话/有效目标、正式约束/派生上下文组合，未逐请求完成全量冗余计量。没有更改缓存默认或启用正文释放。真实模型覆盖 Chat |

## 验证与部署边界

- 源码与隔离候选的内核全量回归为 **3007 通过、0 失败、8 跳过**。新增真实执行器组合测试随后独立通过。全量日志见 [kernel-full.log](../verification/kernel-architecture-consolidation/kernel-full.log)。候选构建含内核、Resolver、Planner、Local Runtime 及其他依赖包，共 13 个。
- 实际消费方的隔离测试覆盖默认 Resolver 3、Planner 2、Plan Template 15、Local Runtime 137、Desktop 254、Multi/Report 50 通过另 1 跳过、Multi 标准契约 4 组共 50 通过。两宿主类型检查通过。若各组有重叠，不等于合计独立案例数。Report 的现有导出测试执行真实 Skill、合成 MCP 回执和真实 XLSX，涵盖初选导出和工作变更后导出。详见 [消费汇总](../verification/kernel-architecture-consolidation/consumer-results.json)。
- data-agent 在独立副本比较固定包与候选包，分别有 50 和 49 条 TypeScript 诊断。候选仍有旧 Planner 入口与旧会话输入字段迁移问题。未改动 data-agent 仓库，也未验证实际业务兼容。见 [对照](../verification/kernel-architecture-consolidation/data-agent-results.json)。
- SQLite 和 Redis 测试覆盖正常流程、失败 Recovery、HIL、取消、至少一次真实执行器效果、事务崩溃模拟和重开。真实模型没有跑独立 Recovery 案例。未在真实 Desktop 图形界面或生产 Multi 实例运行此次候选。
- 实模范围经本轮明确批准，只发送合成任务、测试记录和公开地名至 `https://aigw.baocloud.cn/v1/chat/completions` 的 `DeepSeek-V4-flash-GC`。未接真实账套、地图 MCP 或原 Report 的私有数据。验证脚本限制最终请求 HTTPS 目标和模型，禁止重定向。另记录实际请求角色、字节、哈希和用量。旧数据和生产均未写入，无部署或服务重启。

| 实模样本 | 正式结果与复核 | 请求 | 秒 | 输入 / 输出 Token |
| --- | --- | ---: | ---: | ---: |
| [普通计算](../verification/kernel-architecture-consolidation/live-synthetic.jsonl) | 703，重开相同 | 2 | 5.055 | 20649 / 50 |
| 合成账套查询 | 一次查询，正确代码 QH-617，重开相同 | 4 | 10.202 | 40710 / 151 |
| 模拟路线 | 一次模拟数据，152 公里和 108 分钟，重开相同 | 4 | 9.653 | 40837 / 171 |
| [路线原插话](../verification/kernel-architecture-consolidation/live-route-steer.jsonl) | Resolver 两次重复提交组合改写，拒绝落地。插话未处理，Run 失败 | 5 | 13.385 | 35715 / 342 |
| [路线短句对照](../verification/kernel-architecture-consolidation/live-route-steer-short.jsonl) | 插话 applied，数据源只查一次，一句交付，重开相同 | 5 | 11.643 | 43835 / 221 |
| [合成 Excel 原任务](../verification/kernel-architecture-consolidation/live-synthetic-excel.jsonl) | Resolver 两次重复填非逐字约束，执行前失败 | 2 | 6.801 | 13340 / 157 |
| [合成 Excel 加聊天短句对照](../verification/kernel-architecture-consolidation/live-synthetic-excel-short.jsonl) | 一次导出，聊天与文件完成。重开下载后核对工作表的 QH-617。模型说明偏长，当轮短句要求只要求说明交付内容 | 12 | 55.590 | 223028 / 966 |

输入、输出 Token 和时间均为单次观测，不能换算为有因果依据的缓存收益或性能改进。短句试验变更了合成测试措辞，不能当作原失败已修复。

## 直接结论

已收口的范围是 Step 提交的 Plan 版本、Round 与 Run 正式发布关联的评估、应用声明的文件集合从执行回执到登记和候选的继承。格式、校验、权限、版本变化与外部业务验收仍独立处理。

尚未清理或证实的范围包括 Resolver 约束表达和纠正、不同 Plan 修订入口的事务组织、跨入口无进展预算、停止事件投影及各阶段上下文重复的实际用量。更广的确认项还有 data-agent 迁移、受影响旧版在途 Run、真实模型 Recovery、原 Report 私有样本和生产。覆盖表表示已沿实际入口核对的范围，没有证明所有内核实现已归一。

[候选源码核对](../verification/kernel-architecture-consolidation/candidate-source.json) 对比内核、默认决策模块、Local、Desktop、Multi 和 Report 范围内 583 个源码及声明文件，零差异。[文件组定向回归](../verification/kernel-architecture-consolidation/file-set-targeted.log) 三项均通过，其中包括全量测试后补的真实执行器回归。该指纹不含测试文件。重复生成共享完全相同主件字节、附件不同的两组候选，仍需专门验证集合之间的消歧。


## 后续四项收口

本节更新上表中 Resolver、Plan、无进展和停止投影的结论。验收以当前候选为准，未检查或修改 data-agent。

| 生命周期 | 实际入口和正式拥有者 | 删除与统一 | 回归和剩余边界 |
| --- | --- | --- | --- |
| 任务理解与生效 | 默认 Resolver 的首次提交、普通对话及历史续接、已接受 HIL 的文字答案、运行中输入。Runtime 绑定后由 Canonical 保存正式原文、目标和约束 | 删除 Resolver 草案重报整份约束、在 requirements 重报约束和逐字子串校验。四类入口复用 `bindUserConstraints`，只提交增删和 Runtime 签发的句段 ID。插话删除可直接覆写的 `effectiveGoal`，有实际目标或范围变化才接受 `goalChange` 及对应原文句段。相同句段不能同时登记为目标变更和新增约束。默认 Resolver 版本升为 9。正式 Canonical 字段未变，历史记录继续可检查 | `kernel-consolidation-followup.test.ts` 检验历史选择、跨目标移除和 HIL。 `goal-driven-contract.test.ts` 模拟模型重复声明，证明只改表达时原 Step、方法和 Result 保留，修订只写一次 Canonical，重开仍可读。 `run-input.test.ts` 验证实际目标变化走重新准入、单目标变更保留其他 Step、方法变更后只执行新源。规则使用模型选择原文句段，仍不能自动判定任意自然语言的所有语义冲突 |
| 规划与准入 | 插话、工作变更、Recovery。PlanRepository 持有图与版本，Runtime 检查当前 Canonical 和版本，Result 仓库独立核验读取授权 | 三入口共用 `commitPlanRevision`。删除分散组织的 Plan 修订、Result 授权核对与 Canonical 更新。插话有 Plan 时合并意图与 Plan 绑定到同一 Canonical 修订，不再先落一版意图供 Plan 回读。无 Plan 的输入只写意图。各入口继续负责独立的触发条件、权限检查、输入决策、Action 和关联事件 | `work-transition.test.ts` 检验提交故障回滚、陈旧版本、撤权和跨 Step Result。插话 Admission 失败保持原图。 `recovery-result-handoff.test.ts` 和 `recovery-replan-paradigm.test.ts` 覆盖恢复读取和替换叶。未逐一注入每个数据库写入点的故障 |
| 执行与结果 | RunService 以当前授权、正式工具回执、输入及版本核验候选。AgentLoop 消费候选并维护当前决策修复的预算 | 删除 RunService 的瞬态 `rejectedGaps`。Runtime 输出当前补齐条件的身份，由 AgentLoop 统一记忆。普通答复、显式候选及从持久事件重建时读取同一拒绝依据。历史成功、工具存在和失败回执仍不能证明本次完成 | `kernel-consolidation-followup.test.ts` 用相同缺口先提交普通答复，再加载已记录拒绝并从显式候选入口提交。相同缺口不能重获首轮机会，改变来源版本可以重试。应用或 Skill 声明的评估和工具执行故障守卫继续独立，范围见下文 |
| 失败与续接 | 工作变更、Recovery、HIL、取消、异常停止、宿主重开。Outcome 与 Canonical 保存终态，Run 事件是显示和通知的投影 | 工作变更和 Recovery 共用 `requireNewRevisionBasis`。检查已提交图、实际绑定和相关进展，改 Step ID、改措辞、重复失败或增加无关观察不能增加预算。 `TerminalCommitter.commitStopped` 统一提交输入处置、终态、Round 和恢复状态。RunService 删除各调用点分别拼装和发出 `run.failed`、`run.cancelled`，同事务保存投影，事务提交后通知本地监听者 | `work-transition.test.ts` 覆盖真实工作变更入口拒绝重复图。 `kernel-consolidation-followup.test.ts` 对两种已应用事件验证同一依据。尚未在一个实际 Run 中先后经双入口提交同一图。 `run-cancel.test.ts` 对按钮、插话及 SQLite 停止事件写入失败验回滚。 `human-loop.test.ts` 以宿主空闲边界等候文件交付后再核对正式终态，移除该例的固定毫秒轮询 |
| 定稿和发布 | Execution 产生候选，Runtime 结合声明条件、真实回执、产物版本、登记与正式发布核验。用户显式外部验收继续需要独立证据 | 本轮未新增定稿、QA 或发布分支。沿用前节的正式文件组和发布契约。 `auto_approve` 继续不发起内部审阅，`advisory` 继续有限建议 | 内核与候选 Report 样本覆盖登记、验收、正式发布、结果与失败保留。原私有 Report Run 与旧版在途数据未重放 |
| 上下文与工具协议 | 默认 Resolver、Planner、Local、Desktop、Multi，及 Chat 和 Responses 的供应商请求编码 | 运行中输入 schema 直接迁移。已接受用户原文由同一编号列表绑定，删除旧插话目标入口。Canon 对外字段与终态事件码保留。各阶段仍分别负责选证，不修改缓存默认值 | `run-input.test.ts` 检查 Chat 和 Responses 的实际请求、撤销输入候选及末尾 system/developer 权威。实模仅覆盖 Chat。未完成各阶段重复内容的全量用量核算 |

### 仍独立的路径和未证明的重复

- Resolver 的首次目标理解与运行中目标变更有不同权限来源和前提。首次有效目标仍可能包含与正式约束相同的措辞。后续执行以当前正式约束为准，本轮没有重写首次目标、目标原文和阶段视图的整体结构。
- 固定应用工作流、按需方法选择、工作变更与 Recovery 的触发、提案内容和授予权限各有独立职责。Plan 版本提交统一后，提案诊断、重试计数和事件仍各自存在。尚未证明不同入口对相同 Admission 拒绝或错误分类全量等价。
- 候选缺口、同一操作失败的执行守卫、应用显式检查、阶段协议修正和 Recovery 提案计数的触发前提不同。已删除两层对同一 Runtime 候选缺口计数。尚未把不同错误类型的重复提交全量枚举，也未证明每一种改图、撤权和重开组合。
- 停止投影已经归并，按钮的 `CANCELLED`、正式原因 `user_cancelled` 和途中的取消请求事件保留各自含义。正式完成事件保留其已有事务。本轮未做生产并发或宿主服务重启的验证。

### 最终候选与消费验证

| 层次 | 结果 | 证据 |
| --- | --- | --- |
| 源码 | 生产源码类型检查通过。内核全量 3012 通过、0 失败、8 跳过，定向 74 通过 | [全量日志](../verification/kernel-consolidation-followup/kernel-full-final.log) · [定向日志](../verification/kernel-consolidation-followup/targeted-final.log) |
| 候选构建 | 13 个包在隔离目录构建通过 | [构建记录](../verification/kernel-consolidation-followup/build-results.json) |
| 宿主与应用消费 | 默认 Resolver 3、Planner 2、Plan Template 15、Memory 244、Local 137、Desktop 254、Multi/Report 50 通过另 1 跳过、Multi 标准契约 50。Desktop 和 Multi 类型检查通过。未安装候选桌面应用或重启服务 | [消费记录](../verification/kernel-consolidation-followup/consumer-results.json) |
| 生产 | 未部署、未重启。未使用原 Report 私有资料。data-agent 本轮排除 | 本节范围约定 |


### 最终候选实模

使用已批准的 `https://aigw.baocloud.cn/v1/chat/completions` 和 `DeepSeek-V4-flash-GC`。只发送合成任务、模拟查询记录与公开地名。实模请求没有接入真实账套、真实地图连接器或原 Report 数据。

| 样本 | 正确性与真实动作 | 请求 | 秒 | 输入 / 输出 Token |
| --- | --- | ---: | ---: | ---: |
| 普通计算 | 703，正式发布一次，重开一致 | 2 | 9.230 | 20676 / 47 |
| 合成账套查询 | 一次查询，答复 QH-617，正式发布一次，重开一致 | 4 | 7.004 | 36922 / 111 |
| 公开地名路线 | 一次模拟地图查询，152 公里、108 分钟，正式发布一次，重开一致 | 4 | 7.760 | 37494 / 169 |
| 路线原长句插话 | 插话 applied。模拟地图只查一次，一句话承接原 Result，正式发布一次，重开一致 | 5 | 11.452 | 44106 / 170 |
| Excel 原长句与聊天说明 | 导出一次并提交工具 Result，随后缺正式文件版本和登记。Run 失败，无发布，未通过重开下载验收 | 10 | 37.141 | 157959 / 756 |
| 合成主源真实执行失败 | 主源调用失败后改用备用源，备用源有正式成功 Result，答案 631 CNY，正式发布一次，重开一致 | 5 | 11.156 | 50685 / 223 |

[实模请求与结果](../verification/kernel-consolidation-followup/live-final.jsonl) · [备用源复验](../verification/kernel-consolidation-followup/live-failure-recovery.jsonl)。首轮备用源样本的业务执行已成功，脚本曾误以为执行失败会出现在 `tool.completed`，导致误记未通过。复验以 `tool.failed` 核验主源，以 `tool.result_committed` 核验备用源。此例走当前 Step 的局部修正，没有触发 Recovery 重新规划。表中请求时延和 Token 是单次观测，不能由此推断性能收益。

**Excel 剩余问题。** Run `4212ec0d-41f8-4dd4-b301-8063d0700ced` 的事件 56 提交导出 Result，回执仅含路径、行数和 synthetic 标志。事件 73 因没有已观察的文件身份拒绝验收。事件 97 的目录列表能确认存在文件名，不能绑定当前文件字节版本。事件 114 和 155 重复拒绝验收，事件 200 按无进展停止。没有候选被正式发布。这个路径与 Report 已声明产物槽和真实工作区变更的回执不同。路径引用与物理版本如何经现有受控观察、登记入口汇合，仍须清理和复验。本轮保留版本及正式发布检查。

### 当前结论

已收口的范围包括 Resolver 约束增删及原文绑定、运行中目标变更与约束的边界、三种 Plan 修订入口的共同提交、Runtime 候选缺口的跨候选入口记忆、工作变更和 Recovery 的共同重复图判据，以及停止事件的正式投影。前节的 Step 发布版本、Round 与 Run 评估继承及文件组正式成员仍沿用统一契约。

尚未清理或证明的范围包括 Excel 路径回执到物理版本及正式交付的承接、首次有效目标与约束文本的全面去重、所有阶段修正预算的语义等价性、同一实际 Run 的工作变更与 Recovery 图交替反例、实模 Recovery 重新规划、旧版在途 Report、正式宿主重启和生产。data-agent 依当前范围排除。
