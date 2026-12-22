# 内核驱动重构验证记录

实现与迁移说明：[架构记录](../../kernel-drive-refactor-20261222.md)；审计结论：[47 项处置](../../kernel-drive-refactor-disposition-20261222.md)。

本目录同时保留中间失败与最终验证，不能将早期通过记录冒充最终源码的验证。最终内核与受影响宿主检查使用 `accepted-*`；全包构建、默认模块和模板检查使用 `verified-*`。机器汇总见 [verification-summary.json](verification-summary.json)。

## 最终结果

| 检查 | 结果 |
|---|---|
| 内核全量 | 2999 通过，8 跳过，0 失败 |
| 默认 Resolver | 3 通过，0 跳过，0 失败 |
| 默认 Planner | 2 通过，0 跳过，0 失败 |
| Plan Template | 15 通过，0 跳过，0 失败 |
| Local 全量 | 137 通过，0 跳过，0 失败 |
| Desktop 全量 | 254 通过，0 跳过，0 失败 |
| Multi 标准契约（各命令汇总） | 50 通过，0 跳过，0 失败 |
| Multi/Report 影响专项 | 47 通过，1 跳过，0 失败 |
| 打包模块及声明边界 | 4 通过，0 跳过，0 失败 |

13 个包构建、Desktop/Multi 类型检查全部通过。内核候选 src 与当前工作区的 SHA-256 汇总一致；完整值与每项命令状态保存在机器汇总。

## 基线、隔离与范围

- 比较基线：`243b1d82`。开始时已跟踪文件干净，大量原有未跟踪文件未清理。
- 内核源码测试直接运行当前 `.ts`；应用使用隔离工作区重新构建的包，位置记录在 [candidate-path.txt](candidate-path.txt)。外部依赖复用既有安装，工作区包指向隔离副本。
- 没有覆盖活动仓库的 dist、安装包、数据库或现有服务。未执行部署、重启、推送或破坏性数据迁移。
- 本轮包括内核、默认 Resolver/Planner、Plan Template、Local、Desktop、Multi Runtime 和 report-agent 的受影响契约。用户已明确将 data-agent 留到后续独立适配；其早期隔离诊断不属于本轮验收。
- `report-agent` 使用本地测试源、结构化合成回执和已有受管 Python 环境，没有重放真实财务查询或业务写操作。

## 最终检查入口

| 检查 | 最终证据 |
|---|---|
| 全量内核，进程隔离且串行 | [accepted-kernel-all.log](accepted-kernel-all.log) |
| 13 个工作区包构建 | [verified-consumer-results.json](verified-consumer-results.json)，以及 `verified-build-*.log`；最终内核另见 [accepted-kernel-build.log](accepted-kernel-build.log) |
| 默认 Resolver、Planner、Plan Template | [Resolver](verified-resolver-tests.log)、[Planner](verified-planner-tests.log)、[Template](verified-template-tests.log) |
| 源码与候选声明的模块隔离 | [accepted-packed-module-boundary.log](accepted-packed-module-boundary.log) |
| Local 全部测试 | [accepted-local-tests.log](accepted-local-tests.log) |
| Desktop 全部 TS/MJS 测试及类型 | [tests](accepted-desktop-tests.log)、[types](accepted-desktop-types.log) |
| Multi 标准契约及类型 | [contracts](accepted-multi-standard-contracts.log)、[types](accepted-multi-types.log) |
| Multi/Report 影响专项：模块、命令策略、云端交付、MCP、规划、回执及代理前缀 | [accepted-multi-report-contracts.log](accepted-multi-report-contracts.log) |
| 最终宿主命令退出状态 | [accepted-consumer-results.json](accepted-consumer-results.json) |
| 新增输入方法与直接 API 对照 | [method-direct-verified.log](method-direct-verified.log) |
| 自动登记目标家族与原有登记回归 | [registration-scope-verified.log](registration-scope-verified.log) |

全量内核的跳过项为 6 个需额外开关的 live 目录/评估样本、2 个沙箱 Python 外部 DNS/HTTPS 检查。Multi/Report 专项保留 1 个已退役 ledger-directory 的历史重放跳过项，未把它改成旧协议可执行。

Multi 的完整全应用测试集曾扩大尝试，但隔离目录最初缺少部署脚本、私有模块资源等，出现失败后中止。随后补齐仓库部署输入，重新验证最终标准契约和受影响专项；**没有宣称完整全应用测试集全部通过**。非本轮私有模块和部署流程仍属于未验证边界。

## 结构与真实边界

新增 [kernel-drive.test.ts](../../../packages/agentloop/tests/kernel-drive.test.ts) 覆盖 SQLite 实际关闭重开、恢复身份碰撞、自动修正耐久边界、Step 发布事务故障、真实工具效果不回滚、进展地址变化、Recovery 表单补值、目标所有权与叶重排、文件请求来源及单消费者分配、辅助文件与交付候选的身份区分。

`run-input.test.ts` 增加两个独立目标只改一个时保留另一 pending Step 身份，以及会话/直接 API 的 alpha→beta 方法变更：旧服务 0 次调用，新服务 1 次；目标与原证据需求保留。模块边界回归核验纯方法引用解析不引入宿主依赖。Multi 对 general/report/第三方模块分别核验可信 true 与 false；浏览器默认策略仍由 Router 拥有。

原有回归继续核验撤权、版本、fence、真实 Action/Result、HIL、替换工作、精确 Result 窗口、原生调用配对、Chat/Responses 最终发送体及前缀。SQLite 和模拟故障不替代部署级并发验收；`available` 不是完整来源或业务满足的证明。

## 真实模型合成验证

脚本：[live-synthetic.mjs](live-synthetic.mjs)。使用既有模型配置，在临时 SQLite 和临时工作区执行；仅答复与本地文本文件，不连接业务系统。凭据只在进程内使用，没有输出配置或请求正文。模型调用上限、超时与工作轮次没有因失败提高。

最终候选样本见 [live-accepted-results.json](live-accepted-results.json)：算术、精确标记聊天答复和同一标记的文件交付，均完成。文件必须已登记，并通过产物读取 API 验证实际字节等于 `SYNTHETIC-CHECK-42`，不能只看文件名或完成状态。

| 最终候选任务 | 首次有效决定 | 模型请求 | 修正/拒绝 | 工具完成 | 首个成功工具回执 | 总耗时 | 最终交付 |
|---|---:|---:|---:|---:|---:|---:|---|
| 算术答复 | 2.728 s | 2 | 0 | 0 | 不适用 | 3.934 s | 精确 95 |
| 精确标记聊天 | 1.939 s | 1 | 0 | 0 | 不适用 | 1.971 s | 精确标记 |
| 精确标记文件 | 4.048 s | 3 | 0 | 2 | 7.825 s | 10.490 s | 1 个登记文件，逐字核对通过 |

本组使用已核对源码汇总一致的最终候选包；文件样本 usage 覆盖 3/3，已报告 input/output 为 45,633/273，但没有同覆盖率的基线文件样本，仍不计算 Token 收益。

这些样本没有覆盖真实模型的用户插话换方法、辅助文件歧义或真实报表业务；对应改动使用正式 Runtime/宿主消费回归验证，不因此声称业务验收完成。

## 重构前后对照

调用链由多个入口各自推进和收尾，收敛为各入口更新正式事实后复用恢复决定应用、执行边界、Step 提交和终态投影。普通工作不再因画像、可用目录或交付载体强制多叶图；准入修正回原决定，不重新开完整规划。详见架构文档的驱动图与拥有者表。

同环境、同配置的配对模型观测见 [live-frozen-repeat-results.json](live-frozen-repeat-results.json)，每格仅 1 个样本：

| 指标 | 基线 | 候选 |
|---|---:|---:|
| 3 个任务交付 | 3/3 | 3/3 |
| 首次决定有效 | 3/3 | 3/3 |
| 算术/标记聊天/文件模型请求 | 2 / 2 / 3 | 2 / 2 / 3 |
| 修正拒绝 | 0 / 0 / 0 | 0 / 0 / 0 |
| 工具完成 | 0 / 0 / 2 | 0 / 0 / 2 |
| 同名同参数重复工具调用 | 0 | 0 |
| 文件首次有效决定 | 3.345 s | 3.524 s |
| 文件首个成功工具回执 | 8.927 s | 9.297 s |
| 文件总耗时 | 13.118 s | 12.493 s |
| 算术总耗时 | 4.413 s | 7.965 s |
| 标记聊天总耗时 | 4.580 s | 6.170 s |
| 文件已报告 input/output Token | 28,468 / 217，覆盖 2/3 请求 | 8,543 / 146，覆盖 1/3 请求 |

“重复工具调用”只统计已完成调用的同名同参数重复，不能证明不同参数动作在业务上不重复。没有观察到额外规划或重复修正，但这些小样本不足以证明所有调用必要或总体性能改善。

Token 覆盖不完整，表中是**已报告部分**，不能相减计算总 Token 节省。算术样本的 usage 覆盖均为 2/2，已报告 input/output 为基线 20,359/79、候选 20,664/79，也不显示 Token 降低。一次较早配对中基线文件请求超时，见 [live-frozen-results.json](live-frozen-results.json)，该失败保留，不能排除后只报最快样本。

更早 [live-synthetic-results.json](live-synthetic-results.json) 属于实施中的候选，不能代表最终源码效果。全部指标与代码统计汇总见 [metrics.json](metrics.json)。行数变化仅为辅助资料，不能代替上述行为和交付验证。

## 复验命令

在仓库根目录执行全量内核：

```sh
node --test --test-isolation=process --test-concurrency=1 packages/agentloop/tests/*.test.ts
```

在隔离候选根目录构建工作区包，随后执行默认模块和各宿主的实际测试脚本；Desktop 使用 `npm run typecheck` 和全部 `tests/*.test.ts tests/*.test.mjs`，Multi 使用 `npm run typecheck`、`npm run test:contracts` 及上述专项日志中的测试文件。Report 环境指定现有受管 Python，并设置 `PYTHONDONTWRITEBYTECODE=1`。包声明隔离使用 `AGENTLOOP_PACKED_KERNEL` 指向构建后的隔离内核目录运行 `module-boundary.test.ts`。

真实模型复验：

```sh
node docs/verification/kernel-drive-refactor-20261222/live-synthetic.mjs
```

可通过 `AGENTLOOP_SYNTHETIC_VERSIONS=candidate` 只测候选，通过 `AGENTLOOP_SYNTHETIC_RESULT` 选择本目录下新的结果文件，避免覆盖既有样本。

## 未验证及剩余风险

- 没有部署、安装重启或确认当前运行服务加载了新内核；用户环境仍需独立发布验证。
- 未进行真实部署 SQL/Redis 的多进程租约竞争与所有数据库故障点压测；未承诺外部插件通知跨崩溃恰好一次。
- 未重放原私有业务 Run，未连接真实财务、HR、邮件等业务系统。合成文件通过不等于报表业务或文档视觉质量验收。
- 未完成 Multi 全应用测试集；本轮结论限于标准契约及实际受影响链路。
- data-agent 按用户决定延期适配，不宣称它与本次内核兼容。
