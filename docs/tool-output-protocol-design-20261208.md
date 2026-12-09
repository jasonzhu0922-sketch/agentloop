# AgentLoop 工具输出与推进协议 v1

2026-12-08。目标是让内核与场景 Agent 对工具输出采用同一个可验证契约：稳定地区分调用、操作、内容完整性和后续动作，在读取、压缩与恢复中保留这些事实。实现入口为 `packages/agentloop/src/runtime/tool-output-protocol.ts`，公开导出位于包根。

2026-12-09 已按执行链路补强调用身份、提交交接、状态权威和恢复一致性，当前语义以本文及 [补强结果](tool-protocol-chain-hardening-results-20261209.md) 为准。12-08 首期验证记录保留为历史快照。

## 1. 定位与边界

协议适用于原生 RuntimeTool、场景 Agent 自定义工具和 MCP 适配。它扩展现有 operation outcome、ResultRef 与工具事件，不替换现有 Result Repository，不新增 Result ID、数据库表、句柄注册表或重试预算。

所有工具继续具有最小调用/操作状态。只有需要声明内容完整性、继续操作或稳定跨步骤消费的工具才提供输出声明。工具大小本身不是分类依据。

| 工具行为 | 接入要求 |
| --- | --- |
| 一次性 inline 值、心跳、小型状态查询 | 保留最小 operation outcome；不要求完整内容回执 |
| 查询、搜索、发现候选、准备执行上下文 | 如存在部分返回、继续选择或可复用证据，声明内容范围及后续动作 |
| 文件/Result 读取、分页 | 明确当前选择范围与完整性，提供精确续读调用；观察原 Result 不创建新身份 |
| 计算、解析、导出、产物生成 | 操作结果与已有证据/产物协议并存，领域依赖仍由原有工具执行校验 |
| 异步操作、阻塞、需要修正的失败 | 分别声明 continuation.state 与 error；进程/外部任务状态不等于 Run 状态 |
| 有副作用的工具 | 成功声明不改变 effect/replaySafe/幂等契约，不触发自动重试 |

scenario、catalog revision、SQL 合同、业务指标和数据源选择不属于通用字段。应用可在 namespaced extensions 中携带；内核不解释它们，也不从中授予权限或认定业务正确。

## 2. 两个角色，同一条输出链

```text
工具原始 payload + toolOutput（生产者声明，可选）
  → 现有 Runtime Action 提交原始 Result
  → 内核分类 operation outcome、绑定真实 ResultRef
  → toolReceipt（同一调用/Result 的运行时视图）
  → 事件 / 工具证据 / 模型投影 / 恢复重建
```

`toolOutput` 描述生产者知道的语义。`toolReceipt` 描述内核实际知道的调用状态、操作分类、已提交 Result 身份和同一声明。它们不是两个结果对象或两套存储：完整 payload 仍只存于原 Action 的 Result，receipt 没有独立 ID、TTL 或授权生命周期。

调用/操作最小契约沿用 `invocationStatus=completed|failed|rejected` 与 `operationStatus=succeeded|failed|unknown`。不新增一个将这些维度混在一起的 status 枚举。

## 3. 生产者规范

在现有 payload 上增加可选的 `toolOutput`，原字段路径保持不变：

```ts
return {
  rows,
  toolOutput: defineToolOutput({
    operation: { status: "succeeded" },
    content: {
      completeness: "partial",
      scope: { selection: "candidate-page", revision: "immutable-source-version" },
    },
    continuation: {
      state: "ready",
      actions: [{ name: "discover", arguments: { cursor: "exact-opaque-cursor" } }],
    },
    extensions: { "example/query/v1": { domainBinding: "opaque" } },
  }),
};
```

外部应用从 `@zhujun/agentloop` 导入 `defineToolOutput` 与 `ToolOutput`。不使用 TypeScript 的服务器也可直接构造相同 JSON；`inspectToolOutput` 是同一权威运行时校验器。

| 字段 | 规范 |
| --- | --- |
| schema | 必须为 `agentloop.toolOutput/v1` |
| operation.status | 必填；沿用 succeeded、failed、unknown |
| content.completeness | 可选；complete、partial、unknown。仅说明 scope 指定的生产者内容，不证明模型已消费、整个数据源完整或业务目标完成 |
| content.scope | 可选 JSON 对象；范围由生产者明确描述，内核只保留，不推断领域含义 |
| continuation.state | ready、pending、blocked；与操作成功/失败独立 |
| continuation.actions | 最多 16 个 `{name, arguments}`；动作必须是完整、可复制的工具调用输入，不截断 opaque ID，不省略必要绑定 |
| error | code、message、retry；retry 为 never、after_correction、same_request、unknown。它是生产者建议，不授权内核自动重试。声明 succeeded 时不能同时声明 error |
| extensions | key 为 `namespace/name/vN`，例如 `data-agent/query/v1`；所有值必须是 JSON |

声明最大 16,000 个 UTF-16 code unit（即 JavaScript string.length），限制的是控制元数据，不限制原始证据 payload。超限、未知版本、非法字段、非 JSON 值或错误动作形状会生成 `protocolStatus=invalid` 和 `protocolError`。原始 Result 保留；独立执行事实仍决定 operation，缺少独立事实则为 unknown。协议错误不等于原操作失败；不截断身份、不猜测修复。

只读取顶层保留字段 `toolOutput`；不扫描数据行、任意嵌套 JSON、stdout 或自然语言。旧业务 schema 不因名为 status/isError/complete 的普通数据字段而成为内核协议。

## 4. 内核 receipt

```ts
{
  schema: "agentloop.toolReceipt/v1",
  invocation: { toolCallId, toolName, status: "completed" },
  operation: { status: "succeeded" },
  result: { ref: existingRuntimeResultRef, sha256, characters }, // 有真实提交才存在
  output: validatedToolOutput,                                // 显式声明才存在
}
```

`result.ref` 沿用 `agentloop.resultRef/v1`；SHA/长度来自与现有 Result 相同的序列化内容。生产者输出中同名的 resultRef/toolReceipt 无权建立内核身份。没有 Action tracker 或没有提交 Result 时不补造引用。

`resultReadDiagnostic` 可选，直接复用既有 `agentloop.resultReadDiagnostic/v1` 的安全白名单投影及 suggestedRead；不创建第二套读取诊断。`protocolError` 记录有界的声明校验错误路径，不复制任意异常/凭据。

`protocolStatus=legacy|valid|invalid` 与 operation 独立；`statusConflicts` 显式保留生产者/事件与执行事实的冲突。可选 `execution` 只携带已有 Action 的 actionId、attempt、fence、effectState 和 replayPolicy，不创建新执行身份。旧宿主可以不提供；外部工具不能从 payload 自行授予这些事实。

状态优先级：MCP `isError=true`、命令失败及显式声明失败不能被成功声明覆盖。非法声明单独记录；已知命令成功不因声明错误变成失败，没有独立操作事实时保持 unknown。普通 legacy 工具正常返回仍保留原有成功分类；旧历史缺少状态及可证明的结果时，恢复与当前证据统一为 unknown。正常返回不证明内容完整或用户任务完成。

Action 的 succeeded 表示该执行封装已正常关闭；对工具调用，操作结果另存在原 Action metadata.toolOperationOutcome 中。unknown 保持 effectState=unknown，不因 Action 关闭变成 applied；原授权可以读取该 Result，但正式恢复成功输入不得仅凭 Action.succeeded 放行明确 unknown 的操作。

Receipt 不证明：数据授权、观测身份可信、获得新事实、读取覆盖完整、产物已登记、评估通过或用户任务完成。这些继续由 grant、observation、已有 coverage、artifact registration、Assessment 和 Terminal Committer 各自负责。每次新 receipt 也不天然构成进展。

## 5. MCP 适配

普通 MCP 无需修改。`content`、`structuredContent`、`isError` 继续按既有 `agentloop.mcpToolResult/v1` 进入 Result Store，具备最小 operation outcome；没有显式声明时不推断 complete=true 或自动生成业务后续动作。

遵循本规范的 MCP 通过 `structuredContent.toolOutput` 提供声明，适配器将它提升为内核声明入口。不能从 text block 猜协议，也不要求 MCP 服务理解 Runtime Result ID。

MCP continuation 使用服务器原生 tool name。Host 依据本次 tools/list 与 allow/block filter 的实际结果映射成 `mcp_<server>_<tool>`。只映射该服务器已暴露名称，不能跳到其他服务器、内核命令工具或未暴露工具。找不到目标时显式形成非法声明；当前调用的原始结果仍保留。

动作即使成功映射，也只证明名称属于暴露目录，不证明参数已经通过目标 schema、资源仍有效或当前 grant 已授权。模型再次调用时仍走当前 ToolRegistry、Skill/用户授权、schema、preflight、effect 与现有参数绑定检查。协议不会自动执行 continuation，也不会按照 server 的 retry 建议重放副作用。ready/pending/blocked 是生产者对建议入口的描述；pending 本身不安装轮询、回调或持久 Run 等待机制。

原 MCP structuredContent、text、资源块、metadata 和既有 evidenceReceipt 均继续保存；模型投影只按既有规则移除精确重复编码。原始 raw 中的生产者动作名不改，规范 receipt 中的动作使用 Host 暴露名。

## 6. Result 读取、完整性与容量

read_result 是首个内置接入工具：保留 `sourceResultRef/source/version/view/pointer/value/content/nextRead`，增加声明；声明的 continuation 来自同一 nextRead 构造，不维护第二份分页事实。

完整性针对所选 pointer 或文本选择：起点为零且没有后续窗口时，才能声明该选择完整；尾页的 offset 非零，即使 nextRead=null 仍是 partial。多个窗口是否合并覆盖全部内容继续由既有读取 coverage 负责。读完一个子节点不证明父节点或用户任务完整。

scope 缺失时 complete 仅描述本次返回 payload，不默认扩大为整个来源。不同工具的 opaque scope 不能由内核自动比较。read_result 的 scope 明确包含源 Result、view、version、pointer（适用时）及窗口单位、offset、returned；内容范围、模型投影是否省略、累计读取覆盖分别消费。

读取仍使用原授权 Result；`publishesRuntimeResult=false` 保留，读取不产生第二个 Result 身份。历史视图、非零 offset、SHA/version 与 pointer 命名空间继续遵守既有规则。

有限 read admission 必须计算 observation 和 toolReceipt 加入后的实际模型内容；不能先按裸值准入再追加超预算元数据。大结果的原始 payload 保留，模型省略通过既有 omission marker 与 ResultRef 继续读取。生产者 completeness 与模型本轮看到的投影大小不得混淆。

## 7. 持久化、历史和 Prompt

- 原始 Result 仍由 RuntimeActionRepository / RuntimeResultRepository 持有；无表迁移。
- tool.result_committed、tool.completed 可携带 toolReceipt；tool.completed.result 仍保存原始 payload，不将模型投影写回源数据。
- AgentLoopToolEvidence 与 ModelMessage 增加可选 toolReceipt 元数据。
- 当前证据从同一已提交事件派生时保留 receipt；即使 observation 只选择数据值，也不会把控制元数据一并丢掉。沿用原有证据预算与历史释放，过期或已释放的回执不永久驻留。
- 新协议模型投影显示规范 receipt。压缩/裁剪可省略数据正文，但保留已选原生调用/结果交换中的 receipt 身份、错误和后续动作；历史释放仍允许移除整个交换，不将 receipt 永久钉在上下文。
- 恢复从同一原始事件、ResultRef 和声明重建；旧事件无新字段时仍可读，不补造生产者完整性。错误读取诊断沿既有安全投影恢复，不丢给模型。
- 现场调用先检查批次身份；流式 ready 与最终响应身份冲突必须停止，不能覆盖已执行调用。工具结果按身份归并，原始/规范化参数分别保留原有语义。
- Result 已提交之后的投影/事件交接错误停止当前 loop，不生成假的执行失败并继续模型。在同一 owner/Run/Plan/Step 下，从原 Action 与校验 SHA 的已提交 Result 补齐缺失事件；不重跑工具、不产生新 Result。尚有未知调用时仍按既有恢复权限处理，不自动标为安全。
- 历史状态由共享的 tool-event-outcome 解释。负向执行事实不能被旧成功标记覆盖；同一旧事件在 receipt、工具证据和当前证据中保持一致。流式未形成整轮 checkpoint 的已提交调用也走同一解释。
- legacy 工具的既有正文格式保持；最小状态仍在原事件和 executionOutcome 中。新协议不要求一次性改完全部工具。
- 固定 system/Skill、Prompt 布局、工具 schema 顺序和默认策略不变。新增信息位于已有动态工具消息，估算与实际发送共用同一投影；不把动态 receipt 加到稳定前缀之前。

## 8. 与现有协议的关系

| 现有协议/能力 | 本次关系 |
| --- | --- |
| ToolOperationOutcome | 继续作为操作分类权威，新增显式声明/非法声明原因 |
| agentloop.mcpToolResult/v1 | 保留来源封装与 raw；声明适配入口 |
| toolEvidenceReceipt/sourceSummary/artifactReceipt | 保留各自证据/产物语义，不因通用 receipt 而提升信任或改写字段 |
| agentloop.resultRef/v1 / Result Repository | 唯一 Runtime 结果身份和存储 |
| resultReadDiagnostic/v1 | 原诊断原样安全投影到 receipt；不重建读取协议 |
| runtimeObservation / execution failure guard | 继续独立证明观察与无进展；receipt ID 或状态变化不作为新事实 |
| 应用内部 handle | 由原应用工具验证，可携带在调用参数或 domain extension；不能自动转成 Runtime ResultRef |

## 9. 首期落地与应用迁移

本次先落地公共类型/构造器/校验器、内核 outcome 分类、运行事件/证据、模型投影、历史恢复、MCP structuredContent 适配、read_result 和容量计数。原生应用无需改动即可继续运行；显式采用新协议的工具逐项接入。

data-agent 下一阶段由自身迁移 discover/prepare/execute/inspect/compute/export：输出声明与现有领域回执同源生成；scenario 与语义绑定留在 `data-agent/query/v1` 或原领域 payload。既有 resultHandles、业务授权和 SHA 校验继续由应用处理；不在 AgentLoop 新建同类注册表。接入时先验证旧回执字段等价性，再验证真实消费、压缩恢复与交付，不能只测协议对象构造。

未来其他内置工具按实际跨步骤消费需要采用本协议，不将所有 ping、简单 mutation 或 inline 工具强制 materialize。协议 v1 新字段保持可选；新增状态语义、删除字段或改变角色/布局需要新版本及消费者验证。

## 10. 验收原则

协议回归必须穿过真实 ToolRegistry、runAgentLoop、Runtime Action 和 Result Repository：原始内容/SHA 一致；MCP/原生输出行为相同；分页不新增 Result；恢复和模型投影保留精确动作；非法/越权动作不获得执行权限；partial/unknown 不被推断成业务完成。

Prompt 验证包含 stable-prefix-v1/history-prefix-v1、Chat Completions/Responses 实际发送、代理协商与 Local 配置重开。应用构建与内核测试只证明对应契约；真实供应商完整业务 Run、业务答案和生产发布分别记录，不以状态 completed 或健康检查替代。

本轮实测结果与剩余验证边界见 [实施结果](tool-output-protocol-results-20261208.md)。
