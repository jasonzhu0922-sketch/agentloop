# AgentLoop 内核决定归属与复验记录

2026-12-22，基于当前工作树。参见[模块调用图](agentloop-module-diagram.md)和[验证目录](../verification/single-owner-followup-20261222/)。本次保留同期修改，复用已有 CanonicalRunState、Action、Result、进展判据、模型适配器和提交事务。隔离候选没有替换宿主安装包。

## 五阶段发送清单

按生产者组装的字段和 SDK 最终 HTTP 请求区分事实、派生视图和实际选择。首次决定可以由同一请求完成解析及方法选择，不能按事件里的 planning 字样推断多调用了一次 Planner。

| 阶段及生产者 | 正式来源和必须保留的内容 | 派生视图、重复项及处理 | 消费理由与工具边界 |
|---|---|---|---|
| Resolver，first-decision、resolver-control、run-input-control | 原生 user 原话、当前提交、已确认选择、相关旧目标、HIL、可见来源 | Runtime 给出子句和候选 ID、能力短目录。已有选择默认继承。输入修订只传变化字段 | 判断关系、目标变化、输入与明确要求。普通合并入口只见 submit_first_decision，插话用 submit_run_input_decision，无业务调用 schema |
| Planner，planning/decision-view | 绑定后的 intent、约束、目标实例、输入范围、可用方法与已有进展 | 当前 targets、steps、gaps 和能力摘要来自正式状态。去掉与原生 user 完全相同的权威文本及已发出的固定规则 | 仅选未决方法或 v2 工作图。控制契约随阶段选择，不重填既有目标和授权 |
| Execution，execution-context-policy、current-decision-view、agent-loop | 当前 Step、实时 grant、选定输入、精确 Result、Skill、操作和登记回执 | Runtime 派生剩余工作、文件版本、未登记成员和可调用工具。移除绑定工具及重报已选文件的指引。保留执行侧用户权威，历史裁剪时不能证明原生文本总在场 | 决定操作、参数、歧义文件选择与定稿。按准入和实时权限提供 schema，原生工具调用和结果成对保留 |
| 审阅，planning/assessor | 目标、验收条件、候选、精确证据、失败、已确认回答和当前目标预算 | 原生 user 承载相同原文，动态块保留修订、有效约束、HIL 及本次可审目标。无生产 Skill 正文 | 只通过 submit_review 提建议。没有执行和读回权限，证据不全时不能由审阅代取 |
| Recovery，recovery-planning | 正式进展、失败边界、未决效果、开放 Gap、预算、可重新授权的能力和 Result | 原生 user 已发送的原文不在动态块再发。诊断引用与新 Step 的消费输入分别表达 | 决定局部继续、必要的重建、停止或用户决定。只给当前可用恢复控制，选择 Result 后再核验和准备 |

删除条件在 [user-authority.ts](../packages/agentloop/src/runtime/user-authority.ts) 由组装方提供原生文本，按值核对。保留无法从原生内容唯一还原的原始输入、修订和决定。尚未证明可删的有效目标、约束、结构化绑定和工具边界继续保留。没有新增正文释放、缓存保留授权或按提示词反推来源的逻辑。

首次动作按工具实参和真实回执检查。账套只查合成目录，路线只用模拟地图，插话后沿用已有里程，余额先主后备，工作簿仅导出指定文件。实际 SDK 的 Chat Completions 和 Responses 都在本地 HTTP 出口截取请求。stable-prefix-v1 先发固定规则与精确 Skill，再发动态状态和历史。history-prefix-v1 保留历史顺序，末尾使用 system 或 developer，Responses 将首个固定系统块置于 instructions。核对工具范围、原生配对、动态 HIL、当前权限、精确 Result 和类型化来源。见 [phase-input-budget](../packages/agentloop/tests/phase-input-budget.test.ts)、[候选修正](../packages/agentloop/tests/candidate-deliveries.test.ts)、[注册请求](../packages/agentloop/tests/artifact-registration.test.ts)和[内核日志](../verification/single-owner-followup-20261222/kernel-gap-final.log)。

## 文件归属与正式发布

旧路径在生产时给出目标，后续还可以调用 bind_delivery_target，登记后候选又能重选。三个同格式目标先选两个、再只补第三个时，先前选择丢失。[两个失败样本](../verification/single-owner-followup-20261222/selection-inheritance-before.log)覆盖普通工作和固定计划。

1. [deriveReceiptSelections](../packages/agentloop/src/runtime/work-product-semantics.ts) 从成功生产回执和实际观察中还原目标、成员、版本。命名动作的输出集合按完整成员处理。新叶生产与承接观察分开。登记只给同版本补凭据。仅返回路径时，先由执行选择文件登记，唯一可匹配的登记集合由 Runtime 归属。
2. 多个合法候选由 Execution 在 submit_step_candidate.deliveries 选择登记句柄。[resolveCandidateDeliveries](../packages/agentloop/src/runtime/candidate-deliveries.ts) 核验范围、格式、冲突与成员，拒绝覆盖已有选择。assistant.committed 保存解析后的 candidateDeliveryBindings，局部修正、观察和恢复沿用有效部分。历史句柄和旧绑定回执可读。生产目录、工具注入和包导出中的旧绑定入口已移除，旧工具只用于历史测试夹具。
3. [自动登记](../packages/agentloop/src/runtime/automatic-registration.ts) 只登记具备完整生产依据、版本有效且尚无登记的成员。普通交付依赖生产、登记和基础文件事实。用户、应用或 Skill 声明的专门验收仍需实际检查。候选缺口进入应用检查和修正流程，不能通过内部建议绕过。
4. Step 评估、StepResultCommitter、TerminalCommitter 和授权下载分别核验选择、当前资格、Plan 版本、已接受目标和登记快照。工作区同路径后续变化不改变已经发布的版本。

下表按单个 Run 计数，一次批量操作可含多个文件。登记列为成功批次，发布列为 terminal.delivery_committed 次数。

| 合成反例 | 生成 | 登记 | 发布 | 实际结果 |
|---|---:|---:|---:|---|
| 普通 TXT 自动登记 | 1 | 1 | 1 | 删除现场文件后仍读到 Organization A: 35 employees |
| 同路径 TXT 草稿再覆盖 | 2 | 1 | 1 | 只登记新版，下载为 35 employees |
| 三个同格式独立目标 | 1 | 1 | 1 | 登记顺序颠倒也按选择交付。审阅不可用分支重开后逐个核对 red、green、blue 的 Content 加文件名 |
| 命名动作正文和附录 | 1 | 1 | 1 | 候选只交 output。重开下载 main.txt 和 appendix.txt，分别为 Synthetic report、Synthetic appendix |
| 三成员缺一个 | 2 | 1 | 1 | 首次写 one、two，只补 three。重开逐个核对 Part 加文件名。缺物理回执时不能以部分成员通过 |
| 仅返回路径的 CSV 与聊天计数 | 1 | 1 | 1 | 重开后为原版一条记录，SHA-256 为 769d0a0875817ca1e829fbed1b06b72d4b59a8cbcf1832fb90e8c7af5255ec73 |
| 同路径两次 CSV 导出 | 2 | 2 | 1 | 重开后为新版两条记录，SHA-256 为 a50f28d0c02f93a42383aa7bc955ae129a65fe3780e485c3d68485f5868c3543 |
| 登记时撤权或同长度替换 | 1 | 0 | 0 | 一次失败回执，无成功登记。另测重开后非所有者读 CSV 被拒 |

旧 TXT 测试在同一轮发出两次同路径写入，第二次被执行器拒绝，原断言只证明有文件。新增次数与字节断言先[复现](../verification/single-owner-followup-20261222/versions-before.log)，再分两轮等待真实写回执。未放宽执行器限制。详见[定向回归](../verification/single-owner-followup-20261222/focused-final.log)。

## 审阅预算

原 reviewGoal 以最近一次应用的消息为界，单改方法也能重新获得首审。现在 [CanonicalRunState](../packages/agentloop/src/runtime/canonical-run-state.ts) 按正式目标库存差分记录 goalAmendments。目的、数量、操作、种类、强制格式或载体变化只影响对应目标。推荐格式不计入。没有局部目标差分时，正式整体结果变化作用于整体目标。Step 名称、方法和单纯 revision 递增不产生新预算。

[RuntimeActionRepository.reviewBudget](../packages/agentloop/src/runtime/runtime-action-repository.ts) 按 Run 内正式目标及其变化读取已派发审阅 Action，派发事务再次检查。execution-led-v1 由 Execution 定稿。auto_approve 零内部审阅。advisory 首次有意见、Execution 主动申请且候选和核实依据均改变才允许第二次。重开、替换 Step 后保留首次意见的依据。无意见、不可用、未采纳或耗尽都不能独立拒绝交付。应用显式评估与 Runtime 硬检查独立。

[预算回归](../packages/agentloop/tests/completion-assessment-mode.test.ts) 覆盖 SQLite 重开、换方法、替换叶、缺少复核前提、上限及两目标仅 a 改格式。旧记录缺失细粒度信息时无法还原精确的历史分摊，未验证所有在途旧 Run 的升级。

## 同一缺口跨入口

[真实 RunService 对照](../packages/agentloop/tests/work-transition.test.ts) 使用确定性模型和合成工具。应用拒绝候选后，工作变更提交图 B，再提交 B 被拒。Recovery 仅改措辞和 Step ID 也被拒。只产生一个已提交修正，Plan v2，原查询一次，42 的 Result 可读，保持失败，零 HIL、零发布。

正对照在重复变更被拒后取得一条新的范围明细。最初 Recovery 已通过新输入准入，但旧 Gap 仍属于退役 Step，最后错误触发空目标下一轮。现在 commitPlanRevision 在同一事务转移开放缺口，复用 recoveryContinuationStepIds 与已准入的恢复范围。两次实际提交沿用同一 Gap，拒绝不计数。Recovery 显式选择两个 Result，替换叶收到精确明细，Plan v3、原查询与明细各一次，Gap 已解决，发布一次，无额外轮次。

[requireNewRevisionBasis](../packages/agentloop/src/runtime/plan-revision-progress.ts) 对工作变更及 Recovery 复用图、关联成功观察、目标版本及相关 HIL。改措辞、重复失败、无关观察、无关回答和仅调整方法的消息不能刷新同一图。拒绝依据从既有事件恢复。候选、工具、准入与恢复各保留原诊断，未知效果不因换入口得到重放许可。[对照测试](../packages/agentloop/tests/kernel-consolidation-followup.test.ts)另测目标变化与 v2 观察。同值同范围仅换 Result ID 仍拒绝。可信观察增加版本化依赖或改变所授权的来源范围时，进展依据变化。单靠重新授权或版本更新能否在同一完整失败链恢复仍待验证。

## 百炼 DeepSeek 与离线对照

仅用隔离的合成样本、模拟来源和真实本地工具，默认 Resolver、Planner、SQLite、history-prefix-v1、auto_approve。百炼 deepseek-v4.1-flash 使用 HTTPS Chat Completions。模型请求记录仅保留有限指标及哈希，未向模型发送真实业务数据。每列为完成请求数、含重开的耗时毫秒、供应商输入及输出 Token。

| 任务 | 首轮 | 修正后完整复跑 | 复跑的动作和结果 |
|---|---|---|---|
| 37 × 19 | 1 · 1093 · 8597/46 | 3 · 4937 · 29693/267 | 703。首次无效澄清提案被拒一次，未进入用户等待 |
| 合成账套 | 4 · 3314 · 50425/217 | 3 · 2465 · 35047/160 | 查目录一次，QH-617 |
| 模拟路线 | 3 · 2424 · 34915/171 | 5 · 6852 · 64817/460 | 地图一次，read_result 一次，152 公里、108 分钟 |
| 路线中途改为一句话 | 2 · 2453 · 20989/116，另一次 HTTP 400 | 6 · 5759 · 51091/591 | 插话 applied，一次地图查询，同里程和驾驶时间 |
| XLSX 加聊天说明 | 5 · 6808 · 65955/464 | 4 · 3463 · 64263/314 | 导出、登记、发布各一次，专项检查零次，重开解压工作表含 QH-617 |
| 主源失败改备用 | 6 · 5369 · 68927/419 | 4 · 3474 · 48949/213 | 主源失败和备用成功各一次，631 CNY，注明实际来源 |

[首轮](../verification/single-owner-followup-20261222/bailian.jsonl)通过 5/6。插话请求的布尔属性 schema 被百炼拒绝，未应用也未发布。[修正](../packages/agentloop/src/runtime/run-input-control.ts)将非修订分支限定为仅含 kind 和 explanation 的闭合对象，保留 Runtime 校验。[插话单例](../verification/single-owner-followup-20261222/bailian-steer.jsonl)为 4 次、4548 ms、42327/273。[完整复跑](../verification/single-owner-followup-20261222/bailian-final.jsonl)通过 6/6，每例发布一次、重开状态和输出一致。普通计算出现额外修正，路线耗时增加。首轮账套和主备各有一次 read_result。读回不等于重放业务查询。单轮小样本无法推断稳定提速或缓存收益。

[Chat](../verification/single-owner-followup-20261222/chat.jsonl) 和 [Responses](../verification/single-owner-followup-20261222/responses.jsonl) 在 SDK 出口本地返回脚本化响应。XLSX、主备各 4 次请求，均发布并重开验证。Chat 分别用时 207、87 ms，估算输入 65811、51601 Token。Responses 为 487、229 ms，估算 65693、51539 Token。没有供应商 usage。实模矩阵在最后一处跨入口 Gap 转移修复前运行，主备样本是局部纠错，未走 Recovery 改图。

## 消费方和验证边界

- [内核全量](../verification/single-owner-followup-20261222/kernel-gap-final.log)限制测试并发为 4，3019 通过、0 失败、8 跳过，跳过项为另外的在线模型和沙箱网络样本。此前高并发出现计时失败。随后增强文件次数与逐字节断言，[九个定向文件](../verification/single-owner-followup-20261222/focused-final.log)共 185 通过。[发送体与进展补测](../verification/single-owner-followup-20261222/scope-wire-final.log) 27 通过，覆盖两协议和两种前缀布局下 Planner 原文单次出现、审阅和恢复的控制工具边界。定向结果与全量有重叠。
- [初始 13 包构建](../verification/single-owner-followup-20261222/build-results.json)通过。[最终隔离消费检查](../verification/single-owner-followup-20261222/consumer-results.json)重新构建内核、默认 Resolver、Planner 和 Local Runtime。默认模块 3、2，Plan Template 15，Memory 244，Local 137，Desktop 254，Multi/Report 50 通过另 1 跳过，Multi 标准契约 50 通过。Desktop 和 Multi 类型检查通过。跳过的旧账套 Skill 归档样本尚未迁成 MCP 回放。覆盖登记下载、模块装配、Report 规划和续作、工具授权与代理前缀等源码路径。
- [data-agent 隔离候选](../verification/single-owner-followup-20261222/data-agent-isolated.log)仍有 47 条类型诊断，其中生产代码 17 条，agent.ts 2、application-planner.ts 11、result-reuse.ts 4。涉及 plannerFactory、GoalExecutionPlanner、ModelPlanner、Planner、inputMode、targetResult 等旧契约。[已安装版本](../verification/single-owner-followup-20261222/data-agent-types-installed.log)有 51 条诊断，依赖组合不同，不能据差值判断回归。未迁移该宿主或验收其业务流程。
- 尚未实测百炼 Responses、跨 Step 的实模主动复核、实模 Recovery 重建图、真实私有样本、部署环境与全部旧在途 Run。未安装替换、重启或部署。
