# 通用阶段证据承接与装配修正

2026-12-31。本轮只实施 AgentLoop 通用内核承接；data-agent 宿主的业务选值、语义定义与回执规模治理另属宿主职责。没有安装到运行服务、重启、发布、重放业务 SQL 或调用外部模型。

## 改动

1. **精确承接与工具目录分开。** ContextAssembler 继续要求正式事件、适配器明确支持交换重写，并逐次核验当前来源、版本、scope、生产者选值及授权读回。已经精确提供的值或用途替代通过后，无工具阶段可以消费它们。需要未来读回的正文退出仍要求真实 reader。无 reader 时，未承接的内容、模型 carry 和仅有目录引用均不能授权移除。
2. **失败说明消费生产者选值。** failureReportEvidence 使用现有 Result assessment：context 保留观察选值，result 同时保留生产者选值与观察中的范围、完整性、状态和限制。精确文本沿用 selectObservationText，不解析后重算大整数或把零、false、null 当缺失。选值缺失、无效或投影更大时保留原生正文。
3. **可信重复输入共享正文。** 仅相同正式 Result、版本、生产者、调用参数、观察身份、完整成功回执和同源正文一致时，共享一次选值正文并记录 occurrences。不同 Result 不因相同数据摘要合并；歧义、不同参数、不同版本或矛盾正文保守保留。原始参数、输入 lineage、正式时间绑定及控制回执一起继承。
4. **报告装配前核验权限。** RunService 先核验 Run 当前拥有者，再通过已有仓库按原生产步骤读回本 Run 的正式 Result。报告不再把仅枚举出的记录直接当作可承接输入。

改动没有加入领域关键词、SQL／表名判断、额外模型调用、平行状态账本或新的运行配置。requireInlineEvidence 是从本次 reader 可见性推导的内部装配条件。没有改变持久化 Result、事件、工具输入或公共 AgentLoopOptions；报告选值属于派生视图，当前生产者与消费者同步改变，不双写旧字段。

未修改 continuation 协议或将 ready/blocked 自动认定为业务结束。报告转移保留完整 receipt；正常执行仍对 pending、unknown、partial 缺覆盖、效果未知及供应商原生续接保守处理。未启用新的历史正文生命周期释放策略，正式原件未删除。

## 真实归档离线对照

### aa7f1bbe：失败说明

对照来自同一 696 条正式事件和耐久快照，截止 seq 681，采用真实 CanonicalRunState revision 10、正式 Result 仓库与计划。两份候选包含相同的并行改动，仅撤回／加入本轮承接增量。系统规则和报告指令使用相同占位，128,000 窗口、16,384 输出预留、history-prefix-v1。没有复原完整服务配置、实际权限后端或供应商请求，以下均为离线估算。

| 指标 | 改前 | 最终改后 |
| --- | ---: | ---: |
| 报告完整装配估算 Token | 121,597 | 98,241 |
| 最低保留估算 Token | 101,414 | 69,838 |
| 其中必要历史估算 Token | 60,894 | 19,456 |
| 其中固定区估算 Token | 40,520 | 50,382 |
| 报告源消息数 | 45 | 33 |
| 原生保留工具结果数 | 18 | 9 |
| 原生结果正文字符 | 188,641 | 49,629 |
| 选值承接来源数 | 4 | 11 |

完整装配净减 23,356 个估算 Token（约 19.2%）。固定区增长已经计入；没有把搬家本身当作节省。原生路径仍保留失败、读取错误与未成功移交的准备材料。生产者选值、参数、scope、限制和空集不会因报告而改变业务含义。原 Run 的实际 126,648／106,466 诊断不能直接替换为本表，也不能从本表推断改后供应商用量或原 Run 已成功。

### 72231359：宿主无工具定稿

复用 data-agent 当前真实 provider、RuntimeResultRepository 和归档；逐点重建正式更新与选值，同样保留简化系统、Runtime 和工具目录。每个点核对原生配对、精确指针及模拟读回拒绝后的保守恢复。八个装配点均完成；seq 264 的原请求明确关闭工具。

| 最后定稿装配点 | 安装基线 | 候选 |
| --- | ---: | ---: |
| 估算 Token | 83,483 | 26,801 |
| 精确选值映射数 | 0 | 19 |
| 过程用途替代数 | 0 | 2 |
| 原生结果正文字符 | 184,937 | 5,588 |
| history-prefix-v1 消息 UTF-8 字节 | 317,111 | 103,755 |

保留原生结果对应 seq 170 和 Skill 加载回执；没有为关闭工具重新授权动作。该对照沿用相同宿主和归档，基线为宿主安装包，候选包含工作树已有压缩改动，故不能把全部差值归因于本轮代码。核心可核验行为是关闭工具后 19 项精确覆盖与 2 项已验证替代继续成立，撤权后不接受替代。不是新业务 Run 或供应商实测。

## 验证结果

| 验证 | 最终结果 |
| --- | --- |
| 本次首批契约回归 | 改前 7 项均失败，首次实现后 7 项通过 |
| 上下文、预算、精确覆盖、撤权、历史和 Chat/Responses 回归 | 191 通过，0 失败、0 跳过 |
| RunService 正式 Result → 失败说明 → SQLite 重开 → 错误用户拒绝 | 1 通过，不重放原工具 |
| Desktop 候选消费测试 | 46 通过 |
| Local Runtime 候选消费测试 | 34 通过 |
| Multi Runtime 候选消费测试 | 28 通过 |
| data-agent 候选消费测试 | 108 通过；仅撤回本轮改动的可比候选同样 108 通过 |
| 内核源码类型检查与隔离构建 | 通过 |
| Desktop、Local、Multi、data-agent 候选类型检查 | 通过 |
| 本轮新增测试所在文件类型检查 | 未产生新诊断；全测试目录仍有并行／既有诊断 |
| 本轮独立补丁格式及反向应用检查 | 通过，新增行无尾随空白；最终全工作区 diff --check 被并行修改的尾随空白阻断，未改动对方文件 |

消费测试通过隔离加载器指向候选包，不替换宿主 node_modules。Multi Runtime 原测试直接引用相邻 kernel/dist，隔离类型检查将公共导出和这些直接引用统一到同一候选，避免双份私有类身份；源码保持不变。

data-agent 首次消费测试没有采用其 .env 中已配置的 Python，出现 sqlglot 缺失；使用 /Users/zhujun/.pyenv/versions/3.12.8/bin/python3 并将其放到该次测试 PATH 后，改前／改后两组均为 108/108。没有安装依赖或改写宿主配置。

## 全量失败与并行修改

本轮工作期间，另一组恢复协议修改同时改变了 agent-loop、run-service 及相关测试。不能把标准全量不全绿全部归因于本轮，也不能据局部通过宣称整体兼容。

为此冻结同一源码与测试快照，在副本中只撤回本轮四处承接增量，分别运行完整 unit、kernel：

| 冻结套件 | 撤回本轮增量 | 加入本轮增量 |
| --- | --- | --- |
| unit | 751 项：731 通过，20 失败 | 751 项：731 通过，20 失败 |
| kernel | 1976 项：1906 通过，68 失败，2 跳过 | 1976 项：1916 通过，58 失败，2 跳过 |

unit 的 20 个失败名称相同。kernel 两边共有 57 个失败；10 个承接契约用例改后通过，另有一项改前流式超时、一项改后子进程就绪超时的波动。唯一改后新增失败是 initial compiler correction 的重开子进程未在既定 5 秒内输出 ready；不改超时阈值单独复验后通过，用时约 1.18 秒。不能因此把整套测试标为全绿。

冻结全量对照完成后，最终报告选值又补全了原始参数、输入 lineage、正式时间限定及观察身份一致性检查；上述 191 项、持久化集成、候选消费、类型检查和两个最终报告候选回放覆盖最终代码。完整全量数字只描述冻结快照。

## 源码与证据

- [ContextAssembler](/Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/context-assembler.ts:590)
- [DecisionWorkingSet](/Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/decision-working-set.ts:577)
- [报告精确选值与重复共享](/Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/recovery-transcript.ts:24)
- [RunService 报告装配](/Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/run-service.ts:6445)
- [统计与对照明细](metrics.json)
- [仅本轮增量的评审补丁](task.patch)
- [最终上下文回归日志](final-context-regression.log)
- [持久化集成日志](final-report-integration.log)
- [完整 unit 改前](frozen-before-unit.log)、[改后](frozen-after-unit.log)
- [完整 kernel 改前](frozen-before-kernel.log)、[改后](frozen-after-kernel.log)
- [重开单独复验](reopen-recheck.log)

[通用报告归档回放脚本](/Users/zhujun/coding/agentloop/packages/agentloop/scripts/replay-stage-report.mjs)接收归档目录、内核 src/dist 目录和输出 JSON 路径，只读快照与事件，用实际仓库逻辑在内存中核验来源并装配。它是简化配置的组件对照，不代表生产权限或完整供应商请求重建。

当前仅本地内核源码与隔离候选已验证。未提交、安装到 data-agent、重启服务或发布；原 Run 状态和业务结论不变。全量共同失败、生产环境、真实模型调用和改后业务验收仍未通过本轮验证。
