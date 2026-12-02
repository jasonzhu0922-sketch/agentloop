# Agentloop 内核执行失败熔断机制改造方案

> **项目**：https://github.com/jasonzhu0922-sketch/agentloop\
> **目标分支**：`main`\
> **审计基线**：`b879cfb143c024ae7d76d98b3254edd59e95f6c0`\
> **改造主题**：Execution Failure Circuit Breaker（执行失败熔断机制）\
> **文档用途**：可直接交给 Codex 执行的内核改造任务书\
> **重要说明**：本文件是实施规格，不代表代码已经修改、测试通过或部署生效。

------------------------------------------------------------------------

## 1. 改造任务

请在当前仓库中实施一套由 Runtime
控制的执行失败熔断机制。改造不是简单增加 Tool
调用次数限制，而是建立覆盖失败识别、重复检测、策略切换、执行熔断、成果审查和
Recovery 的完整执行治理机制。

请直接检查仓库并修改代码，不要只输出分析报告或伪代码。

### 1.1 故障背景

曾发生以下执行异常：

1.  用户提出一个实际可完成的问题。
2.  Agent 连续 10+ 次调用 `computer_run_command`。
3.  每次命令均返回 `exitCode=1`。
4.  Runtime 持续将失败结果反馈给模型。
5.  模型没有有效改变执行路径，持续重复命令。
6.  执行期间触发 4 轮上下文压缩。
7.  整个过程持续 6 分 06.7 秒，没有产生有效答案。
8.  用户人工点击"停止查询"，Run 才结束。
9.  对同一问题重新发起一次请求，正常完成，耗时 1 分 14 秒。

这暴露出的问题是：当前执行循环能够识别部分失败，但缺少针对普通命令执行失败的统一、强制、可持续的止损机制。

### 1.2 当前源码审计入口

重点检查以下文件及其调用链：

  -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  文件                                                               当前能力 / 需要关注的问题
  ------------------------------------------------------------------ ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  `packages/agentloop/src/runtime/agent-loop.ts`                     `toolEvidenceFromOutcome()`、`executionFeedbackDirective()`、`consecutivePrepareRejectionSteps`、`evaluateRuntimeToolProgress()`、`reviewStalledWork()`、`computationRewriteTurns`

  `packages/agentloop/src/runtime/tool-operation-outcome.ts`         已有命令操作结果分类，应复用，避免重复实现冲突语义

  `packages/agentloop/src/runtime/tool-progress-policy.ts`           当前 Step 证据、失败诊断和下一步动作推导

  `packages/agentloop/src/runtime/artifact-repair-progress.ts`       交付物修复进展检查；适用范围受交付策略约束

  `packages/agentloop/src/runtime/current-decision-view.ts`          当前 Gap、证据、交付物和候选就绪状态

  `packages/agentloop/src/runtime/step-lifecycle.ts`                 `StepReviewSnapshot`、`freezeStepReview()`、`executionStallBoundary()`

  `packages/agentloop/src/runtime/canonical-run-state.ts`            Canonical Gap、执行诊断及跨 Plan 修复状态

  `packages/agentloop/src/runtime/context-assembler.ts`              上下文压缩、Result 投影、受保护上下文

  `packages/agentloop/src/runtime/run-service.ts`                    `repairFailedExecution()`、Recovery 计划修订与恢复

  `packages/agentloop/src/runtime/execution-history-projection.ts`   历史失败折叠边界；当前主要针对已证明的只读失败
  -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

参数准备阶段已有连续三次相同拒绝的保护，但这不等于命令实际运行后返回非零退出码的失败熔断。`ArtifactRepairProgress`
已有第 6 轮警告、第 10 轮 Assessment
的局部机制，但它面向有交付物责任的场景，不能覆盖所有普通执行任务。

------------------------------------------------------------------------

## 2. 改造目标

建立统一的内部 `ExecutionFailureGuard`，必须达到以下目标：

1.  普通执行工具连续失败时能够自动识别。
2.  相同命令和相同失败原因不能无限重复。
3.  更换 ToolCall ID、脚本名称或命令参数不能轻易规避失败检测。
4.  不同失败阶段采用不同处理方式。
5.  实际执行失败后必须检查可能发生的副作用。
6.  只有真实进展才能重置相应失败预算。
7.  上下文压缩、模型重试和 Plan Revision 不能清空失败记录。
8.  熔断后 Runtime 自动接管控制权。
9.  已有文件、Result、证据和有效执行成果必须保留。
10. 不能因为熔断而将尚未完成的任务错误地判定为成功。
11. 普通任务和有交付物的任务都必须受到保护。
12. 用户主动取消时立即停止，不进入自动重试。

### 核心架构原则

继续使用现有：

`Goal → Plan → Action → Assessment → TerminalCommitter`

`ExecutionFailureGuard` 只负责执行治理，不负责业务正确性判断：

-   Assessment：负责语义验收。
-   Recovery：负责调整失败的执行方案。
-   TerminalCommitter：负责最终交付。
-   ExecutionFailureGuard：负责识别失败、限制无效重复、触发审查或恢复。

不得新建第二套 Agent Loop 或平行的任务状态系统。

------------------------------------------------------------------------

## 3. 总体执行流程

``` text
User Goal
    |
Plan Admission
    |
Agent Execution
    |
Tool Execution
    |
ToolOperationOutcome
    |
ExecutionFailureGuard
    |
判断是否有真实进展
    |
    +-- 正常：继续有限执行
    |
    +-- 重复失败：要求改变执行策略
    |
    +-- 熔断：停止当前失败执行路径
                    |
              StepReviewSnapshot
                    |
              Assessment / Diagnostic
                    |
                 Recovery
                    |
               Plan Revision
                    |
              Agent Execution
                    |
             TerminalCommitter
```

熔断只关闭当前无效执行路径，不自动关闭整个
Run。熔断后应尽可能利用已有成果进入审查；缺少可审查成果或存在执行契约冲突时，形成执行诊断并交给
Recovery。

------------------------------------------------------------------------

## 4. 新增模块：ExecutionFailureGuard

### 4.1 文件位置

新增：

`packages/agentloop/src/runtime/execution-failure-guard.ts`

该模块应尽量保持为纯业务逻辑模块：

-   不直接调用模型。
-   不执行命令。
-   不访问数据库。
-   不自行操作 Run 生命周期。
-   输入可信的 Runtime Tool 结果和当前决策视图，输出确定性的治理决策。

### 4.2 核心类型

以下为设计参考，实际类型需结合现有 `contracts.ts`、`CanonicalRunState`
和 `ToolOperationOutcome` 调整，避免复制已有状态。

``` typescript
type ExecutionCircuitState =
  | "closed"
  | "suspect"
  | "open"
  | "half_open";

type ExecutionFailureClass =
  | "nonzero_exit"
  | "timeout"
  | "terminated"
  | "spawn_error"
  | "execution_error"
  | "unknown";

type ExecutionGuardDecision =
  | "continue"
  | "require_strategy_change"
  | "block_repeated_operation"
  | "review_stalled_work"
  | "recover"
  | "stop";

interface ExecutionFailureSummary {
  gapId?: string;
  stepId?: string;

  state: ExecutionCircuitState;

  totalFailures: number;
  sameOperationFailures: number;
  sameFailureFamilyCount: number;

  successfulRecoveries: number;
  materialProgressCount: number;

  repeatedCommandCount: number;
  compactionCountSinceLastProgress: number;

  lastFailure?: {
    toolCallId: string;
    operationFingerprint: string;
    failureClass: ExecutionFailureClass;
    exitCode?: number | null;
    resultRef?: string;
  };

  failedToolCallIds: string[];
}

interface ExecutionGuardResult {
  decision: ExecutionGuardDecision;
  state: ExecutionCircuitState;
  reason: string;
  summary: ExecutionFailureSummary;
  requireStrategyChange: boolean;
  shouldReview: boolean;
  shouldRecover: boolean;
}
```

类型仅为起点。实施时优先复用现有
`AgentLoopToolEvidence`、`RuntimeEvent`、`FailedBoundary` 等契约。

### 4.3 命令指纹

建立稳定的 `operationFingerprint`，建议使用 SHA-256
对规范化后的执行身份计算：

``` typescript
{
  stepId,
  gapId,
  toolName,
  command,
  cwd,
  args,
  computationInputs,
  outputBindings
}
```

如果能取得输入文件版本、hash 或 Result 版本，应将其纳入指纹。

必须排除：

-   `toolCallId`
-   时间戳
-   模型生成的自然语言描述
-   非稳定执行日志
-   stdout/stderr 原始文本

保留两种身份：

**A. operationFingerprint**

用于识别相同命令、相同输入和相同输出目标的重复执行。

**B. failureFamilyFingerprint**

用于识别不同命令是否持续遭遇相同类型的失败。

例如：

``` text
python3 build.py  -> exitCode=1
python3 build.py  -> exitCode=1
node build.js     -> exitCode=1
python3 build-v2.py -> exitCode=1
```

这些调用可能有不同的 `operationFingerprint`，但可能属于相同失败族。

不能只使用错误文本相等判断失败族。优先使用结构化失败类型、退出状态、超时/信号信息、执行器错误类别；stderr
归一化只能作为辅助信号。

不得把完整命令参数、密钥、环境变量或原始 stderr
写入新的公开诊断事件。指纹使用哈希，原始参数继续由现有 Tool Arguments /
Result 存储机制管理。

------------------------------------------------------------------------

## 5. 失败识别与分类

必须区分以下情况。

### 5.1 参数准备失败

条件：

-   `failurePhase === "prepare"`
-   或 `invocationStatus === "rejected"`

处理：

-   继续复用现有 `repeated_prepare_rejection` 机制。
-   不计入实际命令执行失败。
-   不将未执行的命令标记为产生了副作用。

### 5.2 命令实际执行失败

包括：

-   `operationStatus === "failed"`
-   非零 `exitCode`
-   `timedOut === true`
-   执行进程异常终止

处理：

-   记录实际执行失败。
-   复用 `classifyToolOperationOutcome()`。
-   结合 executionReceipt、fileChanges 和 Result 检查副作用。

### 5.3 执行状态未知

包括：

-   `operationStatus === "unknown"`
-   `missing_exit_status`
-   无法确认命令是否真正执行

处理：

-   不得当作普通可安全重试的失败。
-   记录副作用不确定状态。
-   必要时进入执行诊断和 Recovery。
-   未确认之前不得盲目重放非幂等命令。

### 5.4 用户主动取消

用户点击停止查询，或者 AbortSignal 明确表示用户取消。

处理：

-   立即响应取消。
-   不增加失败次数。
-   不触发自动重试。
-   不将用户取消伪装成执行失败。

### 5.5 exitCode=1 的特殊注意事项

不能简单把所有 `exitCode=1` 都认定为致命错误。

例如 grep 没有匹配结果，可能属于正常业务结果。

第一次失败应允许模型读取 stdout/stderr
并解释结果。只有重复执行、相同失败指纹或同类错误持续出现，且没有真实进展时，才触发熔断。

不要改变现有 `ToolOperationOutcome` 的基本语义。

------------------------------------------------------------------------

## 6. 熔断阈值与状态机

所有阈值集中配置，不要散落在多个文件中。以下是建议初始值，实施时应结合现有
maxSteps、Plan 预算和 ArtifactRepairProgress 的语义进行校准。

### 6.1 相同命令指纹

-   第一次失败：允许分析和一次修复性重试。
-   第二次相同指纹失败：将该指纹标记为 quarantined，要求改变执行策略。
-   后续再次提交相同指纹：不得真正执行；产生 Runtime
    诊断，并进入成果审查或 Recovery。

阻断应发生在实际执行之前，不能通过反复制造 Tool prepare rejection
来代替熔断。

### 6.2 同类错误

同一 Gap 内采用以下策略（经用户确认）：

  失败次数   行为
  ---------- ------------------
  1          正常反馈
  2          提示失败原因
  3          要求改变执行策略
  4～5       保留策略变化提示，允许未被隔离的操作继续修复
  6          达到 Gap 总失败预算，触发成果审查或 Recovery

策略变化要求用于引导应用恢复，不作为执行前的语义审批条件。Runtime 不判断模型
是否“真正换了策略”，也不在第四次同类错误时提前硬失败；精确操作隔离和 Gap
总失败预算负责确定性限制。

### 6.3 当前 Gap 总失败次数

  失败次数   行为
  ---------- -----------------------------
  1～2       正常修复
  3          警告并检查执行策略
  4～5       提示改变策略，允许未被隔离的操作继续修复
  6          强制进入成果审查或 Recovery

计数应基于真实执行失败。一次模型响应中多个并行命令失败时，记录实际失败操作数量和模型轮次，避免将同一批次误认为多个独立修复轮次。

### 6.4 状态转换

-   `CLOSED`：正常执行。
-   `SUSPECT`：出现重复失败，需要改变执行策略。
-   `OPEN`：当前失败子目标触发熔断，停止当前失败执行路径并交还 Runtime。
-   `HALF_OPEN`：Recovery
    已改变执行前提、输入版本或实际执行方案，允许一次有限的新策略探测。

探测成功并取得有效进展后才能关闭熔断；探测失败则重新进入 OPEN。

实现注记：Runtime 不评估“策略是否真的改变”。`HALF_OPEN` 只由确定性状态机
进入：任何未被隔离的操作指纹都允许一次探测；只有可验证的进展才关闭熔断。
不得因为“模型没有证明换了策略”而阻断一次不同的操作。

OPEN 不代表整个 Run 必须失败。

------------------------------------------------------------------------

## 7. 真实进展判定

这是本次改造的核心。

以下行为本身不能认定为有效进展：

-   ToolCall ID 改变。
-   stderr 文本改变。
-   命令增加无意义参数。
-   更换脚本文件名。
-   写入另一个临时文件。
-   执行一次 exitCode=0 的无关命令。
-   重新压缩上下文。
-   重新生成相同内容的计划。

建议以下情况可以构成有效进展：

1.  当前 Gap 所需的新来源证据成功取得。
2.  当前 Gap 的缺失证据得到有效补充。
3.  失败命令在执行前提改变后成功完成。
4.  产生新的有效交付文件版本。
5.  当前交付目标成功绑定。
6.  当前文件版本取得新的有效验收结果。
7.  现有 Gap 被正式解决。
8.  用户提供改变执行条件的有效输入。

单纯的命令 `exitCode=0` 不足以自动证明任务取得进展。

实现注记：`computer_run_command` 的每次成功都带 `executionReceipt`，因此
receipt 本身不能作为进展证据。只有 `workspaceFileChanges.count > 0`、非空
`fileChanges`、`artifactReceipt` / `evidenceReceipt` 等证据，或按 Step policy
采纳的 evidence kind，才构成进展。无关的成功命令、改名脚本、无意义参数都
不得重置 Gap 失败预算。

必须结合：

-   失败命令身份
-   Result
-   executionReceipt
-   fileChanges
-   输入版本
-   当前 Gap
-   当前工作产品状态

判断是否真正恢复。

优先复用：

-   `artifact-repair-progress.ts`
-   `current-decision-view.ts`
-   `tool-progress-policy.ts`
-   `work-product-observations.ts`

不要重复实现一套与这些模块冲突的成果进展判定。

特别注意：已有 `ArtifactRepairProgress`
的成功恢复判定对命令参数、输入身份和执行回执有要求。应评估能否抽取共享的纯函数，而不是直接复制其逻辑。

------------------------------------------------------------------------

## 8. Runtime 集成

主要修改：

`packages/agentloop/src/runtime/agent-loop.ts`

### 8.1 Guard 生命周期

每个执行上下文初始化 Guard，但必须支持从持久化状态恢复。

不能每次模型请求或每次 `assemble()` 都创建一个空白统计器。

### 8.2 接入工具执行结果

推荐流程：

``` text
Tool Execution
    |
executePrepared
    |
ToolOutcome
    |
toolEvidenceFromOutcome
    |
提交 Tool Result
    |
ExecutionFailureGuard.observe()
    |
评估当前状态
    |
继续执行或者熔断
```

必须在真实执行结果提交之后统计。

不能在 Tool prepare 阶段提前增加实际执行失败计数。

如果一个响应包含多个工具调用，必须按 ToolCall
顺序处理结果，并确保同一批次的失败不会被重复统计。

### 8.3 下一次工具调用执行前检查

模型提出下一次 Tool 调用后，真正执行之前检查：

-   `operationFingerprint` 是否已经被隔离。
-   当前 Gap 是否已经 OPEN。
-   当前操作指纹是否与最近失败的操作不同（不评估策略语义）。
-   当前是否允许 HALF_OPEN 探测。
-   之前的副作用状态是否已经确认。

实现注记：`beforeExecute` 只做两类确定性判断：已隔离的精确指纹不得重复执行；
OPEN 状态下允许未被隔离的指纹进行一次 HALF_OPEN 探测。不会因“模型没有证明
换了策略”而拒绝一次不同的操作。

如果发现相同失败命令被重复提交：

-   不得再次执行副作用。
-   产生明确 Runtime 诊断。
-   不得仅仅把它作为普通 prepare rejection 继续交给模型循环。

必须保持现有授权边界。熔断只能进一步限制当前失败路径，不能扩大权限或改变
Tool Grant。

### 8.4 熔断后的统一出口

复用现有 `reviewStalledWork()`、`freezeStepReview()` 和
`executionStallBoundary()`。

**情况 A：存在可以审查的交付物**

调用现有 Assessment 入口。

让 Assessment 判断： - 现有成果是否足够。 - 哪些要求已经满足。 -
哪些要求尚未满足。 - 是否存在实际内容缺陷。

**情况 B：没有可审查的完整成果，或存在执行契约冲突**

形成 `execution_diagnostic`，生成准确的 `FailedBoundary`，交给现有
Recovery。

停滞或熔断形成的未完成边界正式使用 `STEP_NOT_COMPLETED`，供 Run owner 进入
Recovery；真正耗尽执行步数预算仍使用 `RUN_LIMIT_EXCEEDED`。错误码本身不表示
整个 Run 已失败，终态仍由既有 Runtime 决策和提交路径负责。只有确认终止后才
生成一次无工具的失败总结，并保留已提交结果和原始错误码。

**情况 C：副作用状态不确定**

先解决未确认副作用问题。不得直接重复执行可能已经产生外部效果的命令。

**情况 D：用户已经取消**

立即结束当前执行，不触发新的 Assessment 或自动 Recovery。

### 8.5 保护已有证据

熔断不能清除：

-   `toolEvidence`
-   Runtime Result
-   executionReceipt
-   stdout/stderr
-   fileChanges
-   outputBindings
-   已有文件版本
-   已有 ArtifactAcceptance
-   已取得的来源证据

失败命令也是审计证据，必须保留。

------------------------------------------------------------------------

## 9. 跨 Plan Revision 的失败状态连续性

必须防止通过重新规划绕开熔断。

示例：

``` text
Plan A
  build.py 连续失败
       |
    Recovery
       |
Plan B
  build-v2.py
       |
  相同失败前提仍未改变
```

不能因为 Plan ID、Step ID 或 ToolCall ID 改变就清零失败预算。

### 9.1 持久化作用域

优先检查：

`packages/agentloop/src/runtime/canonical-run-state.ts`

现有 `CanonicalGoalGap` 已具备：

-   `id`
-   `repairStepIds`
-   `repairScopeStepIds`
-   `repairAttempts`
-   `origin`

建议以稳定的 Canonical Gap ID 作为主要统计作用域。

可以增加可选、版本化的执行失败摘要，或者通过现有持久化事件及
Action/Result 投影重建。

不要新建独立数据库表。

### 9.2 需要保留或重建的状态

-   Gap ID
-   同一命令指纹失败次数
-   同类错误累计次数
-   Gap 总失败次数
-   被隔离的命令指纹
-   最近失败 ToolCall ID
-   已成功恢复的命令
-   熔断状态
-   最近一次有效进展
-   副作用确认状态

Recovery 新建 Plan 时，同一未解决 Gap 必须继承失败状态。

如果输入版本、授权条件或执行前提真正发生变化，可以进入 HALF_OPEN。

仅仅更换 Plan ID、Step ID 或 ToolCall ID 不能重置失败预算。

用户提出新的独立目标并形成新的 Gap 时，才按新的目标范围处理。

### 9.3 计数器不能混淆

必须区分：

-   执行失败次数
-   `canonicalGapRepairAttempts`
-   `ArtifactRepairProgress` 修复轮次
-   Agent 模型调用次数
-   Tool 实际执行次数

它们不是同一个指标。

------------------------------------------------------------------------

## 10. 上下文压缩治理

主要修改：

`packages/agentloop/src/runtime/context-assembler.ts`

必须保证：

1.  上下文压缩不清空 ExecutionFailureGuard。
2.  上下文压缩不增加执行重试预算。
3.  不允许压缩历史后重新执行已经失败的相同命令。
4.  当前失败摘要属于受保护的 Runtime Context。
5.  原始 Result 可按现有规则压缩，但失败身份、失败次数、Gap ID
    和当前熔断状态必须保留。
6.  进入 OPEN 后，不再为了继续同一失败执行路径而反复压缩上下文。

建议累计记录：

`compactionCountSinceLastProgress`

当同一 Gap
已存在重复执行失败，并且连续两次上下文压缩仍然没有发生真实进展时，可以提前触发成果审查。

但必须注意：

-   上下文压缩本身不是失败。
-   不能单凭压缩次数判定任务失败。
-   不能破坏现有 Skill 指令保护、用户输入保护和 Result 投影机制。
-   不得为了实现压缩计数而引入不必要的数据库状态副本。

------------------------------------------------------------------------

## 11. Runtime 提示词改造

修改：

`executionFeedbackDirective()`

增加结构化执行失败反馈，例如：

``` text
<runtime_execution_failure_guard>

Current execution state: SUSPECT

Current gap: [gapId]

Total command failures: 3

Same operation failures: 2

Failure family: exit_code_1

Quarantined operations:
- [fingerprint]

Previous operation:
- command: [摘要]
- exitCode: 1
- failure phase: operation

Current valid evidence:
- [Result refs]

Required action:
- Do not repeat the quarantined command.
- Inspect the committed execution result.
- Change the actual execution strategy.
- Preserve existing workspace changes.
- If no viable repair exists, submit an honest incomplete candidate.

</runtime_execution_failure_guard>
```

具体文案遵循项目现有提示词风格。

必须明确：

提示词只负责指导模型，真正的限制由 Runtime
强制执行。不能把安全性寄托在模型是否遵循提示词上。

------------------------------------------------------------------------

## 12. 事件与诊断

优先复用：

-   `loop.no_progress`
-   `runtime.review_snapshot.created`
-   `execution.diagnostic_recorded`
-   `tool.completed`
-   `tool.failed`

如确实需要新事件，建议：

-   `execution.failure_observed`
-   `execution.failure_circuit_opened`
-   `execution.failure_circuit_recovered`

建议事件数据：

``` typescript
{
  schema: "agentloop.executionFailure/v1",
  gapId,
  stepId,
  state,
  decision,
  failureClass,
  operationFingerprint,
  sameOperationFailures,
  sameFailureFamilyCount,
  totalFailures,
  failedToolCallIds,
  compactionCountSinceLastProgress,
  reason
}
```

事件不得包含完整命令参数、密钥或敏感环境变量。

新增事件必须检查：

-   RunService
-   CanonicalRunState reducer
-   Desktop event projection
-   Multi Runtime event projection
-   History replay
-   Runtime snapshot
-   事件兼容性测试

不得让新增事件破坏未知事件的安全投影。

------------------------------------------------------------------------

## 13. 测试要求

新增：

`packages/agentloop/tests/execution-failure-guard.test.ts`

并扩展：

-   `packages/agentloop/tests/agent-loop.test.ts`
-   `packages/agentloop/tests/repair-loop.test.ts`
-   `packages/agentloop/tests/context-assembler.test.ts`
-   `packages/agentloop/tests/run-service.test.ts`

### A. 基础失败识别

1.  `exitCode=1`，记录实际执行失败。
2.  `exitCode=0`，不计入失败。
3.  `timedOut=true`，识别为超时失败。
4.  signal 终止，识别为进程终止。
5.  prepare rejection，不计入实际命令执行失败。
6.  quota rejection，不计入实际命令执行失败。
7.  用户取消，不计入失败。
8.  `operationStatus=unknown`，不得自动盲目重试。

### B. 相同命令循环

模拟：

``` text
build.py -> exitCode=1
build.py -> exitCode=1
build.py -> exitCode=1
```

断言：

-   第二次失败后隔离相同命令指纹。
-   第三次相同命令不真正执行。
-   产生明确熔断诊断。
-   不出现无限模型调用。

### C. 不同命令、相同错误

模拟：

``` text
python3 build.py   -> exitCode=1
node build.js      -> exitCode=1
python3 build-v2.py -> exitCode=1
```

断言：

不同 operationFingerprint 仍可被同类错误统计识别，达到阈值后进入 Gap
级熔断。

### D. 有效策略变化

第一次命令失败；第二次使用改变后的执行方案；第三次执行成功。

断言正常完成，不能因为此前失败而禁止有效修复。

### E. 无效策略变化

仅更换脚本名称、改变无意义参数或改变 ToolCall ID，错误仍然相同。

断言不能重置 Gap 级失败预算。

### F. 真实进展

命令失败；修复原始脚本；执行相同目标命令成功；取得有效
executionReceipt。

断言允许恢复，同时保留历史失败记录。

### G. 无关成功

`build.py` 失败，`print-diagnostics.py` 成功，但 `build.py` 仍未修复。

断言无关命令成功不能重置 build.py 的失败状态。

### H. 副作用安全

命令 `exitCode=1`，但 `fileChanges` 显示已经创建或修改文件。

断言： - Runtime 保留文件变化。 - 不得直接盲目重放。 - 不得丢失已有
Artifact 证据。

### I. 上下文压缩

模拟同一 Gap 连续失败，并触发多轮上下文压缩。

断言： - 压缩不重置失败计数。 - 压缩后 operationFingerprint 不变。 -
压缩后仍能识别 OPEN。 - 达到熔断条件后不再为了相同失败路径继续压缩。 -
不丢失原始 Result 引用。

### J. Recovery

Plan A 连续失败，进入 Recovery，Plan B 使用相同执行前提继续失败。

断言失败预算继续累计。

再模拟 Recovery 修正实际输入或执行前提，断言进入
HALF_OPEN；探测成功后允许关闭熔断。

### K. 用户取消

失败后触发 AbortSignal。

断言： - 立即取消。 - 没有新的模型调用。 - 没有新的命令执行。 -
不错误记录为熔断失败。

### L. 完整 Run 集成

构造真实 `runAgentLoop` 模拟场景：

模型连续提出失败的 `computer_run_command`，工具始终返回 `exitCode=1`。

验证： - 执行次数受到限制。 - 熔断器触发。 - StepReviewSnapshot
被创建。 - 正确生成 FailedBoundary。 - RunService 能进入现有
Recovery。 - 不伪造 Assessment 成功。 - 不丢失已有工具证据。

### M. 正常任务保护

增加正常多命令任务回归：

-   第一次构建失败。
-   修改源文件。
-   第二次构建成功。
-   验收通过。

断言 Guard 不阻止合理修复，不会因为单次失败而过早熔断。

------------------------------------------------------------------------

## 14. 实施顺序

不要一次性大范围重构。按以下阶段执行。

### Phase 1：源码审计

检查：

-   `agent-loop.ts`
-   `tool-operation-outcome.ts`
-   `tool-progress-policy.ts`
-   `artifact-repair-progress.ts`
-   `current-decision-view.ts`
-   `step-lifecycle.ts`
-   `canonical-run-state.ts`
-   `context-assembler.ts`
-   `run-service.ts`

确认现有状态、事件、持久化和恢复机制。

先运行相关基线测试并记录原有失败。

### Phase 2：实现纯逻辑模块

新增 `execution-failure-guard.ts`。

完成： - 指纹 - 失败分类 - 计数 - 状态机 - 阈值 - 进展判定 - HALF_OPEN

先完成独立单元测试。

### Phase 3：接入 AgentLoop

在工具结果提交之后接入 Guard。

在下一次工具实际执行之前检查隔离状态。

熔断时调用 `reviewStalledWork()`。

保持原有 Tool 授权和 Tool Catalog 不变。

### Phase 4：持久化与 Recovery

将失败摘要接入稳定 Gap。

实现跨 Plan Revision 继承。

恢复时重新验证输入、版本和执行前提。

不得因重新规划重置同一个 Gap 的失败预算。

### Phase 5：上下文压缩

让失败状态成为受保护的 Runtime Context。

验证多次压缩后的状态连续性。

### Phase 6：完整测试

运行： - 新增 Guard 测试 - agent-loop 测试 - repair-loop 测试 -
context-assembler 测试 - run-service 测试 - Kernel 全量测试 - Local
Runtime 相关测试 - Desktop / Multi Runtime 事件投影相关测试

### Phase 7：验收报告

输出： 1. 修改文件清单。 2. 每个文件的修改目的。 3. 熔断状态机说明。 4.
新增事件及字段说明。 5. 新增测试清单。 6. 定向测试结果。 7.
全量测试结果。 8. 原有失败和新增失败的区别。 9. 尚未解决的问题。 10.
性能与模型调用次数变化。

没有通过的测试必须如实记录。不要修改断言或放宽成功条件来制造全绿结果。

------------------------------------------------------------------------

## 15. 禁止事项

本次改造不得：

1.  直接将 `maxSteps` 大幅降低作为解决方案。
2.  给 `computer_run_command` 设置过小的固定调用上限，阻止正常任务。
3.  将所有 `exitCode=1` 直接作为致命错误。
4.  将 ToolCall ID 作为唯一失败身份。
5.  只修改 System Prompt 或执行提示词。
6.  通过每轮增加一个模型裁判来判断是否继续。
7.  新建独立数据库和第二套执行状态存储。
8.  绕过现有 Tool 授权机制。
9.  将未完成成果自动标记为成功。
10. 丢弃已经提交的 Tool Result。
11. 在副作用未知时自动重试命令。
12. 把用户取消当成执行失败。
13. 让上下文压缩重置失败预算。
14. 通过更换 Plan ID、Step ID 或脚本名称绕开熔断。
15. 破坏现有 HIL、Assessment、Recovery 和 TerminalCommitter 机制。
16. 未经授权修改生产环境、安装依赖或重启共享服务。

------------------------------------------------------------------------

## 16. 最终验收标准

  编号   验收项目       通过标准
  ------ -------------- -----------------------------------------------
  1      重复命令识别   同一命令连续两次实际失败后进入隔离
  2      相同命令阻断   隔离命令不再产生真实执行副作用
  3      同类错误识别   更换脚本名不能无限规避熔断
  4      Gap 级熔断     连续六次无进展命令失败必须进入审查或 Recovery
  5      策略切换       有效的新执行方案仍然能够完成任务
  6      进展判定       无关 exitCode=0 不得重置失败预算
  7      上下文压缩     多轮压缩不能重置熔断状态
  8      Recovery       同一 Gap 跨 Plan Revision 保留失败状态
  9      副作用安全     部分执行成果和文件变化完整保留
  10     取消响应       用户停止后不再启动新的模型或工具执行
  11     正常任务       正常多命令任务不受不合理限制
  12     终态安全       不完整成果不得被误判为成功

### 必须复现的场景

`computer_run_command` 连续返回 10+ 次 `exitCode=1`。

改造后必须在设定阈值时停止当前失败路径，自动进入成果审查或
Recovery，不需要用户手动点击"停止查询"。

同时验证同一问题通过一次有效策略变化能够正常完成。

------------------------------------------------------------------------

## 17. 交付要求

直接在当前仓库完成修改。

不要只给出建议，不要只生成设计文档，不要只添加单元测试而不接入真实
AgentLoop。

最终提交完整、可编译、可运行、经过测试的代码修改。

优先保持内部实现，不随意修改公开 API。

如果确实需要修改公开类型、事件协议或持久化结构，必须同步所有消费方和测试。

完成后提供详细修改报告，并明确说明是否需要进一步升级应用依赖才能生效。

最终目标：

让 Agentloop 从依赖模型自行发现执行失败并主动停止，升级为 Runtime
能够确定性识别失败、限制重复执行、保护已有成果、自动转交审查和恢复的执行内核。
