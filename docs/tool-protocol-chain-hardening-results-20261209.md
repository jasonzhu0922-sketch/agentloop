# 工具协议执行链路补强与验证

2026-12-09。依据 [执行链路盘点](tool-protocol-execution-chain-audit-20261208.md)，按身份/提交交接、状态解释、内容与续接三个阶段实施。五项已复现断点已有源码修复和回归。仍使用现有 Action、Result Repository、事件、恢复状态和失败预算；没有新增结果数据库、句柄注册表或领域语义。

## 1. 第一步：先固定调用与已提交结果

### F01 / G04：调用身份与批次归并

新增内部 `runtime/tool-call-protocol.ts`，在调度前校验非空 ID/名称、批次 ID 唯一性。普通批次重复身份不会启动工具。流式 ready 是精确快照；ready 重复可去重，但同 ID 的工具名或参数发生变化会显式拒绝。最终响应不得覆盖或丢弃已经提前执行的调用。

SDK 重复表达完全相同的调用可以合并；同 ID 的冲突不能被 Map 静默覆盖。普通/流式复用同一检查。晚执行结果由原先依赖 lateIndex 的取回方式改为 ID 归并；未知、缺失、重复或名称不符均拒绝，最终顺序仍按原始调用顺序。Runtime 的合法参数规范化继续保留，不把原始输入与规范化后参数差异误判为身份冲突。

本次不承诺跨所有历史请求的全局 callId 去重或外部 exactly-once；逻辑调用/已提交结果仍以原 Run/Plan/Step/Action 身份和授权作用域解释。

### F04：执行成功后，交接失败不能变成新的执行失败

`agent-loop.ts` 区分工具尚未返回与工具已返回后的错误。后者抛出明确的 `tool_result_handoff_failed`，保留已经存在的 ResultRef，停止当前 loop。不会追加假的 `tool.failed` 并继续下一轮模型。

新增内部 `runtime/tool-result-handoff.ts`，从当前 owner/Run/Plan/Step 的原 Result Repository 与原 Action 中核实：

- Result 是 committed 工具结果，producer 与 Action、scope、toolCallId、toolName 对应；
- Action 已正常关闭且持有同一 ResultRef；
- 原始 payload SHA 一致；
- 原调用已经持久化，身份没有冲突；
- 目标 tool.completed 尚未存在，且当前事件仍属于该源叶。

满足时只补齐缺失的 tool.completed 事件，保留原 payload、ResultRef 和 Action 事实。不重新执行工具、不产生新 Result，不扫描工作区。已完成交接重复运行不再补事件；缺少来源 Action、跨 Run、来源不一致或 SHA 错误不会被当作可恢复证据。

RunService 的初次执行与恢复执行入口接入该边界；交接恢复后进入原有 recovery review。如果整段没有未完成调用，继续使用原结果是 safe；仍有未知调用时不据此授权安全重放。自定义直接 runAgentLoop 调用者若没有持久 Action/Result，只能得到明确停止和已有错误信息，不能补造持久恢复能力。

回归穿过真实内存 Action/Result 仓库、事件 sink 故障、RunService 恢复方法、事件重建与再次 runAgentLoop：执行一次，保存一个 Result，恢复原引用并直接消费，没有第二次工具执行。RunService 恢复方法的故障验证采用注入的 ledger/sink；不冒充生产存储真实宕机试验。

## 2. 第二步：统一状态事实与优先级

### F02：操作结果与协议有效性分离

非法声明不再统一归为 operation failed。独立的命令退出码/MCP 错误继续决定实际操作结果；只有无独立执行事实时保持 unknown。receipt 新增可选 `protocolStatus=legacy|valid|invalid` 与已有 protocolError，明确说明声明是否可消费。

例如 exitCode=0 加非法声明仍为已知命令成功，但 protocol invalid；非法声明且没有独立操作结果为 unknown。不会依据元数据错误暗示已生成的文件、已发送的操作或其他副作用没有发生。

### F03：Action 关闭与操作确定性分开保存

沿现有 Action metadata 保存 `toolOperationOutcome`。Action.succeeded 保留原来的正常关闭状态，不增加数据库状态或表迁移；但 operation unknown 时 effectState 也为 unknown，不再默认 applied。现场 receipt 与持久记录使用相同的效果映射。

可选 receipt.execution 来自既有 Action，包含 actionId/attempt/fence/effectState/replayPolicy；生产者 payload 不能自建这些权威。读取容量准入也计算该元数据，避免裸值准入后追加回执超预算。

补查了现有成功消费入口：unknown Result 在原授权内仍可读取，正式恢复输入授权不能仅凭 Action.succeeded 将明确 unknown 的操作当作成功。旧 Action 无新 metadata 时沿用原兼容规则，不批量改写历史。

### F05：现场、当前证据与恢复使用同一解释

新增内部 `runtime/tool-event-outcome.ts`，统一解释已提交事件并生成 receipt。`committed-decision-records`、完整 assistant 恢复、流式孤立调用恢复以及失败/拒绝恢复使用这份规则；孤立调用不再漏掉 operation/invocation 事实。

| 输入事实 | 统一含义 |
| --- | --- |
| 现场 legacy 工具正常返回 | 保留原有 succeeded 分类；不证明内容/业务完整 |
| 旧 completed 事件缺少状态和可证明的操作结果 | 调用 completed，操作 unknown；receipt、工具证据、当前记录一致 |
| 已记录 operation unknown | 保留 unknown，不升级为成功 |
| 非零退出码或 MCP isError 与旧 succeeded 冲突 | 保留失败，记录 statusConflicts |
| 原 payload 退出码与事件重复字段冲突 | 保留真实 payload 退出事实，显式记录冲突，不把事件的零值覆盖非零值 |
| 协议声明错误 | 单独 protocol invalid；不覆盖独立操作结果 |

这里“现场正常返回”与“旧历史没有保存结果状态”的知识不同，允许得出不同确定性；对同一份已保存事件的解释必须一致。没有以当前版本的默认成功规则替旧记录补造成功证据。

## 3. 第三步：明确内容、续接与模型消费

read_result 的 content.scope 在现有 resultId/view/version/pointer 基础上，增加 window.unit/offset/returned。起点非零的尾页仍是 partial；模型读完一个子选择不代表父结果或业务任务完成。

没有 scope 的 completeness 只描述本次 payload，不自动扩大到全来源。不同工具的 opaque 领域范围不由内核自动比较。源内容完整性、模型投影是否省略、累计读取 coverage 继续独立解释；不增加另一套读取状态库。

continuation.ready/pending/blocked 明确为生产者建议。它不会自动执行工具、扩大 grant、安装异步轮询或决定 Run 完成。形状合法与 MCP 名称映射成功不代表目标参数/资源/授权已通过；实际调用继续执行 ToolRegistry 和原工具校验。

真实 ContextAssembler compaction 回归验证：历史确实压缩，保留的当前 receipt、partial 事实和精确 continuation 不变，原始证据字符串不被改写。既有两布局和两协议 wire 测试继续覆盖模型编码、动态尾部、读取诊断与 Result 身份。

## 4. 验证结果

各组有重叠，不相加成独立覆盖率。日志与源码快照见 `docs/verification/tool-protocol-chain-hardening-20261209/`。

| 检查 | 结果 | 解释 |
| --- | --- | --- |
| 新链路专项 + 原协议专项 | 21/21 通过 | 11 项链路测试 + 10 项原协议测试；含前述故障、状态对照、真实 compaction、两协议 wire |
| 最终定向内核回归 | 132 项，130 通过、2 失败 | 两项 Step Result 发布测试在基线也失败；未放宽断言 |
| 宽内核回归 | 392 项，376 通过、16 失败 | 修改前范围快照对照为 371 项、355 通过、16 失败，失败名称集合相同；候选多 21 项专项 |
| Kernel 构建 | 通过 | 最终源码构建 |
| Local Runtime / Desktop 构建 | 均通过 | 不等于打包应用或真实用户业务验收 |
| Local 设置重开 / MCP OAuth / Desktop MCP UI / Prompt 代理 | 42/42 通过 | 本机 HTTP 契约、授权和配置路径；未使用线上服务 |
| Multi Runtime 严格类型检查 | 失败，28 条 | 忽略源码行号漂移后，与前次保存的 28 条诊断一致；未宣称整体兼容通过 |
| data-agent 候选类型检查 | 通过 | 独立临时 tsconfig 映射候选声明；不改消费者依赖 |
| data-agent 相同 Python 的原安装包/候选对照 | 均为 26/26 通过 | 当前新协议生产者、MCP/Result/恢复/计算/导出/登记、配置重开；XLSX 经 openpyxl 独立读回核对 |

宽回归保留的 16 项失败分组：agent-loop 中 8 项既有断言/流程失败；recovery-transcript 中 5 项旧消息形状断言；models 中 1 项 Responses 流超时时序测试；runtime-result-contract 中 2 项 Step Result 发布测试。基线/候选失败名称相同，不代表所有错误细节相同，也不是全套通过。流超时项受到并行测试时序影响，本轮没有据此改变超时策略。

data-agent 当前工作区已由其他任务增加新协议适配，本轮只验证它的现状，不修改其源码、安装包或服务。初次默认测试 Python 缺 openpyxl，SharedPython 集成也因环境失败；改用机器已安装且依赖齐全的 `/Users/zhujun/.pyenv/versions/3.12.8/bin/python3` 后，两组相同测试全部通过。没有临时安装依赖、跳过 XLSX 验证或删除失败断言。

## 5. 兼容性与剩余边界

- 新增 receipt 字段和宿主 execution context 均可选；旧工具输出、参数、原 payload 路径、ResultRef 和授权模型保留。
- 非法声明的 operation 分类由 failed 改为独立协议有效性加真实操作结果。这是对首期不当合并语义的修正，应用应按 protocolStatus/protocolError 识别声明错误，不能再依赖它表示原操作未执行。
- Action 正常关闭与 operation success 明确区分；原读取可用性保留，成功恢复输入对明确 unknown 更保守。
- 不涉及 scenario、业务表名、SQL 公式或 data-agent 专属字段；领域数据仍归应用。
- 固定系统规则、Skill 正文、Prompt 布局默认值、供应商参数和工具目录排序未变。动态 receipt/错误增加的是有限事实；不能据此声称 cache hit 或 token 收益。
- 没有新增自动重试、异步等待引擎、跨所有请求的全局调用去重或 exactly-once 保证。continuation 保持建议语义。
- 仍需生产级存储/进程崩溃故障注入、真实供应商完整业务 Run、HR/Report 业务流程、已打包 Desktop 和线上 Multi Runtime 验收。受控模型与合成源验证不能代替业务语义验收。
- 全量 suite 未运行；上述保留失败未在本任务修理。没有安装候选到下游、重启服务、提交、推送或发布。

本次验证只证明列明的执行/交接/状态/内容协议边界，不宣称所有下游业务已经顺畅。已确认五个断点的前后探针与回归可逐项复验，后续扩展应继续遵守同一权威来源和转换规则。
