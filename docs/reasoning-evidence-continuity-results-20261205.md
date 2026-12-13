# 思考续接与工具证据生命周期解耦

本轮完成通用内核源码改造及验证。适用于所有工具任务，不按问数、SQL、业务字段或模型名称分支。未安装到下游应用、未修改生产模型配置、未重启或部署服务。

## 修复契约

工具观察的语义身份、当前／历史归属及语义依据摘要，不应取决于相邻 assistant 是否有 reasoningContent。原生消息能否退出请求，则受独立的供应商续接协议约束。

此前 decision-working-set 在候选物化和交换释放两处都要求 reasoningContent 不存在，导致思考模型连语义证据清单都无法建立。本轮移除候选阶段这一限制；保留阶段改为消费明确的适配器能力。

- 新增可选 ModelAdapter.reasoningHistoryPolicy：retain / releasable；RunService 的中断、Action 包装器均传递。
- completedExchangePolicy 继续控制整体释放；reasoningHistoryPolicy 额外控制含思考内容的完整交换。任一能力缺失或不允许，都不释放。
- Registry 支持服务级默认和模型级覆盖，Local Runtime 保存、重开仍保留配置。它是受管协议声明，不进入供应商请求参数，也不改变思考强度或展示设置。
- Chat Completions 旧配置默认 retain。Responses 未启用加密续接时可释放；加密续接保留原保护，并拒绝与 releasable 冲突的配置。不从模型名称推断协议能力。
- 必须保留的交换仍承载原始工具结果，结构化当前证据不再复制整份正文；语义清单仍成立。允许释放时，按预算物化准确证据后释放完整 call/result 批次。
- 保留首次写入结果消费、失败／未知效果、未完成并行批次、Skill、历史授权和超预算保护。原始事件和历史结果不删除、不改写，评估仍可通过 producer_exchange 读回。
- context.assembled 增加 transport 诊断：保留原因、原生思考字符数、原生工具结果字符数和物化结果字符数。无私有思考正文和工具正文。

## 原始 Run 回放

使用两个 Run 的保存事件、相同 64k 字符总预算／16k 单条预算；思考内容始终原样存在。基线来自 data-agent 已安装内核模块，新版来自本轮源码。未重跑业务 SQL。

| Run / 模式 | 语义证据清单 | 当前证据条数 | 释放交换 | 保留交换 |
|---|---:|---:|---:|---:|
| Qwen f69e461b / 安装版基线 | 0 | 0 | 0 | 11 |
| Qwen / 新版 retain | 4 | 0 | 0 | 11 |
| Qwen / 新版 releasable | 4 | 3 | 9 | 2 |
| DS 94e30f18 / 安装版及新版两种模式 | 7 | 2 | 2 | 3 |

Qwen releasable 投影保留的原生工具结果为 27,182 字符，另物化 31,202 字符；retain 原生工具结果为 148,862 字符。必要的两个原生交换仍保留，不能把释放数量当作越多越好的目标。以上是指定历史片段的投影结果，不是完整请求 token 或耗时收益。

## 真实 Qwen 续接检查

通过当前 Qwen 服务做独立通用工具测试：两组都设 medium，共 4 次真实模型请求。每组先读取随机测试值，再准确提交该值与“范围 B 尚未检查”的限制；不查询业务数据库。

- retain：模型实际产生 121 字符思考；保留 1 个原生工具结果，准确提交值和限制。
- releasable：模型实际产生 118 字符思考；工具结果物化为 1 条当前证据、释放 1 个交换，仍准确提交值和限制。
- 本次证明该服务在此最小工具续接路径可以消费物化证据，未通过关闭思考实现。
- 短任务中结构化证据有额外封装成本：第二次请求输入为 retain 2,578 / releasable 3,230 token；两组总耗时约 2.6 / 5.3 秒。因此此测试不能证明提速，更不能外推到原业务 Run。长历史受控回归另验证重复同版本观察不会持续扩大有效工作集。
- 未验证真实供应商的所有长链、并发、中断恢复及签名状态组合；保留旧配置默认值，生产启用需要按服务协议和应用链路验证。

真实请求脚本仅存在 /private/tmp/reasoning-provider-smoke/，仓库只保存计数、用量和成功标记，不保存随机源正文、凭据或私有思考正文。

## 兼容性与执行验证

公共类型仅增加可选字段，原工具名称／入参出参、运行状态、持久化事件及产物交付协议保持现有契约；无数据库迁移。旧配置、缺少能力的自定义适配器、旧历史继续保留原生续接。下游安装包保持原状。

| 验证 | 结果与边界 |
|---|---|
| 新增思考证据回归 | 10 项通过：语义摘要独立、无重复正文、并行原子性、预算、写入效果、私有思考重建、SDK 请求体、Registry、真实 RunService 与评估历史读取 |
| 内核定向回归 | 220 项通过；另显式排除 1 项改动前已失败的旧测试，见下文 |
| Local Runtime／代理／连续性消费 | 27 项通过，包含本地 HTTP、设置保存重开、新配置校验 |
| Desktop 模型表单 | 14 项通过，包含独立设置与思考强度互不覆盖 |
| 下游消费测试 | data-agent、report-agent、hr-agent 合计 31 项通过；进程内注入当前内核，未替换安装包 |
| 构建及类型检查 | 内核、Local Runtime 构建；Multi Runtime、Desktop 类型检查；三个下游应用针对当前内核声明类型检查均通过 |

排除的旧测试为 `RunService preserves provider release capability through action and interrupt wrappers for a non-file task`：改动前即因当前工作区默认 auto_approve 而没有 assessment-original Action，读取其 phase 失败。本轮未改这项无关默认策略或旧测试；新增 RunService 测试明确使用 model 评估模式，验证含思考的交换释放及评估读回原始结果。

工作区同时有其他任务的 prefix/cache、评估与恢复改动。本轮没有回退或打包这些改动；验证描述仅覆盖这里列出的契约。真实供应商检查不等于下游完整业务验收，原问数任务、报告生成和 HR 业务流程均未在生产环境重跑。

## 复现与证据

- `packages/agentloop/tests/reasoning-evidence-continuity.test.ts`
- `packages/agentloop/scripts/replay-reasoning-evidence.mjs`：传入保存 Run JSON；可用 --baseline-module 指向安装版 decision-working-set.js。只输出指标，不删除 reasoning 字段。
- `packages/agentloop/verification/reasoning-evidence-continuity-20261205/saved-run-replay.json`
- 同目录 `qwen-provider-smoke.json`、`verification-summary.json`

本轮交付的是源码、构建和验证结果，没有提交、推送、发布、应用安装或服务重启。
