# Action 安全分类删除与验证记录（2026-12-18）

用户明确要求：任务统一在执行器执行，执行安全不由内核负责；删除内核 `unsafe + effectState` 机制。并行的计算恢复任务已按用户裁定统一采用本方案，保留其业务回归。

## 最终职责与契约

内核不再生成、持久化或消费当前 Action 的 `replayPolicy`、`effectState`、`replay_policy`、`effect_state`。删除 `ReplayPolicy`、`RuntimeActionEffectState`、`resultFailureEffectState`、`replayBlockers`，以及由这些字段派生的操作封锁、工具目录移除、候选验收阻断、强制恢复失败和工作变更限制。不新增替代安全状态或可切换旧入口。

Action 保留调用身份、状态、错误、结果引用、attempt、租约、fence、revision 与提交事实；Result、来源、实际操作成功/失败/未知、执行器原始回执继续保留。`ToolReceipt.execution` 只投影 Action 身份、attempt、fence。历史事件重建和 JS 调用也不会重新输出旧分类。业务失败或结果未知不成为成功证据，由独立评估核对用户目标；执行器错误正常回到后续模型决策。

工具与 Skill 的成功结果复用声明仍由原来的契约负责，不再被转换成 Action 安全分类。执行前拒绝的真实回执仍用于准确传回参数、准入、加载及启动诊断，不授予或收回后续调用权限。当前 grant、撤权、来源范围、独立评估和正式交付要求继续有效。

主要拥有者：[Action](../packages/agentloop/src/runtime/runtime-action-repository.ts)、[RunService](../packages/agentloop/src/runtime/run-service.ts)、[Recovery](../packages/agentloop/src/runtime/recovery-planning.ts)、[工具回执](../packages/agentloop/src/runtime/tool-output-protocol.ts)。同步更新执行循环、工作集、上下文、评估检查点、历史回执承接、公开导出、生成记录 schema、当前测试夹具及 [AGENTS.md](../AGENTS.md)。未改并行会话的解析、时间解释或业务定义。

## 现有数据迁移

SQL 通过 [action-record-schema.ts](../packages/agentloop/src/storage/action-record-schema.ts) 把旧列写入同一 Action 的 `metadata.retiredActionPolicy`，再删除两列。新 schema 不包含旧字段。Multi Runtime 新增版本迁移 `runtime/0019_action_records_without_safety_policy`；已有迁移定义不改写。

原生 Redis 在开库时一次性迁移旧 Action 行，保留既有身份、状态、错误、结果与事件，旧分类只作为审计元数据。复用现有事务/version，纯记录迁移在并发冲突时重试，不重新执行任何工具。迁移完成后开库只检查一次 marker。

实际验证 SQLite 重开、重复迁移和并发 Redis Host 重开、AOF 进程重启、迁移后的后续调用。PostgreSQL/TiDB 的迁移代码及消费方类型已同步，本次未执行其实际数据库 DDL。所有现有服务均未重启，因此现场数据尚未应用本次迁移。

## 验证结果

候选独立构建在 [verification/action-record-policy-removal-20261218/candidate](../verification/action-record-policy-removal-20261218/candidate)，没有覆盖已安装内核。292 个生产源码文件的 [指纹](../verification/action-record-policy-removal-20261218/source-manifest.json) 在构建和最终检查间无变化。生成记录 schema 检查通过。

| 验证边界 | 结果 |
| --- | --- |
| 内核生产源码构建 | 通过 |
| Desktop、Local Runtime、Multi Runtime、data-agent 候选源码类型检查 | 四项通过 |
| 本次核心定向回归 | 140 / 140 通过 |
| Local 设置重开、正式结果消费、Multi 前缀代理与迁移 | 45 / 45 通过 |
| data-agent MCP、精确 Result、恢复、计算、Excel 导出及注册 | 15 / 15 通过 |
| 内核完整回归 | 2757 项：2739 通过、10 失败、8 跳过 |

核心定向回归包含：`63afd348` 同类 MCP 参数错误先正式保存失败 Result，后续保留相同工具、改正 `arguments.params` 后取得结果，经过独立业务评估和一次正式交付；失败后的新 Step/Plan 与宿主重开不再触发操作封锁；真实执行器错误回传；旧数据迁移；Result 身份、精确输入、恢复和当前决策视图。

data-agent 验证使用已有标准 Runtime Python 环境核对实际 XLSX 内容；首次默认宿主 Python 缺 `openpyxl`，改用标准执行器环境后 15 项全部通过。模型决策使用脚本化适配器，本次没有将这些测试称为真实模型业务验收。

[完整回归日志](../verification/action-record-policy-removal-20261218/kernel-full.log)、[定向日志](../verification/action-record-policy-removal-20261218/kernel-targeted.log)、[应用定向日志](../verification/action-record-policy-removal-20261218/consumers-targeted.log)、[data-agent 日志](../verification/action-record-policy-removal-20261218/consumer-data-agent.log)、[结构化结果](../verification/action-record-policy-removal-20261218/results.json)。

## 未通过及部署边界

完整回归的 10 项失败集中在会话解析候选修正及时间解释修正规约。并行任务的删除前快照已确认其中 4 项同样失败，证据在 [前快照对照](../verification/calculation-recovery-20261218/pre-removal-consumer-baseline.log)：`convergence-continuity` 的 parent correction、`conversation-capability-catalog` 的 mandatory Skill、`conversation-workspace` 的两项 capability correction。另 6 项涉及 `literal-temporal-replan`、`pending-temporal-scope` 和 `temporal-first-choice`；共享工作区另有时间解释规约变更，本次保留现状，未把它们当作删除机制的修复范围，也未宣称全量通过。

扩大应用测试还遇到 Multi Runtime 的 3 项前端源码形状断言及 1 项轮次上限文案不匹配，Local Manager 的 1 项旧协议运行取消夹具被当前退役协议规则拒绝。对应源码未在本次变更，仍明确保留未通过边界，见 [应用扩大检查日志](../verification/action-record-policy-removal-20261218/consumer-multi-broad.log) 与 [首次消费检查日志](../verification/action-record-policy-removal-20261218/consumers-broad-first.log)。

本次未安装、未重启、未发布，未重放历史 `63afd348`，未声称已产出其 189 行 Excel。原 Report Data MCP 参数 schema 缺口，以及把 `source.rowCount=189` 误当作已获取 189 行明细的恢复判断，是另外两个问题，本次没有用移除阻断掩盖它们。

并行计算恢复任务保留的真实错误样本、脱敏分组和独立评估交付验证见 [业务回归记录](calculation-recovery-regression-results-20261218.md)，其真实模型样本与本次最终候选构建边界分别记录。
