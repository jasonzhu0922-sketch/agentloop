# 工具输出协议：首期落地与验证结果

2026-12-08。已在 AgentLoop 源码落地 [设计方案](tool-output-protocol-design-20261208.md)。公共 SDK、内核执行、MCP 适配、现有 Result 读取、模型投影、当前证据和恢复已接通；没有安装到 data-agent、重启常驻服务、提交、推送或发布。

此文为首期快照。2026-12-09 的执行链路补强、语义修正和新验证见 [补强结果](tool-protocol-chain-hardening-results-20261209.md)，其中非法声明与操作失败已分离；不要用本页当时的分类说明覆盖当前规范。

## 恢复的契约

生产者可用 `toolOutput: agentloop.toolOutput/v1` 声明操作状态、内容范围/完整性、后续动作、错误和领域扩展。内核的 `toolReceipt: agentloop.toolReceipt/v1` 绑定实际调用与现有已提交 ResultRef、SHA 和长度，不新增结果库、句柄库或 Result 身份。原始 payload 继续按既有 Action/Result 路径保存。

最小 operation outcome 适用于全部工具；完整内容声明按工具的跨步骤消费需要选择采用。scenario 等业务字段只允许作为应用领域数据，不进入通用顶层类型。原有 evidenceReceipt、artifactReceipt 和读取诊断继续保留各自权威，不由通用 receipt 替代。

首个需要修复的边界是：工具回执进入通用运行时投影后，执行参数/结果身份/继续入口可能与操作状态分离；特别是 observation 只选择数据值时，控制元数据会消失。本次使这些元数据在调用、已提交事件、当前证据、原生模型交换和历史重建中使用同一规范；不把新 receipt 本身当作新事实或完成证据。

## 实现范围

| 位置 | 变化 |
| --- | --- |
| runtime/tool-output-protocol.ts | 公共类型、严格有界校验、生产者构造器、运行时 receipt 和模型投影 |
| runtime/tool-operation-outcome.ts | 在既有分类器中识别显式失败、unknown 和非法声明；保留 MCP/命令真实失败及退出状态优先级 |
| mcp/mcp-loader.ts | 只从 structuredContent.toolOutput 接入声明；后续动作映射到本服务器实际暴露工具，raw 原样保存 |
| runtime/agent-loop.ts | 真实提交后绑定 Result，事件/证据携带 receipt；读取容量纳入最终 receipt 编码；读取失败复用安全诊断 |
| runtime/runtime-result.ts | 复用同一序列化函数计算规范内容，避免 Result SHA 与 receipt SHA 来源漂移 |
| runtime/context-assembler.ts | 原生结果裁剪/结构化投影后重附规范 receipt，不改变固定 system/Skill 或布局 |
| runtime/committed-decision-records.ts、current-evidence.ts | 从同一事件重建 receipt，并在 observation 值投影之外保留合法的身份/续接元数据；沿用现有证据预算与释放机制 |
| runtime/recovery-transcript.ts | 从原始事件与 ResultRef 重建；兼容旧事件；读取诊断不重复嵌套编码 |
| tools/result-tool.ts | 添加同源的内容范围与 nextRead 声明；尾页不冒充整个选择完整；继续不发布新 Result |
| contracts.ts、index.ts、包 README | 新字段可选，导出构造器/类型并提供外部接入示例 |

`toolOutput` 与 `toolReceipt` 是保留字段。原输出路径保持，生产者伪造的顶层 toolReceipt 不建立内核身份；模型投影使用真实运行时回执覆盖该保留字段。普通 MCP 不要求修改，其完整性仍为未声明，不从非空列表或 HTTP 成功推断 complete。

## 实际验证

不同组有重叠，不相加为独立覆盖率。

| 检查 | 结果 | 边界 |
| --- | --- | --- |
| 新协议专项 | 10/10 通过 | 原生/MCP × 两布局，真实 Action/Result 仓库，分页、恢复、当前证据、错误预算及两协议最终发送体 |
| 扩展内核定向回归 | 183 项、181 通过、2 失败 | Result、读取恢复、失败预算、前缀、容量、工作集及连续规划；两个失败在旧安装包上复现相同错误 |
| Kernel 构建/公共 SDK 导出 | 通过 | 实际从 @zhujun/agentloop 导入构造器和校验器 |
| Local Runtime / Desktop 构建 | 均通过 | 消费方类型与构建，不代表已打包应用业务验收 |
| Local 配置重开 / MCP OAuth / Desktop MCP UI / Prompt 代理 | 42/42 通过 | 初次因沙箱禁止监听本机端口失败；获准运行后全部通过，含认证 HTTP 与实际布局协商 |
| Multi Runtime 严格类型检查 | 未通过，28 条诊断 | 与本轮之前保存的 multi-runtime-typecheck-final.log 逐行相同；保留失败，不宣称整体兼容通过 |
| data-agent 对候选声明类型检查 | 通过 | 独立临时 tsconfig 路径映射，不改消费者配置、锁文件或安装包 |
| data-agent 实际消费路径测试 | 旧安装包/候选均为 18 项、17 通过、1 失败 | MCP 准备、结果导航、inspect/导出、NULL/零值、不完整结果拒绝、Runtime 布局；同一个 Python worker 集成项失败，保留失败 |

扩展内核两项失败：

- `convergence-continuity.test.ts` 的 invalid parent correction：预期模型规划 3 轮，实际 2 轮。
- `decision-working-set.test.ts` 的 provider release capability：测试读取 undefined.phase。

通过已有 package-test-loader 将相同测试映射到 data-agent 已安装的旧内核，两项再次出现相同断言/异常；没有修改规划器、测试断言或失败行为。

data-agent 唯一失败为 `query-observation-integration.test.ts` 的命名 SQL 生产者/SharedPython 链路，旧包与候选都报告 `Python worker stopped; execution was not replayed`。本次未修复或掩盖它。消费者正式 runner 首次还因 data/test-tmp 写权限失败；获准运行隔离测试后得到上述最终结果，不能将沙箱失败当成应用回归。

## 关键证据

协议专项不是只比较对象形状：生产者 → ToolRegistry → runAgentLoop → RuntimeActionRepository → 原 Result Repository → 两页 read_result → 模型 → 事件重建，核对 0/NULL/false 逐项一致、SHA 与原 Result 相同、整个链路只有一个生产者 Result。读取声明保留 source view/version/pointer，最后一个非零 offset 窗口仍为 partial。

同一链路经 Chat Completions 与 Responses SDK/HTTP fetch 边界捕获最终 JSON，确认 receipt、真实 ResultRef、SHA 都存在，promptLayout 不泄漏为供应商参数，history-prefix 尾部保留原生高优先级角色。HTTP 响应为本地确定性夹具；没有把它称为真实供应商验收或 cache hit 收益。

另测：小型 MCP 结构化投影后的 receipt 仍位于可解析 JSON 对象；observation 只选择数据值时，当前证据保留精确 continuation 且 observation signature 不变；声明失败进入原有失败预算，两次相同拒绝后按既有机制阻断第三次，未新增重试系统。

所有原始日志与最终源文件 SHA 清单保存在 `docs/verification/tool-output-protocol-20261208/`。工作区本来存在大量未提交修改；manifest 是本次涉及文件的最终快照，不是整份 Git diff 都属于本次。未覆盖或回退其他工作。

## 尚未验证与后续接入

- 没有真实供应商完整业务 Run，不能宣称模型首次成功率、耗时或 token 已改善。
- data-agent 尚未用生产者新协议重写自身 discover/prepare/execute/inspect/compute/export；本次测试确认旧消费路径兼容，并通过通用 MCP/原生链路证明新协议接通。领域迁移仍在应用自身实施。
- HR/Report 的真实业务流程、线上 Multi Runtime、已打包 Desktop 及历史生产 Run 重开未验收；完整 suite 未运行。
- 没有部署或服务重启。当前在跑进程不据此自动加载源码或 dist。

后续应用采用新协议时，从现有领域回执同源构造声明，保留当前内部句柄/权限/版本校验。然后用原模型、完整 Skill/规划/评估上下文及同版本目录/数据做完整 Run 对照，分别验收业务语义、证据消费与完整交付，不把协议测试通过当作业务完成。
