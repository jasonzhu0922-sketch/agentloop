# 局部计算失败与结果承接回归（2026-12-18）

本次将 `969a1625-71ed-4a8f-9dbc-99969eb3ae33` 与 `f737f253-2dcf-45ac-88ed-a4fa9578fae8` 作为两个真实回归样本，覆盖错误、实际执行回执、成功 Result 承接、业务缺口诊断、独立评估和正式交付。

## 最终实施边界

用户看到并行改造要求冲突后，最终明确选择：**采用另一任务的删除方案，本次调整为业务回归**。因此本次不集成早期候选的 unknown 阻断。Action 效果分类及旧持久化协议的统一删除和迁移由并行的 Action/Recovery 改造负责；本次不新增安全分类或恢复协议。

删除内核控制字段不改变执行器事实。两个真实回执均为命令已启动、非零退出、`effectScope=unbounded`、工作区差异覆盖 complete 且 count=0；没有把空文件差异解释为无其他效果，也没有修改历史 Run 的状态或回执。

## 两个真实样本与正确业务事实

- `f737f253`：`ZeroDivisionError: division by zero`；实际不存在某些组×月组合，脚本计算 `ex/len(sub)` 未保护空集合。
- `969a1625`：`ValueError: min() iterable argument is empty`；该组没有“较优秀”记录，错误发生在 `min(no)`。不能将其误写成该组没有“优秀”记录。
- 两者提取源 SHA 相同：`d1c9e20e34ade17a9487e27a6b4e90c092751a442f46d7866c973704bd9277ec`。
- 真实提取记录为 175 行、172 个有效最终分数、18 个实际组×月组合；缺分在 10 月 2 条、11 月 1 条，7—9 月均为 0。

[真实回执夹具](../packages/agentloop/tests/fixtures/calculation-recovery-cases.json)记录事件文件、事件文件 SHA、序号、Action/Result、原始错误及执行回执。其来源为本地归档，并非重新执行原始动作。[175 行脱敏夹具](../packages/agentloop/tests/fixtures/calculation-recovery-table.json)删除姓名、工号与团队名称，仅保留离线数值断言需要的月份、分数和等级类别；未发送给外部模型。

## 代码与覆盖

- [table-tools.ts](../packages/agentloop/src/tools/table-tools.ts)：`groupBy` 支持单字段或 1—20 个不重复字段，直接计算实际观察到的联合组合。保留单字段调用/输出语义、逐字段存在性和标量类型、过滤缺口、精确来源及分页；不生成笛卡尔空组。空数值集合返回 null，不进行除零或空 `min`。
- [calculation-recovery.test.ts](../packages/agentloop/tests/calculation-recovery.test.ts)：每个真实错误覆盖原始 unbounded、完整工作区回执和未启动三种回执形状。操作失败仍是失败；成功 Result 经正式绑定进入新工作、独立业务评估和正式交付，读取与失败计算各执行一次。缺少业务输入时，一次 Recovery 明确指出缺失数值范围与可采取的修正，不提交无效新计划。
- [table-tools.test.ts](../packages/agentloop/tests/table-tools.test.ts)：稀疏联合分组、空数值、缺失/null/false/0/类型与分隔符碰撞、两个真实样本的脱敏 175 行数据。
- [command-sandbox.test.ts](../packages/agentloop/tests/command-sandbox.test.ts)：两种实际 Python 错误均先向本地测试端点产生一次外部效果，再报错退出；同时工作区文件变化仍为 0，执行器回执仍为 unbounded。仅访问新建本地测试服务。
- 新业务回归已加入标准 unit suite。`run.failed.message` 保留正式 Recovery rationale，使具体缺口可见。

## 已执行验证

| 边界 | 结果 |
|---|---|
| 两样本业务、表格和真实沙箱执行器 | 41 通过，2 项可选 DNS/HTTPS 测试跳过 |
| 结果绑定、Recovery 交接、候选评估、统一上下文、Prefix Cache 等相关内核回归（含上列） | 135 通过，2 跳过 |
| 隔离内核候选构建 | 通过 |
| Local、Desktop、Multi Runtime、data-agent 应用源码消费候选类型检查 | 全部通过 |
| Local 配置/重开消费测试 | 17 通过 |
| Multi Runtime 实际 HTTP 前缀代理 | 8 通过 |
| data-agent 规划恢复、评估、类型化计算和结果复用 | 27 通过 |

日志、候选、源码指纹和测试配置均在 [verification/calculation-recovery-20261218](../verification/calculation-recovery-20261218)。`business-*` 与 `kernel-related-final.log` 是最终业务方案证据；`snapshot/`、`isolated-*` 等保留初期未采用方案的诊断证据，不能当作最终安装版本。

完整内核并未在本任务中宣称全部通过。删除前隔离快照对照的 7 个相关文件为 130 通过、4 个既有 resolver/correction 失败，已同步给并行改造任务；详细边界见 `pre-removal-consumer-baseline.log`。应用源码类型检查也不替代所有应用流程的业务验收。

## 真实模型验证

两次均只发送新虚构的 6 行 CSV，没有发送原附件、员工信息或真实数值；使用隔离候选和独立模型 Assessment，禁止命令执行器。

1. 自然语言“使用表格计算工具”：Run `8a592fec-def5-4625-80e0-aa6ec670e995` 在会话解析阶段连续三次被 `requiredCapabilityReferences` 契约拒绝，停在用户澄清，尚无计算或评估。已保存 `live-synthetic-business/entry-results.json`，随后结束该测试。**该入口验证未通过。**
2. 明确使用 `computer_compute_table`：Run `6202cd3c-c4cf-42eb-9a23-af35532c5393` 已完成。真实模型使用数组 groupBy，正确给出 5 个实际联合组合、缺分组 null、A 均分 85、B 均分 95.5、B 的 other 子组无记录，并指出缺分月份 8 和 11。经过独立模型 Assessment，正式交付一次；候选拒绝 0 次，命令调用 0 次。共 10 次模型请求、7 次工具调用，其中有重复读取/提取，未声称调用效率已达标。

两次证据分别保留，后一次成功不能替代自然语言入口的首轮成功，更不能替代两个原始私有附件 Run 的真实模型业务复验。

## 尚未完成的边界

未安装、重启或发布 Runtime；未将原始失败 Run 改为成功，也未重放其失败动作。原始附件的端到端真实模型验收未执行。自然语言方法引用的解析缺陷已保留并同步，属于单独入口修复范围。
