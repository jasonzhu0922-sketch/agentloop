# 模型超时配置、6a05fe5f 诊断与修复方案

状态：管理端配置已实现并定向验证；Runtime 期限修复仅完成设计，尚未实施。未重启服务、未发布、未重放原 Run、未调用真实模型或业务工具。

## 1. 应恢复的契约

管理员在模型配置中设置单次请求超时。模型适配器拥有请求计时与重试策略，并对 Runtime 提供一次完整调用的时间上界；Runtime 从正式配置派生 Action 期限，不能在合法重试期间回收执行权。权限、版本与 fence 仍在实际使用和提交时独立核验。

超时是调用失败事实；不能因外层预算少算而把它变为执行权丢失。修改单个模型的超时不得改写共享连接或旧 Run 的配置版本。

## 2. 已实现的管理端配置

入口：管理端 → 模型管理 → 新增/编辑模型 → 高级参数 → 请求超时（毫秒）。

- 复用已有 `timeoutMs`；有效范围 1000–1800000，整数毫秒。模型覆盖值优先于连接值，无配置时默认 120000。
- 从内核 `MODEL_CONFIGURATION_EDITOR_SCHEMA` 获取字段范围、提示和占位文字；没有新增平行配置或把策略放入 SDK 扩展参数。
- 只将填写值保存为模型覆盖；清空时移除模型覆盖，保留连接配置及使用该连接的其他模型。
- 超时变更遵循现有模型策略版本规则，生成新的模型执行标识；旧目录及已固定版本仍可读取。密钥复用与轮换沿原契约处理。
- 后端保存、验证、Host 分发与 Provider 注册链路原本已支持该字段，缺口是管理表单既未渲染也未采集它。

修改位置：

- `apps/agentloop-multi-runtime/web/admin/console-models.js`
- `packages/agentloop/src/runtime/model-configuration-schema.ts`（仅编辑器元数据）
- `apps/agentloop-multi-runtime/tests/user-management.test.ts`

## 3. 原 Run 的正式证据

只读检查本机 report-06 的原生 Redis 记录及 Router PostgreSQL 模型目录，未修改实际平台配置或 Run 状态。

- Run：`6a05fe5f-575a-4b5e-8fef-040c4581a1e9`
- Action：`e21fe0c1-42ce-4f92-bea3-169275352aed`
- 实际工作：`purpose=first_decision`，记录阶段为 `planning`；没有 Plan/Step，尚未执行业务工具。
- 模型：`model-74da0574` / `DeepSeek-V4-flash-GC`；请求固定的目录 revision 为 17。
- 有效配置：`timeoutMs=120000`、`maxAttempts=3`、`retryDelayMs=250`，均来自默认值；目录没有显式覆盖。

下表均为 UTC：

| 正式事件 | 时间 | 证据含义 |
| --- | --- | --- |
| action.created / leased | 23:51:21.408 | Action 起点，deadline 为 23:53:36.408，预算精确为 135000 ms |
| model.request.started | 23:51:21.418 | 非流式 first_decision 请求开始 |
| model.retry | 23:53:21.430 | 首次尝试失败，允许最多 3 次；下一次等待 250 ms |
| action.interrupted，seq=11 | 23:53:39.955 | **reason=deadline_expired** |
| run.checkpoint_created | 23:53:39.969 | 保存 checkpoint aad10189-35d7-4bae-a31d-df6cdb470d95 |
| run.failed | 23:53:39.970 | EXECUTION_AUTHORITY_LOST |
| model.request.failed | 23:53:39.975 | CANCELLED；整个请求已运行 138557 ms |

结论已经由正式记录确认：该 Action 因 deadline 到期被扫描器回收，之后 Run 失败，Runtime 再取消正在进行的请求。此次终态的触发条件不是 `worker_lease_expired`；无需假设进程重启或权限撤销才能解释它。

首轮在约 120 秒处触发重试，与请求超时吻合。但现有 retry 事件没有保留原始 abortReason/完整传输失败边界，不能进一步把首轮无响应确定归因于上游排队、推理耗时或网络故障。

脱敏证据：[run-6a05fe5f-redacted.json](verification/model-timeout-20261223/run-6a05fe5f-redacted.json)。文件仅保存时间、模型标识、期限和错误码，不保存用户输入、Prompt、业务结果或凭据。

## 4. 首个错误边界与相关问题

### 4.1 适配器提供给 Runtime 的上界不覆盖自身重试

`runtime/contracts.ts` 将 `completeTimeoutMs` 定义为 complete 调用的上界。`models.ts` 却将其直接设置为单次 `timeoutMs`；在 `invoke()` 循环中，每次尝试又重新创建计时器。`operationTimeoutMs` 同样只覆盖一次流式尝试，没有合并所有可能重试。

`ActionTrackedModel` 的 complete、completeWithRequestTelemetry 和 streamComplete 入口均按上述字段再加 15000 ms 建立 Action。Action 的 `lease_until` 初始化为同一个 deadline，重试不会更新它。

本例非流式预算：

```text
合法请求预算 = 3 × 120000 + 250 × (1 + 2) = 360750 ms
当前 Action 预算 = 120000 + 15000 = 135000 ms
```

外层已经到期，内部仍允许继续。`RuntimeActionRepository.reconcileRunningRuns()` 发现 dispatched Action 到期，记录 deadline_expired 并 fence；`RunService.reconcileInterruptedRuns()` 保存 checkpoint、提交终态并 abort 活动控制器。Host 默认每 5 秒扫描，解释了到期后约 3.5 秒才失败的时差。

扫描和取消是在消费错误上界。首个应修复的契约边界在模型适配器向 Runtime 提供完整调用预算处，不能靠跳过活动 Run 的扫描、无限续租或增加提示来绕开。

### 4.2 非流式错误复用流式 wall cap

`invoke()` 无论 stream=true/false 都使用 `createStreamingModelTimeout()`，其 wall cap 为 `min(timeoutMs × 3, 900000)`。因此配置合法的 1800000 ms 非流式超时，实际会在 900000 ms 因 `stream_wall_timeout` 结束。

此问题已离线复现。非流式应使用自身的单次总请求期限；流式继续区分首响应/空闲期限与完整流的 wall cap。

### 4.3 不能简单将外层预算乘以次数

Action dispatch 目前限制期限最多 3600000 ms。若按允许的最大非流式参数计算完整重试及提交预算：

```text
5 × 1800000 + 30000 × (1 + 2 + 3 + 4) + 15000
= 9315000 ms > 3600000 ms
```

修正总预算时必须同步处理模型 Action 的期限校验；不能让管理端接受的合法配置在首次调用时被拒绝，也不能静默截断。工具动作自身的期限不随模型配置放宽。

### 4.4 观测不足

`model.retry` 目前主要保留次数、delay 和可选 HTTP 状态，丢掉 timeout 的 abortReason。现有 started 事件已经持久化 actionDeadlineAt，只是终端日志未显示。应基于现有事件补齐原因与预算，避免另建进度账本，也不能从 CANCELLED 反推用户取消。

## 5. Runtime 修复实施方案（尚未实施）

### 第一批：统一计时与派生预算

1. 在现有 model-provider-policy 中集中计算尝试次数和退避总量。`timeoutMs` 仍为管理员配置的单次时间参数；Assessment 保持单次尝试策略，不增加独立审阅次数。
2. 非流式每次尝试使用严格的 T 总期限；流式每次尝试使用首响应/空闲 T 与独立 wall cap W。每次重试依旧受现有错误分类及是否已经产生输出的限制，不扩大自动重试范围。
3. 复用现有 `completeTimeoutMs`、`operationTimeoutMs`，使其成为一次完整方法调用的保守上界：非流式 N×T+退避总量，流式 N×W+退避总量。固定字段按配置允许的最大 N 声明；Assessment 实际仍按 1 次执行。使用同一策略函数生成预算和执行规则，避免 Runtime 再复制 maxAttempts 或自己猜测。
4. ActionTrackedModel 三个入口统一消费上界并加提交余量。本例内层为 360750 ms，Action 至少为 375750 ms；如果包装器有额外准备操作，继续合成其明确的准备预算。
5. RouterModelCatalog 的限时配置拉取必须计入包装器开销；不能在外层期限确定后切换到不同版本的适配器。没有时间上界的准备应先完成，再建立模型 Action。保留实际使用时的凭据刷新与版本核验。
6. 将模型 Action 的允许期限与最大合法派生预算对齐；仍校验安全整数、时间戳溢出和合法配置。保留工具动作原有期限约束，不用固定更大常数掩盖少算问题。
7. 插话中断、withPromptLayout、RouterModelCatalog 和现存代理消费者继续转发完整上界；不为已退役或无实际调用方的旧接口新增兼容执行路径。

### 第二批：失败因果与 fence

1. 模型在自己声明的完整预算内耗尽尝试时，由适配器提交现有 MODEL_ERROR，并保留 request_timeout / stream_idle_timeout / stream_wall_timeout 等原因；不让后台抢先生成执行权丢失终态。
2. 保留真正失联/过期 Action 的扫描、checkpoint、撤权、abort 与 fence。已经被终止的 Action 不允许迟到响应转为 succeeded，不重放原动作。
3. 不直接把所有 EXECUTION_AUTHORITY_LOST 重命名为模型超时；先依据实际超时、控制器与正式回执判断拥有者。自定义适配器超出声明上界的处理也须保持明确。
4. 在现有 model.retry 和请求生命周期中补充有界 abortReason、有效单次超时、完整预算和 Action deadline；沿用现有 request/attempt/action 身份。不得记录正文、凭据或私有推理。

### 第三批：应用迁移与验收

| 边界 | 必须核对的消费路径 |
| --- | --- |
| 内核 | complete / streamComplete / first_decision / Planner / Recovery / Compaction / advisory；用户取消与迟到提交 |
| Multi Runtime | 管理编辑器 → Router 修订 → Host 固定版本 → Registry → 请求 → Action 扫描；配置拉取开销 |
| Desktop / Local Runtime | Prompt 和中断包装器；本地模型、记忆结算与记忆应用审阅对 completeTimeoutMs 的使用 |
| data-agent | `src/planning-guidance.ts` 的模型包装、modelFactory 与流式重试路径；确认时间预算没有在包装中丢失 |
| 持久化 | SQLite 与 Redis 期限/事件一致；已有 checkpoint 可检查；旧失败 Run 保持原事实 |

修正上界会改变 Memory 等消费者的等待时长；须逐个检查其业务时限，已有独立业务上限继续由应用明确拥有，不能未经核对全局延长。

验收用例：

- 复现本例 120 秒首轮超时、第二轮超过原 135 秒仍成功；扫描不得抢先终止。
- 三次均超时后准确结束于模型错误，保留原因；取消退避期间不再发送下一次请求。
- Chat Completions 与 Responses；非流式与流式；Assessment 不重试；已有流输出后不因本次改造盲目重试。
- 超时取最小值、默认值和最大值，maxAttempts=1/3/5，退避=0/250/30000；尤其覆盖超过原 1 小时的合法总预算。
- 非流式 1800000 ms 不再于 900000 ms 被流式 cap 提前结束；流式 wall cap 与空闲时限分别保持可验证。
- 真正过期/失联仍被终止，迟到结果被 fence；服务重开后原失败及 checkpoint 保持可检查。
- 管理保存与清空覆盖值、共享连接、旧模型修订和密钥轮换；实际发送体不泄漏超时元数据，不改变 Prompt 布局和撤权效果。
- 核对内核测试、上述消费者类型检查与关键应用流程，再单独记录安装/重启、真实模型及真实业务验收；不得互相替代。

## 6. 本轮已执行的验证与边界

- 真实管理页面回归：2 项通过，覆盖保存、回显、Host 分发、超时单独修改导致新执行身份、旧策略读取、共享连接与清空覆盖。
- Provider Registry：14 项通过。
- 模型目录与 Host 消费契约：3 项通过；1 项 PostgreSQL 专用测试因测试环境开关未启用而跳过。原始线上记录读取不是该并发/重开测试的替代。
- 内核与 Multi Runtime 类型检查通过；JavaScript/TypeScript 语法和 git diff --check 通过。
- [离线复现脚本](verification/model-timeout-20261223/reproduce-deadline-mismatch.mjs) 在真实源码 RunService、适配器与内存数据库上复现两处缺陷，使用虚拟时间、隔离临时工作目录和合成 fetch，无真实模型请求。脚本成功表示缺陷被重现，不表示修复通过。
- 原 Run 没有重放。Runtime 期限逻辑尚未修改；Desktop、Local Runtime、Memory 与 data-agent 的修复后应用验收尚未执行。
- 本轮没有部署或重启；正在运行的服务也没有加载新源码 schema 元数据。发布后需按新模型目录及 Host 刷新/版本规则确认生效，旧 Run 的固定策略不追溯修改。

复现命令（仓库根）：

```bash
node docs/verification/model-timeout-20261223/reproduce-deadline-mismatch.mjs
```
