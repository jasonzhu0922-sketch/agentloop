# 工具协议执行链路盘点

2026-12-08。按用户要求先盘清执行链路、协议事实和问题点，本轮不修改生产源码、不安装依赖、不重启服务。沿用 root-cause-engineering 的边界分析：检查事实首次在哪里失真，不以增加字段或局部测试通过代替全链路一致性。

本轮结论：现有 Action/Result 存储与新输出声明已经连接，但还没有形成现场执行、持久化、loop 判断、当前证据和恢复共同遵守的完整语义契约。问题不止缺字段；同一事实已有不同解释，部分协议检查发生在工具实际执行之后。

本文保留修复前盘点。后续按此顺序实施的修复与验证见 [2026-12-09 补强结果](tool-protocol-chain-hardening-results-20261209.md)，原探针结果仍保留，不覆盖前态。

## 1. 范围、证据与标记

- **复现确认**：离线探针实际执行了对应路径，输出见 `docs/verification/tool-protocol-chain-audit-20261208/probe-results.json`。
- **源码确认**：可以从实际调用链确定行为，但本轮未构造该路径的端到端故障。
- **规范缺口**：有字段或局部机制，缺少统一权威、转换或消费规则；不等于已发生业务故障。
- **待验证**：需要后续有针对性的故障注入或消费者验收，不当成已确认缺陷。

探针使用当前源码、注入模型/工具和内存 SQLite。无供应商请求、业务 SQL、外部 MCP、文件副作用或线上服务操作。探针中的 `query` 是本地合成工具名，不具有 data-agent 查询语义。重复调用和提交故障结论仅证明所覆盖的公共 runAgentLoop/Action 接入路径，不冒充所有适配器或生产 Run 复现。

复验：

```sh
node docs/verification/tool-protocol-chain-audit-20261208/probe.mjs
```

## 2. 实际执行时序

普通响应路径：

```text
ModelAdapter.complete
  → ModelResponse（toolCalls / finishReason / reasoning）
  → assistant.committed
  → ToolRegistry prepare / grant / schema / preflight
  → 有界调度器
  → tool.effect_pending / tool.dispatched
  → RuntimeActionRepository.dispatch
  → RuntimeTool.execute（MCP 在此适配原始返回）
  → classifyToolOperationOutcome（Action 提交前）
  → createRuntimeResult / Action + Result 原子提交
  → classifyToolOperationOutcome（loop 再分类）
  → createToolReceipt
  → tool.result_committed / tool.completed
  → 批次归并 / 失败与进展观察 / 工具证据
  → ModelMessage / 当前证据 / ContextAssembler
  → Provider 编码与下一轮模型
  → candidate / Assessment / Step 与 Run 交付提交
```

流式路径需要独立看待：

```text
tool_call_ready
  → assistant.tool_call.committed
  → 同一准备/调度/Action 路径（允许提前执行时）
  → tool 结果可能先于整个 assistant.committed
  → 完整响应或允许的中断恢复
  → earlyOutcomes + 尚未执行调用归并
```

因此，“必须整个 assistant.committed 之后才允许任何工具执行”并不是当前契约。真正需要保证的是：每个实际执行的调用有精确持久化身份，后续整批响应不能覆盖、改名或丢弃它；恢复必须理解单调用与整批两种检查点。

恢复是另一条解释路径：

```text
原 Action / Result / 工具事件
  → reconstructRecoveryTranscript
  → messages / toolEvidence
  → committedDecisionRecords / CurrentEvidence
  → ContextAssembler / 下一轮模型与评估
```

目前它并非简单读取现场生成的同一解释，而是在多个模块重新推导状态与 receipt。

## 3. 沿链路逐段盘点

### A. 模型响应 → 调用登记

入口：`runtime/models.ts:320`、`runtime/agent-loop.ts:3905`。

已有契约：保留 toolCallId、name、arguments；流式 ready 单调用先持久化，再调度。候选控制工具有禁止提前执行的独立边界。

**F01：调用身份检查没有统一前置（复现确认，P0）。** 通过公共 runAgentLoop 注入同一批两个相同 callId、不同参数，工具实际执行 2 次、tool.completed 记录 2 次，之后在准备下一轮上下文时抛 MODEL_ERROR。说明拦截发生在副作用边界之后。这个样本没有发出第二次模型请求，但也没有阻止重复身份下的执行。

默认模型适配器另有不同处理：非流式 decode 使用 Map 按 ID 去重；流式 ready 也使用 ID 集合去重（源码确认）。SDK 重复表示同一调用可以需要去重，但“完全相同重复”和“同 ID 不同工具/参数冲突”不能不加区分。默认适配器上冲突重复如何处理仍需单独 wire 级复现。

需要盘清：ID 唯一性的有效作用域；同响应重复与协议重传的区别；流式 ready 与最终快照不一致时以什么为准。优先复用已有 request/checkpoint/Action 标识，不新增平行身份库。

### B. 调用登记 → 准备与授权

入口：`tools/tool-registry.ts`、agent-loop 的 prepareForModelStep / executePrepared。

已有契约：工具查找、schema、grant、Skill 激活、preflight 和执行前复核；准备拒绝与实际执行失败有不同 failurePhase。部分 prepare 拒绝不作为 Provider 原生交换重放，而以既有中性拒绝证据反馈。

**G01：拒绝回执表达尚未完全收敛（规范缺口）。** executionReceipt、invocationDiagnostic、resultReadDiagnostic 与 toolReceipt 分别覆盖执行前拒绝、读取失败等边界。不能仅因为都叫 receipt 就合并；需要明确它们与最小 invocation/operation 事实的对应、优先级及旧版本映射。

本轮未发现授权因新 receipt 被绕过。后续必须保留未执行证明与副作用未知的区别，以及 prepare 拒绝时原生调用/结果配对的现有兼容规则。

### C. 调度 → 工具执行与 Action

入口：`runtime/agent-loop.ts:4197` 附近；`runtime/runtime-action-repository.ts:103`。

已有契约：有界并发、exclusive 屏障、持久 Action、deadline/lease/fence/replayPolicy，Result 不建立第二个存储。工具事件的 dispatched 与持久 Action.dispatch 是两个相邻边界，顺序不是同一事务。

**G02：运行时执行事实与模型回执缺少完整映射（规范缺口）。** Action 有 attempt、fence、effectState、replayPolicy，但最小 toolReceipt 没有说明这些事实如何影响调用恢复和模型重试理解。无需复制所有 Action 字段；应先确认哪些事实影响推进、哪些只需在内部保留。

待验证：提前 dispatch 通知已发但 Action 尚未建立；取消或 lease 丢失；不同流式调用的 ready 顺序；下游外部状态查询和幂等键支持。未把通知先于持久 Action 直接判为重复执行缺陷。

### D. 工具返回 → MCP/原生输出适配

入口：`mcp/mcp-loader.ts:326`、`runtime/tool-output-protocol.ts:63`。

已有契约：MCP raw/content/structuredContent 保留；只提升 structuredContent.toolOutput；显式 continuation 映射同服务器已暴露工具名。普通 MCP 不强制采用新声明。原生对象顶层 toolOutput 由同一校验器处理。

**G03：生产者与 Runtime 的能力边界仍需写清（规范缺口）。** 当前只接受规范形状，不验证动作参数是否满足目标 schema、资源是否有效或当下是否已授权；这些仍在实际调用时校验。这是可行的职责分工，但不能把形状合法描述成“已经验证可执行”。

跨 MCP→文件读取/产物登记的 next_read 仍走原协议，不应把现有同服务器限制当作工具缺失然后新增转发器。需要统一说明多个导航入口的范围与选择依据。

### E. 输出适配 → 状态解释

入口：`runtime/tool-operation-outcome.ts:20`。

已有契约：调用 completed 与操作 succeeded 分开；MCP isError 与命令退出事实不会被生产者 succeeded 覆盖。

**F02：声明非法被解释成原操作失败（复现确认，P0/P1）。** 合成输出携带 `exported:true` 和非法版本声明，分类为 failed/invalid_tool_output，Action 也关闭为 failed/effect unknown；原 Result 仍存在。本探针不证明真实导出已发生，但证明仅元数据非法即可改变操作/Action 状态。

需要明确区分：调用执行事实、操作结果、声明有效性与证据是否足以使用。不能用回执形状错误自动推断业务操作没发生，也不能在错误后丢掉原结果。

### F. 状态解释 → Action/Result 提交

入口：`runtime/run-service.ts:4624` 附近、`runtime/runtime-action-repository.ts:394`。

已有契约：Action 与原 Result 在同一事务提交，校验 producer 的 Action/run/plan/step 归属。Result 内容与 SHA 沿用同一序列化函数。

**F03：unknown 在 Action 层落成默认成功（复现确认，P0/P1）。** 生产者声明 operation unknown；操作分类仍为 unknown，但 resultFailureCode 只表达“失败码/无失败码”，于是 Action 写入 succeeded，effectState 默认为 applied。

Action 成功关闭可以只表示执行封装已返回，但必须在规范里定义清楚；当前的 effectState 具有外部效果知识语义，不能仅由“没有失败码”推出。此处确认的是跨层状态组合和解释缺口，不把 unknown 一律要求改为 Action.failed。

### G. 已提交 Result → tool 事件与回执

入口：`runtime/agent-loop.ts:4243`、`runtime/agent-loop.ts:630`。

已有契约：真实提交后生成 receipt，事件记录 resultRef、SHA/长度，原 payload 不被模型投影改写。

**F04：提交后错误落入执行失败通道（故障注入确认，P0）。** 在真实内存 Action/Result 已提交后，仅让 tool.completed 事件 sink 抛错一次：

- 工具实际执行 1 次，原 Result 已保存 1 份；
- tool.result_committed 表示 completed/succeeded，并带 ResultRef；
- 随后 tool.failed 表示 failed/unknown，失败回执没有 ResultRef；
- loop 进入第二次模型请求并可返回。

这是“操作已完成、事件交接失败”被捕获成“工具执行失败”。本样本覆盖公共 emit 接入路径；真实部署持久 sink 的故障仍需后续注入验证。当前不能据此宣称丢了原始 Result，它仍在；问题是提交后的真实身份与状态没有在失败反馈中保持。

### H. 批次归并 → loop 失败与进展判断

入口：`runtime/agent-loop.ts:2500`、`runtime/context-assembler.ts:3226`。

已有契约：有序调度保证返回顺序；earlyOutcomes 按 ID，晚到结果按 lateIndex 取回，再按模型顺序放入消息。ContextAssembler 会拒绝未闭合/重复的原生交换。

**G04：缺少覆盖早执行/晚执行/拒绝结果的统一批次校验边界（源码确认的结构缺口）。** 目前晚执行归并依赖调度器顺序，不代表已经复现串线。已复现的身份重复 F01 说明仅靠后续消息校验不足。应在现有调度/归并边界明确检查归属、唯一性、数量和提交事实，而非再建另一套 batch 存储。

已有失败预算和 observation 进展机制保留。后续应核对失败原因、信号和超时事实到这些机制的传递；不能因为 receipt 新增或参数文本变化就认为取得新事实。

### I. 当前证据、压缩 → 下一轮模型

入口：`runtime/committed-decision-records.ts:63`、`runtime/current-evidence.ts:122`、`runtime/context-assembler.ts:861`。

已有契约：当前证据来自已提交事件，receipt 可以在 observation 仅选择数据值时保留；正文可省略，原 Result 不删除；固定前缀、原生角色、历史释放机制仍独立维护。

**G05：三种完整性需要更明确的统一消费规则（规范缺口）。** 生产者源内容范围、当前模型投影完整性、累计读取覆盖是三种事实。schema 中 content.scope 可选且是任意 JSON 对象，通用内核不能安全比较不同生产者的范围，也不能将 scope 缺失的 complete 当作全局完整。先定义未知和范围不可比较时的规则，不要求内核解析业务字段。

**G06：continuation 状态已传播但尚无完整推进语义（规范缺口）。** ready/pending/blocked 当前主要是输出信息；需要明确仅向模型提供选项，还是何时影响 Runtime 的等待/恢复。不能强制所有 pending 都阻断 Run，也不能反过来宣称异步等待已落地。是否支持自动轮询与可靠外部任务恢复要另行验证。

待验证：大回执在实际 compaction/历史释放后的驻留与预算、命令/Skill 路径如何采用声明、投影中的新旧导航冲突。既有 10 项专项并未穷尽这些条件。

### J. 事件重建 → 恢复与评估

入口：`runtime/recovery-transcript.ts:239`、`runtime/committed-decision-records.ts:63`、`planning/assessment-context-projection.ts:9`。

**F05：同一旧事件存在三种状态解释（复现确认，P0/P1）。** 对无新状态字段、只有普通 rows 的 tool.completed：

| 消费入口 | 解释 |
| --- | --- |
| 现场 classifier | succeeded |
| recovery 的 receipt.operation | succeeded |
| recovery 的 toolEvidence.operationStatus | 缺失 |
| committedDecisionRecords 的 executionOutcome.operationStatus | unknown |

不能简单把它们全改为 succeeded；应先决定旧记录缺字段时什么可推断、什么必须保守。规则要唯一，允许记录“旧数据未知”，但不能在同一上下文一处成功、一处未知且无说明。

恢复与当前证据会从 payload 和旧事件重新生成 receipt。后续需明确：持久事件中的已知事实优先级、事件与声明矛盾如何显式保留、旧版本是否能按当前解释器重新分类。仅复用构造器并不能保证各模块输入一致。

评估继续使用自己的证据投影与 Terminal Committer。此次未发现通用 receipt 直接取代评估。待验证的是：恢复/执行/评估是否对同一 unknown、部分输入、协议错误和已有结果采取一致解释，而不是把“模型 final”变成 Run.completed。

## 4. 问题之间的因果关系

```text
调用身份未前置校验 F01
    → 已执行后才发现原生协议不闭合

声明有效性与操作结果混合 F02
    → Action 对原操作的失败判断失真

unknown 被二值失败接口折叠 F03
    → 持久 Action 与 loop 的语义脱节

Result 提交与事件交接未区分 F04
    → 已知成功结果变为失败/未知反馈

多处自行推导旧事件 F05
    → 当前证据、恢复、模型/评估看见不同状态
```

这些是优先需要盘清并修复的边界。增加更多 receipt 字段不能自动解决；必须先定义各事实的权威与转换，再落到现有执行链上。

## 5. 逐步完善顺序

### 第一步：调用身份与提交交接（F01、F04、G04）

先确认“执行的是哪次调用”“已经提交了什么”。覆盖普通/流式、自定义适配器、准备拒绝和部分已完成批次。用反例证明身份冲突在再次产生效果前被处理，提交后失败不会反馈成重新执行业务的理由。

此步不先扩大 schema；不新建 Turn/Result/Receipt 仓库。沿用现有调用检查点、Action、Result 和事件，补足对应边界。

### 第二步：状态权威与统一解释（F02、F03、F05、G01、G02）

整理调用/操作/协议/副作用事实的真值表和旧数据兼容规则。由现有类型化事实生成一致判断，现场、提交、失败机制、当前证据、恢复不得各写一套默认值。将结果有效但协议元数据非法、成功提交但交接失败、超时但效果未知作为独立反例。

### 第三步：内容范围与下一步消费（G03、G05、G06）

在前两步稳定后统一“本轮看到了什么、尚缺什么、如何继续”。保留 producer scope 与模型投影/累计覆盖的区别；明确 continuation 是建议、已校验输入还是受支持的等待机制。所有动作仍受当前授权和原工具校验约束。

### 第四步：恢复、压缩、评估与消费者等价验证

同一案例在现场、提交后重开、压缩后、正式恢复和评估中比较身份/状态/范围/动作含义。再做 Local/Desktop/代理、data-agent 及受影响应用验证。真实模型完整业务 Run 单独验收，不由内核离线探针替代。

每一步先固定契约和失败样本，再实施窄范围修复与相关消费路径回归；前一步结果作为后一步的确定输入，避免同时改默认值、业务语义和 Prompt。

## 6. 本轮交付与边界

已完成：实际普通/流式/恢复链路定位，五项离线复现，六项规范/结构缺口分类，分阶段完善顺序，保存可重放探针与结果。

未实施：任何生产源码修复、协议版本变更、依赖更新、服务重启、发布或业务验收。既有新协议实现结果中的 10/10、183 项定向回归等历史结果只证明当时覆盖范围；本审计发现的是其中未覆盖的边界，不将旧通过结果当作完整协议一致性的证明。
