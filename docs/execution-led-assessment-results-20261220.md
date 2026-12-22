# 执行定稿与有限审阅实施记录

2026-12-20 · 源码和隔离候选包已验证，未更新运行中的服务。

## 故障与处理

[原案例及复算](execution-led-assessment-design-20261220.md#2-真实案例与证据)中，Run `c3ffa5da` 已固定为 `auto_approve`。上传表格的 175 条记录已提取，旧代码用文本分块覆盖衡量这份表格回执，切换到模型验收。事件显示三次模型拒绝、一次重规划，最终规则通过后仍有错误均分。模式切换原因由回执与旧代码对照推断。原 Run 和上传文件保持原样。

本次将决定是否审阅、核对证据和发布拆开。按用户目标记录审阅次数。证据足够时允许执行保留结论，缺失强制材料时给出具体补救路径。

| 新 Run 设置 | 内部模型审阅 | 定稿与发布 |
| --- | --- | --- |
| `auto_approve` | 0 次，上传、历史引用和修复不会改变模式 | 执行提交，Runtime 核查 |
| `advisory`，默认 | 满足条件的最终候选通常 1 次，同一用户目标最多 2 次 | 执行可保留、补证或修改，沿相同路径核查 |

这里的次数只统计内部审阅。执行、解析、规划和用户明确要求的外部验证分别按其契约运行。普通中间叶、预算不足、没有可交给执行处理的候选，或使用显式应用校验器时跳过内置审阅。应用校验器在两个模式下均可执行。用户明确要求的外部批准仍需相应凭据。

## 决策与正式记录

- [RunService](../packages/agentloop/src/runtime/run-service.ts) 在候选满足现有校验后调度审阅。原有 `assessment` 阶段和 Action 用于调用记录，不能从阶段名称推断模型批准。新协议为 `execution-led-v1`。[模型审阅器](../packages/agentloop/src/planning/assessor.ts) 只接收 `submit_review`，返回定位、观察、依据、建议。旧模型投票及格式修复入口退役。显式 `assessorFactory` 不再获得模型适配器，不能用 `assessmentMethod=model` 发布。
- [执行循环](../packages/agentloop/src/runtime/agent-loop.ts) 将建议作为待核实信息交回 Execution。可调用 `keep_reviewed_candidate` 保留未变原稿，或提交修订。首次有意见、同一步执行主动申请、候选和有效观察依据都变化后才允许第二次审阅。第二轮结束后由执行定稿。已验证的目标文件、内容哈希和登记状态参与进展判断，重复登记相同字节、更换调用 ID 不产生新进展。
- [Action 仓库](../packages/agentloop/src/runtime/runtime-action-repository.ts) 在派发前按 Run 与当前正式用户目标记录检查租约、fence 和预算，复用原 Action。普通 HIL、换叶和恢复不单独产生新额度。内置 Chat 与 Responses 每轮只尝试一次，审阅超时上限 30 秒。无意见、无效返回、审阅服务不可用时保留已有候选。取消、权限和正式持久化错误继续按原契约处理。
- `review.completed`、`review.skipped`、`review.considered` 对应审阅结果、跳过原因和执行取舍。`delivery.checked` 记录交付检查，Assessment 通过 `reviewActionIds` 关联审阅记录。`approved` 仍表示正式提交许可。独立意见不得直接生成缺口或启动恢复。
- 真实缺口按现有修复、恢复或等待用户流程处理。无新证据时停止重复提交。必需条件仍缺失就报告已确认进展及未完成范围，失败草稿不能变成成功依赖。非阻断检查不可用时保留未核实状态。

## 表格与来源

[来源范围检查](../packages/agentloop/src/runtime/source-evidence.ts) 将用户原话、已选来源与 `uploadCoverage` 绑定。局部查询允许空范围列表。全文、全表、全量统计、分组统计分别处理。按当前来源身份和版本核验，全文按分块核对缺页与截断。统计检查提取结果文件、表指针、行数、处理范围及成功计算回执。缺计算时引导复用提取结果并调用已授权的 `computer_compute_table`。发布前复核来源可用性和版本。

[计算工具](../packages/agentloop/src/tools/table-tools.ts) 返回平均数所用合计，分组均值极差按未舍入结果在分页前计算。覆盖检查可发现少读、未计算及部分版本错配。它不能证明模型选对了业务字段，也不能保证自由文本中的每个数都正确。跨步骤分工、多个附件组合、替代计算工具及多文件整体语义核验尚未全面实测。

## 配置与升级

- Local Runtime、Desktop、Multi Runtime Router 与 Host、data-agent 同步改用新模式与展示。Multi 设置 v1 升为 v2，按修订号迁移并记录审计。data-agent 运行设置升为 v7，迁移旧文件前备份。已保存的 `auto_approve` 保持，旧 `model` 迁为 `advisory`。未指定时默认 `advisory`。
- 环境变量 `AGENTLOOP_STEP_ASSESSMENT_MODE` 和 `DATA_AGENT_ASSESSMENT_MODE` 如显式设为 `model`，部署前应改成 `advisory` 或 `auto_approve`。旧研发 Run 可查历史、结果和失败证据。旧协议恢复入口报 `retired_execution_protocol`，需新建 Run。升级前先处理仍需继续的旧 Run。
- 本次使用隔离编译目录和候选包映射。正式生效需要构建和安装匹配版本的内核与消费端，重启对应实例并核对 Host 上报和新 Run 快照。未改线上设置、安装包、服务或历史 Run。未执行生产数据库迁移。

## 验证结果

工作目录为 `verification/execution-led-review-20261220/`，本地日志未纳入版本控制。下列分组有重叠，不合并计数。

| 检查 | 结果 |
| --- | --- |
| 内核 TypeScript 构建，Local、Desktop、Multi、data-agent 候选包类型检查 | 通过 |
| 在 packages/agentloop 运行 `node scripts/run-test-suite.mjs unit` 与 `kernel` | 670 通过。内核 1447 通过、0 失败、2 跳过，跳过的是沙箱 DNS 与 HTTPS |
| 审阅协议、应用校验、来源和重开，另跑表格与上传组 | 39 通过、71 通过。覆盖无效答复、保留正确原稿、改正错误、两种模式、第二轮复核及缺计算回执 |
| Chat、Responses、SDK、前缀与上下文投影 | 204 通过。模拟 503 时适配器设为最多 3 次，审阅各只调用 1 次 |
| Multi 设置与代理、Local 校验及设置，另跑 Host 与能力用例 | 37 通过、3 通过。HTML 先提交再写入的回归曾暴露文件回执未计入进展，修复后 Local 校验组连续 6 次通过 |
| Desktop 和 data-agent 展示，data-agent 运行设置及阶段消费路径 | 15 通过、15 通过、14 通过 |
| Multi 管理页，真实浏览器和内存数据库 | 1 通过。验证默认审阅切至自动提交、保存、等待重启、模拟心跳生效、过期保存和窄屏。仅重定向截图输出目录 |
| 源码格式检查 | AgentLoop 的 git diff --check 通过。data-agent 除已有 src/application-planner.ts 第 81 行文件末空行外通过，该文件未在本任务中修改 |

### 业务样本

1. 原工作簿先在本机做独立复算。自动审批拒绝将含人员衍生信息的脱敏样本发送给外部模型，该样本未外发。断网回归使用本地构造的 175 行样本、受控模型适配器与实际内核工具。两种模式都核对了 172 个有效值、四组记录数、合计、均值、9.35 分差与跨月明细，审阅分别为 0 和 1 次。没有向外部模型重放人员数据或原 Run。
2. 真实模型 deepseek-v4-flash 只使用独立生成的 24 行虚构仓库库存。早期自动模式曾根据原始行估算出错误均值。补入范围与计算回执检查后，两种模式各一条最终样本均完成提取和分组计算。东仓 8 行、8 有效、216 件、均值 27，南仓 8 行、6 有效、186 件、均值 31，西仓 8 行、8 有效、248 件、均值 31。极差 4.00 件。自动模式 0 次审阅，建议模式 1 次。后续文件进展判断与审计字段调整使用本地回归验证。

这些样本不足以估计通用准确率、成本或延迟收益。未完成原任务的真实模型多次配对试验、生产代理重试与断电并发故障注入、正式安装重启、Desktop 完整交互及下游真实业务全链路验收。
