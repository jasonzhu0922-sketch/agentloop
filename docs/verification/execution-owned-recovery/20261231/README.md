# 执行自主恢复改造验证记录

本批次基于两个仓库的当前未提交工作树，基线清单及差异分别保存在 `*-baseline.json` / `*-baseline.patch`。这些是本地开发证据，不代表已安装版本。未调用付费模型、未使用私有业务数据进行实模对照、未重放采购迁移、未重启服务或部署。

## W0：正式拥有者与入口

| 入口 | 当前决定者与提交 | 重开与用户状态 |
| --- | --- | --- |
| 参数拒绝、成功空集、操作隔离 | 原 Execution 读取正式 Action/Result，局部修正不改变 Step | 同 Step transcript、Guard 事件重建 |
| 候选缺口 | 当前候选反馈交回 Execution；Runtime 独立核验 | Canonical Gap、目标声明、版本及候选保存 |
| 能力集合变化 | request_work_transition/select_methods，Runtime 准入并提交 | Plan / Canonical 当前版本 |
| 分工/依赖/目标分配变化 | request_work_transition/replan，既有 Planner v2 | 原 Result 经受控交接，正式 Plan 版本生效 |
| 无初始 Plan 的中断 | planningRecovery 的初始规划事务 | 原 lease/fence 与规划预算；无虚构 Step |
| 模型流中断、已提交 Result 交接中断 | advanceRecovery 核验 checkpoint；resumeRecovery 续原 Execution | waiting_recovery → ready_to_resume → 原工作 |
| HIL | Execution 或原有初始规划入口提出正式请求 | waiting_user 快照、回答一次提交、原 Step 续跑 |
| 无进展、明确缺口、硬预算 | 停止当前工作，继续可调度独立叶，保留未满足义务 | 最终仍失败，不由其他叶成功覆盖 |

公开 `ModelRecoveryPlanner`、`RecoveryPlanner`、`RecoveryPlannerFactory` 和 RunService.recoveryPlannerFactory 已退役；JS 旧参数明确拒绝。`RecoveryDecisionKind`/Proposal/Repository 仅保留历史记录读取与技术 resume_step 提交。旧未提交业务提案不再执行；无法续接的工作明确报错。未修改历史终态或回放旧动作。

主要消费链：data-agent agent.continueRecovery；Local Runtime local-runtime-factory / local-run-admission；Desktop 通过 Local Runtime；Multi Runtime runtime-run-port / host/router 均继续调用原技术续跑 API，未发现生产调用方注入恢复模型工厂。已保存的 HIL 仍走其正式请求入口。

## W1–W4：改造与成对覆盖

- 红测 `w1-red.log`：已校准正式事实投影；直接纠正、正确空集通过，操作隔离后继续和重复停止触发旧业务接管失败。早期夹具错误未作为有效红测。
- Execution 处理操作级隔离反馈，保留不同操作的 bounded probe。重复隔离请求停止；第六次实际失败开放一次原有半开探测，第七次无进展失败停止。未增加阈值。
- 预检错误不再在两次后把整个 Step 交给恢复模型。失败族、操作隔离及原 Step/Run 硬预算仍限制改名参数重试。
- 独立恢复模型、专用 schema、模型恢复上下文和自动业务恢复 Action 入口已删除；工作变化复用现有 Planner。
- Canonical 已接受的未变更目标直接继承，修正另一目标不追加重复声明；真实绑定变化仍重新打开。最终正文按正式 publication 身份合并。
- 原始报告失败不覆盖执行失败；模型不可用时只显示正式成功/失败记录计数与原边界。
- `execution-owned-recovery.test.ts`：R 与 I 不同；K 独立核实；完整第二分支才给最早日期；正确空集无额外探查；隔离后纠正；重复和改名有界停止；Chat/Responses × stable/history 的 SDK 最终发送体保留 K/R 和动态尾部权威。
- `execution-checkpoint.test.ts`：SQLite 重开 waiting/ready、并发点击、撤权、取消、旧未提交提案、未知工具回执禁止盲重放；重复 resume 不重采集。
- 其他原回归迁移至同 Step 修正、工作变更及既有 Planner，保留文件、精确 Result、授权、HIL、失败说明和正式交付不变量。模型专属工具/上下文测试随协议退役，见 `retired-model-tests.json`；不将删除数计作通过数。

## W5：data-agent

当前 query_observation、domain_outcome、result_scope、原请求与完整性已沿计划 SQL 首次执行及复用分支保留；没有证据证明还需增加 scope_review 字段，未新增重复提示/影子状态。Skill 仅收敛通用空集解释；详细诊断进入现有 recovery-cases。字数见 `skill-size.json`。技术继续按钮只续 checkpoint；正在执行的边界不再显示可继续。

隔离位置 `/tmp/data-agent-execution-owned-recovery`，不含原 .env 或 .runtime；复制公开示例配置和回归材料，仅选取原 Python 路径。首次缺少依赖自带 dist、Python 路径及回归材料的失败保留；最终复验另保留未指定解释器的 44 项失败、只指定 DATA_AGENT_PYTHON 而测试直接 python3 仍走系统路径的 18 项失败，分别见 data-agent-tests-temporal-python-missing.log / data-agent-tests-temporal-python-path.log。最终同时指定 DATA_AGENT_PYTHON 和测试进程 PATH 为原应用已配置的 /Users/zhujun/.pyenv/versions/3.12.8/bin（未复制原 .env 或安装依赖），修复隔离环境后 617 项应用测试通过、类型检查通过。最终内核及默认 Resolver（模块版本 15）已重新构建/打包并替换隔离包复验；流续跑测试随生产接口迁移为 Execution HIL，最终 617/617 通过、类型检查通过。原迁移前挂起的测试日志保留，不计作通过。

## W6：证据与剩余门槛

冻结基线：单元 746/746；内核 1946 通过、2 Redis CLI 副本路径失败、2 跳过（旧基线）。最终结果（日志中的失败/跳过分开计数）：

|检查|结果|证据|
|---|---|---|
|全工作区 build / typecheck|通过|build-all-temporal.log、types-temporal-final.log；最后草稿继承和 provider schema 调整另经 build-kernel-temporal-final.log 和 79 项定向复验|
|内核单元|762 通过，0 失败|unit-temporal.log|
|内核契约|1968 通过，0 失败，2 跳过|kernel-temporal-final.log|
|时间冲突 / 工作变更 / 产物 / HIL 定向|79 通过（与默认套件重叠，不另加总）|temporal-conflict-contracts.log|
|checkpoint / HIL / kernel-drive 定向|46 通过|hil-waiting-final.log|
|默认 Resolver / Planner|4 / 2 通过|resolver-temporal.log、planner.log|
|Local Runtime|143 通过|local-runtime-temporal.log|
|Multi Runtime|73 通过，0 失败|multi-runtime-temporal.log（5 分组：10+5+2+47+9）|
|Desktop|262 通过、7 跳过|desktop-temporal.log|
|隔离 data-agent 类型|通过|data-agent-types-temporal.log|
|隔离 data-agent 全量|617 通过，0 失败，0 跳过|data-agent-tests-temporal.log|

内核跳过是配置 DNS/HTTPS 网络沙箱测试；Desktop 跳过是未设置 AGENT_BROWSER_TEST_CHROME 的真实浏览器/账户重连场景。没有现场浏览器、真实账户或生产后端验收。Redis CLI 基线副本路径问题在本次主树套件未复现，不能据此推断真实 Redis 服务的恢复验收。

同一合成模型的完整 Run 成对对照、逐轮视图字节、动作类别和失败分母见 [synthetic-run-comparison.md](synthetic-run-comparison.md) 与 JSON。模型视图为 UTF-8 序列化字节/字符，不是供应商 token。正常直接纠正和正确空集在基线已通过；隔离纠正由失败变为同 Step 完成，费用与真实模型选择能力未测。普通路径视图总量略有增加，不能宣称上下文或费用优化。主 Skill 1287→1342 字符，全部 Skill 文档 5345→5524；增长用于替换错误的无条件空集收口及在原诊断入口解释证据范围，没有新增必读文件或固定反思调用。

候选 [zhujun-agentloop-0.1.0.tgz](zhujun-agentloop-0.1.0.tgz) 的 SHA-256 为 `3da5cc938b91f40415d53ee19fc3a90ebb73182f4e927ac2cd99bffe17e86554`。默认 Resolver 候选亦在同目录，SHA 及来源清单见 candidate.json / candidate-source-manifest.json；最终应用已安装的只是 /tmp 隔离副本。原 data-agent vendor、package-lock、node_modules 的本次任务前状态未替换。

补充迁移：已采用时间解释的纠正使用现有 report_semantic_conflict 的 /temporalScope 选择器，回到原 Resolver（input_conflict）。Execution 不提交日期或版本；Resolver 只选择时间解释，Runtime 使用固定 Run 时钟生成边界，既有 Planner 仅重建实际受影响工作。沿用原 Resolver 尝试预算和冲突依据，同一保留决定不能因换叶反复重审。正确纠正、保留、伪造原文、过期 Canonical、取消、撤权、事务失败和身份字段伪造均有回归；另核对已接受目标只重开时间失效部分，历史 claims 和无关完成事实保留。旧范围草稿不自动进入新候选，真实 Result 仍保留来源及时间版本。Chat/Responses × stable/history 已在本地 mock fetch 的最终 SDK 请求体核对。旧 Recovery 提案协议继续明确拒绝，不保留双轨入口。

两个独立 RunService 宿主争抢同一 SQLite checkpoint 已测试（一次准入成功），未运行真实多机故障注入。最后时间纠正回归红测见 temporal-conflict-red.log；temporal-conflict-first.log 保留过期版本在 Planner 前拒绝而测试预期错误的记录，最终 79 项通过。最初 calendar-fact 夹具缺少标准的失败已修正，不作为产品回归证据。

## W7：实模与升级/回退边界

A/B/C/D 付费实模对照未运行，无本轮授权；原 aa7f1bbe 保持失败，不是同条件基线。合成 scripted model 证明路径与契约可用，不能证明真实模型自主选择或生产收益。未报告供应商 token、缓存命中或费用改善。

升级应整组构建内核、默认 Planner/Resolver、Local/云 Runtime 和应用。先清点活动 Run；技术等待态在副本核验，旧业务提案拒绝执行，保留可检查成果，不能转换者新建 Run。生产迁移、部署和回退演练仍需单独授权。回退前排空候选工作或隔离新写记录；不得让旧服务消费候选未识别状态，也不能通过恢复旧工厂重放动作。当前仅本地源码与隔离候选验证，未安装、重启或发布。
