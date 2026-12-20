# 通用内核决策边界实施与 Report Agent 回放

2026-12-18，参见[决策边界方案](kernel-decision-boundaries-20261218.md)及[标准执行范式](standard-execution-paradigm-20261218.md)。

## 本次改动

以当前工作中已选方法的必要输入为第一批适用范围。原来模型要在多个回合重复传递确定的查询参数、Result ID 和物化路径。准备动作的正式回执已有明确依赖，缺少的是可信生产者声明和逐次准入。

| 阶段 | 权威来源与消费方 | 本轮变化和保留边界 |
|---|---|---|
| 会话、规划 | 用户原文、当前任务与能力摘要 → 当前工作 | 不增加模型字段，仍由模型选择方法及业务参数 |
| 执行 | 已提交 Action / Result、工具注册、当前 grant、Step → 现有执行器 | 选择后由 Runtime 顺序准备已声明的必需读取和同一方法的输入。保留失败回执、替代方法、原生配对和有效工具定义 |
| 评估、发布 | 候选、验收、登记快照 → Run 最终输出 | 文件必须有正式验收绑定。多文件链接按同 Run、路径、字节数、SHA-256 匹配登记标题，缺失时使用文件名。单文件保留目标描述 |
| 恢复 | 原有工作、正式结果、失败或未知效果 → 当前决策或 Recovery | 无自动动作队列，不跨重开续跑。已提交结果可重新选择，无隐式重放授权 |

- [RuntimeTool](../packages/agentloop/src/tools/tool-registry.ts) 可选声明 requiredResultInputs。[Skill 适配](../packages/agentloop/src/tools/skill-action-tools.ts) 只绑定受信应用选定的只读、无交付槽方法，复核源包与执行副本哈希、当前授权方法和实际回执。普通 ToolOutput 建议没有自动执行权。
- [统一入口](../packages/agentloop/src/runtime/agent-loop.ts) 在单个完整模型调用已正式提交后启用[输入准备](../packages/agentloop/src/runtime/required-result-inputs.ts)。先检查额度与完整批次，每批至多 16 项。每个动作保留独立的调度、检查点、Action 和 Result，记录 runtimeOwned 与 basisResultId。只创建新文件，累计上一份物化回执与新增 Result，校验路径、哈希格式和有序引用后回填同一准备方法。遇到重复、未确认效果、失败、权限或工作变化、预算不足时停止自动动作。生成、正式登记和候选决定仍在原入口。
- [Report Agent](../apps/agentloop-multi-runtime/agents/report-agent/src/report-continuation.mjs) 负责解释来源、操作、账套、期间、前置输入与整批要求。新内核不含报告工具名、账套号或接口分支。无新持久化协议，无全目录兜底，无原文释放。模型请求减少来源于省去中间决策。未进一步裁掉仍可能由模型选用的工具。

## 同案回放

任务为账套 5651、2026 年 10 月禁入供应商结算管理提示报告，交付 DOCX。原 Run 为 36aae256-c064-4bfe-b2ce-01b684633c79。相同宝武 DeepSeek-V4-flash-GC、Chat Completions、history-prefix-v1、auto_approve。测量来自完成请求的 usage 及 Run 事件时间，所有列出的请求均有缓存明细。

| 样本 | 模型请求 | 输入 tokens | 缓存读取 tokens | 输出 tokens | 秒 | 登记 DOCX |
|---|---:|---:|---:|---:|---:|---:|
| 原任务 36aae256 | 14 | 567232 | 28672 | 2360 | 160.498 | 3 |
| 初版 82cce15f | 15 | 596845 | 159744 | 2776 | 128.287 | 3 |
| 包身份修正 c5b4f891 | 7 | 234221 | 32768 | 1246 | 43.134 | 3 |
| 范围和停止条件加固 87ebd766 | 7 | 232530 | 47104 | 1155 | 52.474 | 3 |
| 仓库脚本 500d6ffa | 7 | 234168 | 22528 | 1182 | 61.468 | 3 |

初版按绝对路径判断包身份，Host 复制到只读目录后未触发自动准备，发生两次参数拒绝。改成按受信源包、激活版本、执行副本的包哈希核对。初版的缓存读取最多，决策和成本表现最差。

最终脚本 Run 为 500d6ffa-52de-4578-8eba-0f66f5232561。原任务与最终回放的正式 Action 记录数为 29 和 21，工具完成数为 14 和 13。四个原始来源调用各使用一次。两批各执行两次只读调用、一次累计物化、一次重新准备，共八个 Runtime 动作。模型继续负责选择方法、生成、登记和提交候选，物理检查仍由原有逻辑完成。最终回放无工具失败、拒绝、修复或自动准备中止。三个链接标题不同。

逐个按登记哈希定位文件，三份 DOCX 的 ZIP 完整性和 word/document.xml 字节比对通过。附件一整文件一致，附件二解压后各文件内容均一致。主报告解压后差异只在两个 OLE 对象中，本次各对象包含的 DOCX 与本次对应登记文件逐字节一致。没有对原始业务数据或审计结论做人工复核。

### 复验方法

在仓库根构建后进入 Multi Runtime 目录执行。脚本需要原本地 Run、有效授权与原模型配置，实际调用模型并消耗额度。临时目录含私有证据，不提交版本库。

```sh
npm run build:kernel
cd apps/agentloop-multi-runtime
node scripts/verify-report-result-replay.mjs --live-model
```

[回放脚本](../apps/agentloop-multi-runtime/scripts/verify-report-result-replay.mjs) 通过 createAgentRuntime、标准执行器、临时 SQLite 和工作区，以及打包后的四个应用 Skill 执行。MCP 做当前服务发现，每次对照配置版本、服务器、操作和完整参数，返回原任务的四份完整 inline 结果，每份只用一次。未替换原任务，未重发业务取数。未经过 Router 派单、部署身份鉴权和用户端下载，不具备与原环境完全相同的目录及网络时延条件。请求和 token 为观测值，耗时与缓存差异不能作为线上收益保证。

## 验证与运行边界

- 内核构建通过。全量 2660 项通过、8 项跳过、0 失败。新测试包含独立快照分页方法、未绑定建议、已有选择、额度、部分失败、未知效果、撤权、重复、顺序错误和多文件标题。独立快照是测试生产者。尚未在第二个独立业务应用启用自动准备。
- Multi、Desktop、Local 类型检查通过。Report Agent 11 项、报告契约与代理 10 项、Local 模型设置 17 项通过。模拟 MCP 经标准沙箱验证预付、禁入、企业、HR 四类消费与撤权。data-agent 临时指向候选类型检查通过，未替换 vendor、部署或业务实测。Desktop 和 Local 未做实模业务验收。
- 空闲检查覆盖 Router 任务和分配、四个 Host 的运行、HIL、恢复及待处理检查点。当时本地 Multi Runtime 未监听，已启动当前构建，启动器重新打包 Report Agent。Router、Web、四个 Host 均返回 HTTP 200，每个 Host 加载 2 个 MCP，跳过 0 个。未重启 Report Data MCP。服务启动检查与隔离回放分别记录。
- 后续扩大范围前仍需独立生产场景、并行乱序与跨进程恢复的专项验证。当前多调用批次不触发这条自动路径。未建立模型切换入口前不根据本例直接缩小可见能力。没有修改模型布局、代理协议或正文生命周期。
