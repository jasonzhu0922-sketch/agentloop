# AgentLoop 执行自主恢复实施指令

**状态**　W0–W6 本地实施和验证见 [验证记录](verification/execution-owned-recovery/20261231/README.md)；W7 付费实模、安装部署与生产迁移未获本轮授权、未执行。依据 [执行与自主恢复方案](execution-owned-recovery-design.md)。以下保留实施指令与验收门槛。每个工作包都要留可复核证据，前一包通过后直接推进下一包。本文件保留工作包与验收门槛，实际完成状态以验证记录为准。

## 1. 可直接复制给 Codex 的总指令

> 阅读 AgentLoop 和 data-agent 各自的 AGENTS.md、docs/execution-owned-recovery-design.md 和本文件。按 W0 至 W7 实施。让当前 Execution 根据正式结果自主修正局部方法，保持同一用户目标、有效输入和授权。撤销独立 Recovery Planner 对业务决策的接管，工作结构变化统一走 request_work_transition 和现有 Planner，保留技术中断续跑。
>
> 先检查工作树与真实消费路径，记录可复现基线。先写会失败的行为测试，再改生产者和消费者。保留其他未提交改动。不要引入题目特例、第二本账、每轮反思模型、额外强制自检字段、双轨配置或靠放宽预算与验收实现通过。不要在通用内核选择业务键或推测 SQL 语义。优先删除重复决策和冗余载体。
>
> 完成内核、公共 API 与应用所需的同步迁移，在隔离副本验证候选包。每包记录变更、实际执行的测试、反例、剩余风险。未获授权不得使用外部付费模型、私有业务数据进行实模对照、修改运行中服务或发布生产。缺少某项验证条件时继续完成独立工作，并明确未验证边界。最终输出影响清单、验证记录、完整 Run 对照、失败样本、升级与回退方案。

## 2. 按依赖顺序执行

路径默认相对 AgentLoop 根目录。`runtime/`、`planning/` 分别指 `packages/agentloop/src/runtime/` 与 `packages/agentloop/src/planning/`。行号会变化，按符号定位。测试名若以“新增”标注，实施时创建并登记到实际运行的套件。

### W0　冻结对照与影响面

1. 记录两个仓库的 HEAD、分支、未提交差异、Node 版本、锁文件摘要、data-agent 实际安装包及候选包 SHA。基线包括当前必要的未提交改动，不能把旧 HEAD 当作已安装包。
2. 用以下检索起步。沿调用链写出“入口 → 决定者 → 提交位置 → 重开读取 → 用户可见状态”。单独列出自动业务失败、首次规划中断、执行中断、候选修正、HIL、手动继续和服务重开。
3. 清点 `packages/agentloop/src/index.ts` 的公开导出、RunService 选项、模型控制工具、事件、存储表和 SDK 消费。对每项标记保留、迁移或退役，给出调用方及替代路径。检查当前工作树与下述脚本是否仍一致。

~~~sh
git status --short --branch
git -C ../data-agent status --short --branch
rg -n 'ModelRecoveryPlanner|recoveryPlannerFactory|coordinateRecoveryDecision|applyAssessmentRepair|canResumeWork|reviewStalledWork|repairExhausted' packages/agentloop/src
rg -n 'advanceRecovery|resumeRecovery|recoveryForRun|waiting_recovery|ready_to_resume|recovery_planning' packages apps ../data-agent/src ../data-agent/tests -g '*.ts' -g '!**/dist/**'
rg -n 'request_work_transition|applyWorkTransition|repeated_observation|observation_synthesis_requested' packages/agentloop/src
~~~

**退出条件**　形成基线和调用链清单，确认每个旧入口的职责去向。现有测试失败单列，不得覆盖旧证据。后续验证写入新的 `docs/verification/execution-owned-recovery/<批次>/`，不落凭据、业务正文、模型私有推理或完整供应商请求。

### W1　先让旧实现暴露问题

- 新增 `packages/agentloop/tests/execution-owned-recovery.test.ts`。用脚本模型、受控工具和真实 RunService 构造合成案例。首查返回业务引用 R、独立键 K。以 R 当内部 ID 进行的两次不同来源匹配均为空，按 K 核实得到内部 ID I，且 I 与 R 不同。另设同一主体下第二个分支，其更早日期才是正确答案。
- 分开构造三种路径。第一种直接空查后纠正，第二种先触发真实拒绝与操作隔离再沿 K 探索，第三种模型持续重复直到有界停止。脚本模型依据实际收到的工具、字段、输入和回执响应，缺少关键事实必须失败。禁止返回预制最终答案后只断言文本命中。
- 记录旧实现何时离开当前 Step，何时有独立规划请求，以及输入窗口是否覆盖 K。旧实现已经通过的正例保留。至少一个反例应准确暴露“操作停滞升级为工作失败或独立接管”，另一个覆盖“无进展仍能无限改名重试”的防护要求。
- 把新文件登记进 `packages/agentloop/scripts/run-test-suite.mjs`，确认完整套件确实运行，保留红测输出。测试不得要求新旧两条业务路径长期共存。

**退出条件**　能分别证明“输入缺失”“有输入但走错方法”“方法失败后错误升级”。脚本模型只证明路径可用，不证明模型自主选择能力。

### W2　把范围内修正留在执行循环

1. 在 `runtime/agent-loop.ts` 逐项审查 `guardReview`、`reviewStalledWork`、`observationSynthesisBasis`、候选拒绝、产物修正、准备拒绝、未读输入、对话收敛和硬预算出口。对每个出口写明受影响的是操作、方法、工作还是 Run。
2. 调整 `runtime/execution-failure-guard.ts`、`runtime/step-lifecycle.ts` 及调用方。隔离具体失败操作后，把拒绝和仍可用的输入交回同一 Execution。避免已有半开试探机会在调度前被截断。无关成功不解除原隔离，混合批次先分别提交。
3. 成功零行沿成功观察链提交。经验证的重复观察沿现有综合处理机会反馈。取消“重复 → 一律 fail”的推导，替换为方案第 5 节的有界分流。没有新证据时不能重开同一机会。无进展耗尽、明确不可行、授权中断、预算耗尽分别保留真实原因。
4. 在 `runtime/run-service.ts` 调整叶调度。当前范围可继续时不要先调用 `failStep`。停止当前项时保留独立叶，只调度依赖已满足的工作。所有目标结束前重新核对未满足义务，不能用其他叶成功掩盖阻塞。
5. 保留现有候选检查与有限审阅。不因模型建议重启修正，不把工具成功直接提升为答案满足。不改变 `auto_approve` 与 `advisory` 的调用限制。

**退出条件**　W1 的可恢复样本在原 Plan、原 Step 内完成，不创建额外业务恢复 Action。持续重复样本有界停止，执行器调用次数、重复复用数和业务缺口都可核对。

### W3　让下一次决策看清有效事实

- 核对 `runtime/current-decision-view.ts`、`decision-working-set.ts`、`execution-context-policy.ts`、`context-assembler.ts`、`committed-decision-records.ts`、`execution-progress.ts`。按方案第 4 节列出当前发送项、来源、重复项和保留项，先检查真实发送边界，再调整投影。
- 让当前目标、未满足项、实际使用的输入、失败或空结果范围、独立线索和合法操作在当前决策中可用。精确值优先，受控窗口要说明覆盖。未经证实的输入映射不能写进 objective、正式约束、已采纳事实或长期记忆。
- 合并 `agent-loop.ts` 将恢复决定外置的职责说明与现有重复反馈，使用方案的执行指令。没有异常时不添加常驻诊断段，不要求模型输出内部判断过程。
- 核对真实 Chat Completions 和 Responses 经 SDK 编码后的请求，覆盖直接调用及代理、动态尾部权威、稳定前缀、工具原生配对、撤权、裁剪和压缩后再装配。请求可见、响应完成与正式提交分别记录。

**退出条件**　首个空结果后的实际请求能直接核对替代路径所需事实，或明确说明尚需读回。没有把历史携带和模型理解混为一谈。无新增强制模型轮次或平行状态。

### W4　合并业务改道，保留技术续跑

1. 局部操作由 Execution 直接决定。可选方法集合变化走 `select_methods`。依赖、并行分工、目标分配或输入交接变化走 `replan`。已支持的来源、范围或已采用时间解释争议使用 `report_semantic_conflict` 返回原 Resolver，不得把业务查空自动解释为用户意图冲突。
2. 复用 `planning/work-transition.ts`、`planning/plan-draft.ts` 与 RunService 的 `applyWorkTransition`。在原工作仍有效时检查动作基准、实时 grant、来源版本、已完成项和一项目标一个负责人。变化提交后旧提案失效。复用已校验交接机制，不把诊断引用转成执行许可。
3. 对照 W0 清单逐一替换 `applyAssessmentRepair`、`coordinateRecoveryDecision`、`applyPlanRevisionRecovery` 等调用点。当前工作恢复采用已有 checkpoint 与正式记录。需要规划时只保留一条常规 Planner v2 路径。程序不能唯一决定时交还原拥有者，不得用 Runtime 规则选择业务路线。
4. 拆开 `advanceRecoveryOnce` 中初始规划续接、已有计划续接和业务重规划。保留 `planningRecovery`、租约、fence、人工等待、恢复事务、历史 Result 与重建流程。对 `waiting_recovery`、`ready_to_resume`、`waiting_user`、已提交未续行、旧草案和未知效果分别做重开测试。处理并发点击、撤权、取消和跨进程争抢。重复继续不得重复执行动作。
5. 新路径不再需要独立模型后，同一交付内迁移 `RecoveryPlannerFactory`、`ModelRecoveryPlanner`、模型专用控制工具与测试替身。区分模型提案和仍服务于存储读取的类型。公共 API 删除须给出明确升级说明并同步下游，禁止空实现、静默回退或同一 Run 双写。历史事件按原身份可检查。

**退出条件**　新 Run 各类业务恢复中独立恢复模型调用数为 0。确需改图才调用 Planner。中断续跑不丢交付、Result、当前 HIL 或失败边界，故障注入下不重复产生外部效果。

### W5　接入 data-agent 与下游

- data-agent 在隔离副本接入同一候选包。核对 `src/mcp/semantic-retrieval/service.ts`、`receipts.ts`、`src/domain-context.ts` 及实际模型请求。当前部分 `scope_review` 仅在探查或未采用决策的分支出现。先验证 planned SQL 首次空查及复用分支是否已有足够事实，不能把“增加提示字段”当作完成。
- 优先继承已有 `domain_outcome`、`query_observation`、`result_scope`、原操作参数、字段说明、完整性和复用来源。缺什么补什么。将 `skills/data-analysis/SKILL.md` 关于成功零行的表述收敛为方案第 4 节的适用条件，详细反例仅在已有职责入口维护。不得写入采购特例、自动选键、自动扩大范围或解除非自动关联限制。不要重放已应用的采购语义迁移。
- 核对 data-agent `src/agent.ts` 的 `continueRecovery`、Local Runtime 的 `local-runtime-factory.ts` 与 `local-run-admission.ts`、Desktop 任务恢复和人工等待界面、Multi Runtime 的 `runtime-run-port.ts`、Runtime Host、Router 与调用端。操作按钮不能直接强制重放，状态投影必须对应当前正式记录。
- 失败说明若在装配或摘要阶段失败，用同一正式失败记录输出最小可核实说明。验证用户能看见已获得的进展与具体缺口。不借此重构整个压缩引擎或改变默认上下文策略。

**退出条件**　同一候选版本的应用真实消费链可用，包含问数、交接、发布、下载或文件交付、重开和权限变更。未能运行的宿主逐项标为未验证。

### W6　成对回归与命令

| 编号 | 正例 | 必须击穿的反例 | 核对边界 |
|---|---|---|---|
| T01 | 空查后用独立业务键核实归属 | 仅换表沿用同一未证实前提 | 实际下一动作、参数来源、最终范围 |
| T02 | 受限总体确实为空，直接收口 | 未启动、截断、NULL、数值零、遗漏范围误报为空 | 结果状态、用户结论、额外采集数 |
| T03 | 同码跨账簿或多版本，保留歧义 | 自动拼 ID、取首条、放宽账簿 | 授权、键、版本、行归属 |
| T04 | 一合同多订单，更早日期在另一单 | 原行日期碰巧正确但证据不全 | 所有相关订单行及日期覆盖 |
| T05 | 隔离失败操作后替代操作成功 | 失败拖垮无关操作，或换别名重开预算 | Guard、批次提交、总预算 |
| T06 | 新版本、有效刷新、下一窗口允许继续 | 重复旧观察、替换叶或压缩后额度复活 | 观察来源、范围、持久化消耗 |
| T07 | 能力变化只重准入，结构变化才改图 | 局部换参触发重规划、旧成功被重做 | Plan 版本、模型用途、目标分配 |
| T08 | 必须问用户时等待并从原工作续跑 | 有现成证据仍问用户、答复重复生效 | 请求快照、正式等待、重开 |
| T09 | 崩溃后从正式提交继续 | 响应未提交伪作成功、未知效果盲重放 | Action、Result、fence、租约 |
| T10 | 授权有效时跨叶交接精确值 | 诊断引用读回、撤权后继续、摘要冒充精确值 | 入参版本与实际供应商请求 |
| T11 | 文件生成后只修登记或发布缺口 | 同名旧文件、评审分歧触发业务接管 | 当前产物版本和用户交付 |
| T12 | 非问数任务沿另一已授权来源补证 | 核心代码依赖 SQL 关键词才能改道 | 通用性、首次有效行动 |
| T13 | 报告模型不可用仍说明已核实进展 | 失败原因被摘要错误覆盖，部分交付标成功 | 终态、用户正文、审计 |
| T14 | 旧终态可读、可迁移等待态安全续接 | 旧提案直接执行、旧服务接管新状态 | 升级与回退演练 |

先做增量检查。以下为实施阶段命令，使用仓库支持的 Node 与锁定依赖，从 AgentLoop 根目录执行。首条命令包含 W1 要新增的测试。

~~~sh
node --test --test-isolation=process packages/agentloop/tests/execution-owned-recovery.test.ts packages/agentloop/tests/execution-failure-guard.test.ts packages/agentloop/tests/context-observation-identity.test.ts packages/agentloop/tests/work-transition.test.ts packages/agentloop/tests/work-transition-wire.test.ts
node --test --test-isolation=process packages/agentloop/tests/recovery-result-handoff.test.ts packages/agentloop/tests/recovery-transcript.test.ts packages/agentloop/tests/human-loop.test.ts packages/agentloop/tests/failure-report.test.ts packages/agentloop/tests/runtime-result-contract.test.ts packages/agentloop/tests/prefix-cache-contract.test.ts
~~~

被迁移的旧模型测试应改为验证原不变量和新入口，保持场景覆盖。登记新增用例后执行全量及下游检查。

~~~sh
npm run build
npm run typecheck
npm run test:unit
npm run test:kernel
npm run test:resolver
npm run test:planner
npm run test:local-runtime
npm run test:multi-runtime:contracts
npm run test:desktop
~~~

在已经验证候选包 SHA 的 data-agent 隔离副本执行。业务回归另从应用入口发起，不能仅调用 Python 网关。

~~~sh
npm run typecheck
npm test
~~~

至少核对 `domain-context.test.ts`、`planning-recovery-adaptation.test.ts`、`query-observation-integration.test.ts`、`semantic-retrieval-mcp.test.ts`、`work-transition-planner.test.ts` 和 `result-reuse.test.ts` 实际执行。统计通过、失败、跳过及原因。按涉及范围补跑持久化后端、浏览器、代理与发布链路，不能将跳过计为通过。

### W7　实模对照、发布门槛和交付记录

**分离变量。** 优先使用固定合成数据、同一模型和推理配置、相同工具授权、内核预算、场景目录、上下文策略、缓存条件与数据时点。各组新建 Run，不共享上轮结果。每组重复次数在运行前确定，建议每题每组至少 3 次并逐次列出，少量样本不外推总体收益。真实业务复测需有适用授权。

| 组别 | 内核 | data-agent 宿主与 Skill | 语义目录 | 要回答的问题 |
|---|---|---|---|---|
| A | 基线 | 基线 | 固定当前版 | 当前表现如何 |
| B | 候选 | 基线，只有必需的接口迁移 | 同 A | Execution 自主修正单独改善了什么 |
| C | 候选 | 候选 | 同 A | 应用结果呈现和问数指令带来什么变化 |
| D | 基线 | 基线 | 隔离的旧快照 | 与 A 对照语义变更收益，不能回退生效库 |

若 B 需要功能性宿主改动，列出混杂因素，不能归为纯内核收益。旧快照只读且须能在授权隔离场景运行，否则 D 标未验证。历史 Run 不当作同条件基线。每组包含可恢复错误、正确空集、不可恢复限制、正常简单任务和至少一项非问数任务。

**每个 Run 记录**　版本摘要、目标、状态、实际交付、覆盖缺口、首次空查后的动作类别及其证据、同前提重复数、实际远端执行数和复用数、模型用途和轮次、输入输出及缓存 Token、墙钟耗时、停止原因、授权或回执异常。只保存有界摘要与合法审计引用。统计完整 Run 正确率、首次改道有效率、无效重复率和费用，分母与失败样本一并公布。按新证据判定改道，不以 SQL 文本变化或自报策略变化计分。

**阻断交付或发布的情形**

- 正式必测场景缺失、授权或版本校验弱化、未知效果被重放、已完成工作丢失、空结论扩大、覆盖不足却宣布成功、无界重试，任一项都必须修正。
- 新业务路径仍独立调用恢复模型、普通查询新增必经反思轮、范围内修正重建工作图，均不满足架构目标。
- 合成回归必须全部通过。实模对照要求受阻样本出现可复核的有效改道和完整交付，正常与真实空集样本保持正确。存在重复停滞、正确率下降或显著开销上升时逐例分析并复验。未获实模或宿主证据不能宣称全面验收。
- 不以更少 Token 抵消错误交付。不要用本任务中的预期 SQL 或日期作为模型提示、运行分支或唯一判分标准。

**交付内容**　列出已删除的重复决策、保留的技术恢复能力、真实调用链、公共 API 和迁移清单、测试及实模结果、未验证边界、回退演练与遗留问题。更新仓库规范、README 和相应设计实施记录，明确哪些旧约定已退役。安装、重启、部署和历史数据迁移分别报告。未实际执行者不得标为完成。
