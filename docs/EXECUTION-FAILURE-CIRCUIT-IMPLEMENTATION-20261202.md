# 执行失败熔断实现与验证记录

日期：2026-12-02。当前修改未提交，未升级独立应用内核包或重启共享服务。

## 已确认契约

- 停滞、重复参数准备拒绝、执行失败熔断使用 `STEP_NOT_COMPLETED`；真正耗尽执行步数预算使用 `RUN_LIMIT_EXCEEDED`。Run owner 仍负责 Recovery 和终态决策。
- 同一操作连续实际失败两次后隔离，第三次同指纹调用在执行前阻断。
- 同类失败第三次起要求改变策略；第四、第五次仍允许未隔离操作修复，第六次达到 Gap 总预算进入审查或 Recovery。
- 策略变化是模型修复提示，Runtime 不新增语义裁判或策略审批。有效进展才能重置当前失败预算；审计证据保留。
- 本轮集成测试发现 Guard 提示被普通执行反馈覆盖，已在普通下一轮反馈中组合保留专用 Guard 提示。

## 文件与职责

| 文件 | 职责 |
| --- | --- |
| `packages/agentloop/src/runtime/execution-failure-guard.ts` | 纯逻辑分类、指纹、隔离、Gap 预算、状态机、事件恢复 |
| `packages/agentloop/src/runtime/execution-progress.ts` | 从工具证据提取有效进展，排除单纯成功退出 |
| `packages/agentloop/src/runtime/agent-loop.ts` | 执行前阻断、执行后观察、提示、审查、事件与取消边界 |
| `packages/agentloop/src/runtime/run-service.ts` | 按 canonical Gap 和 repair lineage 重建失败状态 |
| `packages/agentloop/src/runtime/recovery-transcript.ts` | 恢复操作指纹和进展元数据 |
| `packages/agentloop/src/runtime/context-assembler.ts` | 成功提交压缩时通知 Guard |
| `packages/agentloop/src/runtime/contracts.ts`、`src/planning/contracts.ts`、`src/index.ts` | 可选 executionFailure 元数据与类型导出 |
| `packages/agentloop/tests/execution-failure-guard.test.ts` | 状态、阈值、跨 Plan、持久事件恢复与进展测试 |
| `packages/agentloop/tests/execution-failure-command.test.ts` | 真正启动子进程的命令失败、隔离、副作用保留和修复测试 |
| `packages/agentloop/tests/agent-loop.test.ts` | 重复阻断、策略提示实际入模、策略恢复和用户取消 |
| `packages/agentloop/tests/recovery-transcript.test.ts` | 失败元数据恢复 |
| `packages/agentloop/tests/failure-report.test.ts` | 分别断言预算耗尽和停滞分类，保留证据与一次无工具报告 |
| `packages/agentloop/scripts/run-test-suite.mjs` | Guard 加入 unit，真实命令场景加入 kernel |

## 状态与事件

`closed → suspect` 表示重复失败需要修复；达到总失败预算进入 `open`，交还 Runtime。未隔离操作可进入 `half_open` 探测；有效进展关闭熔断，无有效进展不能关闭。

新增 `execution.failure_observed`、`execution.failure_circuit_opened`、`execution.failure_circuit_recovered`，载荷使用 `agentloop.executionFailure/v1`，包括工具调用身份、操作指纹、失败分类、状态、决策、计数和进展。事件原样通过现有持久化与 SSE 通道；Recovery 读取 durable events。未创建第二套数据库。

## 本轮验证

| 检查 | 结果 |
| --- | --- |
| 内核 build | 通过 |
| Guard、failure report、Recovery transcript、context assembler、repair loop | 100/100 通过 |
| canonical Recovery chain 与 execution lifecycle | 17/17 通过 |
| AgentLoop 熔断、无关成功、策略修复、取消专项 | 4/4 通过 |
| 真实 ComputerExecutor 命令链路 | 3/3 通过 |
| Desktop conversation、Multi Runtime partial projection 与 assignment stream | 60/60 通过 |
| Local Runtime、Desktop、Multi Runtime 类型检查 | 全部通过 |
| Local Runtime 全量（沙箱外） | 127/127 通过 |
| 最终 unit | 558 通过、1 失败，共 559 |
| 最终 kernel（沙箱外，包含新增真实命令回归） | 976 通过、2 失败、2 跳过，共 980 |
| 独立 agent-loop 全文件 | 122 通过、4 失败，共 126 |
| git diff --check | 通过 |

真实命令测试通过 `ComputerExecutor → computer_run_command → AgentLoop`，由固定模型适配器持续提出命令，预算为 20 步。重复命令只启动两次；更换命令的同类失败只启动六次，随后以 `STEP_NOT_COMPLETED` 收尾；四次失败后有效修复产生 output.txt 并完成。每次失败留下的 attempts.txt 记录保留，失败产生文件不重置预算。这里没有使用外部真实模型。

策略修复测试验证下一轮实际模型输入包含 Guard 提示，第四次同类失败仍不提前 OPEN，第五次修复操作可完成。取消测试在第二次失败观察后触发 Abort，模型和工具均停在两次，不生成失败报告。

unit 剩余失败是 TiDB profile migration fixture 期待 information_schema.CHECK_CONSTRAINTS，而实现使用 SHOW CREATE TABLE。kernel 两项失败均因本地 Skill fixture 目录不存在；两项跳过为配置式网络探测。沙箱内曾出现端口权限、Node 原生进程失败和 sandbox-exec 权限错误，沙箱外四文件复核为 87 通过、2 跳过，全 kernel 沙箱外结果见上表。

agent-loop 四项原有失败：Planner schema required 顺序、结构化候选 raw projection、大 stdout 候选 projection、prepare rejection 的 persistedBoundary。它们在本轮修订前已存在，本轮没有修复这些断言或相关实现。

完整日志：`/tmp/agentloop-circuit-unit-final-20261202.log`、`/tmp/agentloop-circuit-kernel-final-20261202.log`、`/tmp/agentloop-circuit-local-runtime-host-20261202.log`、`/tmp/agentloop-circuit-agent-loop-20261202.log`。这些是本机临时日志，不作为持久发布产物。

## 兼容性与剩余验收

Tool 名称、输入输出协议和 Grant 未修改。executionFailure 为可选元数据；历史无该字段的记录仍走既有路径。`STEP_NOT_COMPLETED` 已由 RunService 的 repairFailedExecution 消费，Desktop/Multi Runtime 的 failed report 投影覆盖该错误码，状态仍为 failed 且阶段结果不变成成功交付。

独立 Data Agent、Report Agent 没有安装本次包，未做新鲜真实模型 Run；当前运行中的 Desktop 也未替换安装包或重启。因此不能据源码、类型检查和测试宣称部署生效或所有应用验收通过。应用使用固定内核 tarball 时，需要另行升级依赖并重启后验证。

本轮未完成真实服务级跨 Plan 熔断恢复、连续多次压缩下的 Guard 端到端验收，也未测量真实模型端到端耗时。已有恢复纯逻辑和 canonical Recovery 回归不替代这些验收。失败路径减少的实际副作用次数已经测试，外部模型成本与延迟没有测量。
