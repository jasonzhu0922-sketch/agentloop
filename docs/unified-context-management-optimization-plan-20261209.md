# AgentLoop 统一上下文管理优化实现方案

日期：2026-12-09。基线：`f759a60e`。状态：实施设计，尚未实施本方案的代码改动。

## 1. 目标与结论

本方案围绕两个问题展开：现有统一上下文和统一 Result 是否在所有实际路径上被一致消费；现有生命周期能否让当前不再需要的历史安全退出模型输入。

AgentLoop 已具备统一的事实基础、当前决策投影、工作集、Result 身份、授权读取和压缩机制。优化继续沿这些能力实施。最终应满足：

1. 规划、执行、评估、恢复、步骤交接和会话续接引用同一正式事实，并保持身份、版本、授权、覆盖与效果语义一致。
2. 每次模型请求只投影当前职责需要的内容；历史正文可以退出，但原始 Result、事件和必要恢复入口继续有效。
3. 原生交换释放、正文驻留、模型语义承接、证据消费和业务完成分别判断，不能相互代替。
4. 在业务正确性和副作用安全不下降的前提下，降低完整 Run 的输入、无效读取、轮次和耗时。单次输入变短或缓存前缀相同不构成收益证明。

实施原则：先补齐真实路径的观测与不变量，再改投影和生命周期；先处理可确定的内容重复与过期导航，再试验更早的正文退出。现有正式状态和 Result 继续拥有事实、授权与发布权。

## 2. 当前结构与已确认边界

### 2.1 现有统一结构

```text
用户原始输入 / amendments / HIL / decision ledger
CanonicalRunState / Plan / 正式 Action 与事件 / Result / WorkProduct 版本
                         │
              CurrentDecisionView
              DecisionWorkingSet
                         │
      各阶段的结构化投影与 RuntimeContextSnapshot
                         │
      promptSections + 原生 messages + tools + continuation
                         │
      共享编码器、预算准入、SDK/transport、供应商请求

退出当前输入的正文 ── 原授权与原身份 ── read_result / 历史交换读取
```

这些对象各有职责：`CanonicalRunState` 管理规范目标与进度；`CurrentDecisionView` 呈现当前决策依据；`DecisionWorkingSet` 从正式记录派生当前证据、模型解释和动作前沿；`RuntimeContextSnapshot` 承载阶段输入。Tool、Step、Run 通过统一 Result 引用及绑定连接。不同阶段使用不同投影是正常行为，一致性不要求每个阶段发送相同正文。

### 2.2 代码现状与机会

| 实际路径 | 当前实现与保护 | 本方案检查或优化的边界 |
| --- | --- | --- |
| 会话解析与规划 | 会话工作集、ResultCard、显式历史结果选择及 ResultBinding；规划消费规范状态投影 | 新目标不默认注入所有旧结果；历史选择保持生产者、时间与主体范围；未准入规划不得虚构 Plan/Step 授权 |
| 步骤输入 | `prepareBoundResults` 授权核对结果，准备有界根窗口及版本、完整性、来源覆盖 | 当前按各 Result 分摊前缀窗口；需要评估哪些窗口实际必需、哪些可复用，不能把绑定等同于正文全部常驻 |
| 执行工作集 | `committedDecisionRecords`、`deriveCurrentEvidence`、`deriveDecisionWorkingSet`；原生与结构化内容按批次协调 | 提取一致的需要保留与可以退出的原因；完整历史增长时，证据目录和导航元数据也可能增长 |
| 执行到评估 | 执行选择相关证据并传递同一决策视图/工作集；评估重新准备绑定 Result，支持读取及同块共享编码 | 核对实际选择和身份；统计根窗口、当前证据、timeline 的实际重复，保留独立评估所需精度 |
| 恢复规划与修订评估 | 正式事件重建 transcript、工作集、产物版本；`RecoveryContext` 超预算后分页历史载荷 | 恢复载荷指针与 Result JSON 指针有不同命名空间；明确哪些历史内容确实可恢复、读取预算能否完成决策 |
| 替换步骤与跨 Round/Run | 显式结果绑定、恢复交接和原始结果 lineage | 仅交接已授权输入，不导入原步骤权限或旧模型声明；读取覆盖和结论适用范围不因交接扩大 |
| 重启、HIL、评估重试 | 既有 checkpoint、action fence、评估快照和恢复重建 | 从相同正式记录得到相同语义依据；变化的授权、Skill、产物版本必须重新核对 |
| 直接 `runAgentLoop` 与旧宿主 | 部分事件、读取器和能力声明可选，缺失时保守保留原生历史 | 明确能力差异；不能仅凭统一载体就宣称具有相同释放与恢复能力 |
| 供应商与代理 | adapter 释放能力、reasoning continuation、布局协商和最终发送校验 | 语义内容可外置不代表原生消息可删除；继续覆盖包装器透传、新旧代理与两协议实际发送体 |

### 2.3 现有生命周期的限制

- 正式事件、授权历史 reader、唯一 Result 身份、完整批次、已知效果及 adapter 释放能力共同决定交换能否退出。缺失条件时保留原生历史是安全行为。
- 小型精确观察可以接替原生交换，避免依赖模型逐轮生成摘要；当前依赖和大读取窗口有独立保护。因此“native 与 working set 并存”不能直接判定为重复。
- `releaseConsumedEvidence` 主要在 `headroom-v1` 的容量压力下启用。它处理正文驻留，不表示观察已经失效或领域问题已解决。默认预算策略仍为 `legacy`。
- 当前 `consumed` 使用后续已提交 checkpoint 的位置关系。这能表示结果已经越过后续行动边界，不能证明模型理解了全部值，亦不能单独成为更激进卸载的依据。
- Result 根正文、JSON 子窗口、生产交换及精确参数具有不同恢复条件。宿主缺少 `ToolArgumentsReferenceStore` resolver 时，生产交换可能只能提供参数投影。
- `prepareBoundResults` 当前执行窗口最高 24,000 字符，评估窗口最高 48,000 字符；正式发布会验证准备记录、binding digest、版本及精确窗口，不能仅缩小提示而破坏提交依据。
- `jsonReadState` 的选择数已有上限，近期读取诊断也有条数和字符预算；`jsonReadCoverage`、证据清单和 Result 目录仍需检查是否随不同来源和范围持续增长。不得为了有界性丢失覆盖或制造完整性。
- 规划、评估、恢复具有各自输入准入和投影，执行的消息压缩不会自动缩小其他阶段，也不会自动缩小重新物化的 Runtime 状态。

以上是当前源码中的行为和限制。它们是优化候选，不等于每一项都已造成实际 Run 的主要成本。

## 3. 统一判定：事实、需要、驻留与恢复分别建模

### 3.1 四个独立问题

| 维度 | 判断内容 | 禁止的等同关系 |
| --- | --- | --- |
| 事实身份与适用性 | 来源、版本、作用域、状态和不确定性 | 同文本不等于同事实；旧版本退出不等于冲突解决 |
| 当前消费需要 | 当前阶段为何需要该事实，需要正文、局部范围、状态或来源引用 | 有来源引用不必然需要全量正文；未被引用也不证明不需要 |
| 模型输入驻留 | 正文当前通过 native、Runtime 精确内容、同块引用或外置引用呈现 | 退出 native 不等于退出上下文；退出正文不等于未读或事实失效 |
| 可恢复性 | 当前授权下可从何处取回哪种精确内容 | 有 Result ID 不等于能恢复全部交换；有归档不等于当前可读 |

统一方法由现有正式状态、依赖、观察和来源声明派生。模型的 carry/retain 和语义条目继续作为原契约中的输入；不新增模型每轮必须填写的维护协议，不新增独立维护调用。

### 3.2 需要保留的理由

需要分清“要求精确内容”和“只要求可追溯来源”。第一期默认把现有 required 集合当作精确保留，不直接放宽。

| 理由 | 保留方式 | 生命周期依据 |
| --- | --- | --- |
| 当前用户权威、有效 HIL 与明确约束 | 保持既有精确权威投影和原始 user/HIL 契约 | 仅由明确纠正、范围或授权变化更新 |
| 当前精确 Skill、工具授权 | 保持当前正文与授权目录 | 激活、更新、撤权、scope 变化立即生效 |
| 新完成的明确读取或效果回执 | 下一次决策前保留精确内容及完整原生批次 | 从正式调用、回执和请求/检查点推导；不能用最近条数替代 |
| 当前决策输入、未决缺口、冲突、产物版本检查 | 保留所需的原值或范围及来源 | 依赖解除须有正式状态或经校验的语义更新支持 |
| 未完成调用、失败写入、未知效果 | 按原安全/协议规则保留 | 只能由原有 action reconciliation/replay 契约改变 |
| 仅用于溯源、已完成且无当前精确依赖 | 可保留身份、版本、范围、状态和恢复入口 | 无法确认只是溯源时继续保留精确内容 |
| 供应商原生 continuation 或批次要求 | 保留必要原生内容 | adapter 明确能力及真实协议验证；由 transport 拥有 |
| 身份、作用域或持久化完整性未知 | 保守保留、报告能力缺口 | 不猜测身份、不静默转址、不通过模型摘要修复 |

“不在当前 required 集合中”只是一项必要检查。更早释放还必须结合已有显式承接、可证明的重复/版本关系、当前阶段闭合或容量下的受控外置，不能把依赖图的不完整当作无依赖证明。

### 3.3 正文退出的统一条件

一份正文从当前模型输入退出，必须同时满足：

1. 原始内容已经在正式 Action/Result/事件体系提交，身份与完整性可核对。
2. 首次必要交付已完成。请求准备、供应商返回和正式后续检查点分别记录；仅有 `tool.completed` 或 `model.request.started` 不构成模型消费证明。
3. 没有必须驻留的当前精确依赖；若未能充分说明无依赖，继续 retain。容量外置可以降低驻留，但必须显式保留读取缺口，不能称为已充分消费。
4. 当前权限下确有恢复所需内容的入口。结果正文、生产参数和恢复载荷按不同能力核对。
5. 当前语义条目、动作前沿、未决冲突/未知和必要覆盖仍可见；模型文本未被升级为 Runtime 事实。
6. 原生消息的配对、批次与 continuation 均满足协议条件；未知效果与失败写不因内容外置改变 replay 权限。
7. 投影后的完整请求经相同编码器与最终 wire 准入，必要正文没有在后续追加层再次被遗漏。

退出只改变本次输入表示，正式 Result 内容、publication、inputs 和原事件保持原身份。读取外置内容沿既有 Result 观察契约进入下一决策，不发布另一个派生 Result。

## 4. 实现结构

### 4.1 在既有投影链增加一个内部纯判定模块

建议增加内部文件 `runtime/context-projection.ts`，把目前分散的保留理由、恢复能力和驻留选择归纳为可测试函数。它不拥有新的事实存储或业务状态写入权，也不直接解析最终 Prompt。

输入来自已有类型化对象：规范状态引用、阶段输入、已提交决策记录、当前视图、工作集、BoundResultPreparation、有效授权、adapter 能力和原生消息。初始规划没有 Plan/Step 时使用其真实 intent/task 作用域，不创建虚构授权。

输出是一次请求的临时投影决定，结构示意：

```ts
// 内部派生数据；字段以实施时的现有类型复用为准。
interface ContextProjectionDecision {
  phase: "resolution" | "planning" | "execution" | "assessment" | "recovery" | "reporting";
  sources: readonly {
    source: ExistingSourceRef; // ResultRef / 原事件引用 / 状态修订 / Skill activation
    scope: ExistingScope;
    version?: string;
    selection?: ExistingReadSelection;
    needs: readonly ContextNeed[]; // 含来源和保留原因，可并列
    representation: "native" | "exact" | "same_request_ref" | "durable_ref";
    recovery: {
      resultBody: "available" | "unavailable" | "unknown";
      producerExchange: "available" | "unavailable" | "unknown";
      exactArguments: "available" | "unavailable" | "unknown";
    };
  }[];
  diagnostics: BoundedContextDiagnostics;
}
```

`ExistingSourceRef` 等为设计占位名，优先使用当前类型；不新增可授予读取权限的通用 id。非 Result 内容仍按原拥有者表达，不能强行给用户权威、Skill 或 continuation 发布 Result。该模块的逻辑阶段也不直接扩展供应商现有 `RuntimeContextSnapshot.phase` 枚举。

第一步只镜像现有决定并解释差异，默认发送内容保持现状。随后分阶段让执行和其他消费方调用同一核心判定。各阶段的选证规则仍由阶段拥有者提供；共用的是身份、恢复、需要和驻留约束。

### 4.2 先复用需要判定，再消除重复

从 `decision-working-set.ts` 与 `decision-evidence-projection.ts` 提取共用的依赖收集函数，返回精确需要及理由，不仅返回 ToolCall ID 集合。覆盖：当前 action evidence、当前项来源、canonical gaps、产物版本/检查、交付绑定、Result bindings、读取前沿及未知效果。

执行、评估、恢复分别追加阶段必需项。评估还需要候选及对应标准，恢复还需要失败边界和未知效果。共享函数不得让评估继承执行的全部历史，也不得让执行的 native 释放决定评估是否看到证据。

依赖和驻留分开之后才考虑区分 `exact` 与 `provenance`。仅在现有正式声明和调用边界能够表达需要时细化；模型未给出必要范围时继续原有精确输入。

### 4.3 Result 窗口与同请求去重

继续使用 `prepareBoundResults`、现有窗口/coverage、`projectEvidenceContext` 和正式 reader：

1. 以 Result 身份、payload SHA、读取 view、选择范围和授权作用域识别同一窗口。记录内容相等只用于无损编码，不合并不同证据的来源或权限。
2. 同一次模型请求内，同一精确内容可以经现有共享编码只发送一次，其他位置使用本请求内的引用；引用随投影重建，不跨请求持久化为读权限。
3. 执行已获得且仍被当前需要的精确窗口优先复用；新阶段复用必须重新校验授权、版本和范围，不能把上一阶段的“读过”自动解释为当前评估已读。
4. 缺少类型化选区时继续现有保守窗口。需要结构化子值时使用已有生产者声明和 Result reader，不按业务字段名、最终字符串或猜测路径选内容。
5. `BoundResultPreparation`、评估准备记录和 StepResultCommitter 的核验关系保持一致。若正文在某次提示中被外置，必须区分完整耐久依据和本次实际呈现范围；不能用一张目录卡替代现有非空窗口或发布准入。

第一期仅在最终请求投影层做无损共享。进一步减少预装内容前，增加服务端可信的 presented-range 记录，证明实际送入模型的范围；该记录追加到既有请求/checkpoint 元数据，字段可选、旧记录未知，不新增事实账本。独立评估和正式发布仍核对完整依据及当前授权，不依赖模型自报。

### 4.4 读取状态、诊断和目录生命周期

读取状态包含三种不同内容：实际取得的精确值、覆盖与缺失事实、导航和诊断。它们分别投影。

- 保留仍有价值的 nextRead、values_omitted/partial、未解决缺失、版本失效、当前诊断与有用纠正入口。
- 同一身份/版本/作用域中的精确覆盖可做无损区间合并；数组、属性和字符范围不能互换，NULL、空值与缺失保持区别。
- 已完成且无当前依赖的导航明细退出当前提示，保留正式记录和按作用域检索入口。缺失诊断被成功子选择纠正只证明该局部，不证明父对象或全来源完整。
- 证据清单、覆盖组、Result 目录按当前依赖和有效读取前沿选择；被省略条目用数量与授权历史定位说明，不把计数当作已取得内容。
- 现有历史目录若不能定位被省略信息，必须先扩展其受控查询能力并验证，再启用目录卸载。禁止只做 `slice(-N)` 后宣称可恢复。
- 不能无损压缩且当前必需的覆盖或状态超预算时，继续保留或明确容量失败，不自动宣布 complete。

条数和字符上限用于限制模型可见投影，不能成为新的工具执行次数或业务验证次数限制。

### 4.5 从容量驱动逐步走向生命周期驱动

保留当前 `releaseConsumedEvidence` 作为容量保护，新增试验策略仅在通过统一条件后更早外置正文。

正常退出先限定三类：同授权、同选择与版本的可证明重复读取；已被正式新版本替代且无当前依赖的旧读取；已有显式承接且必要精确内容仍由当前项和来源提供的历史细节。已存在的条件不重复实现，重点统一判断和诊断。

对于“不同来源、仍有效、没有明确承接”的累积读取，不因为年龄或下一次模型调用就自动驱逐。若确有容量压力，仍走现有受控外置与按需恢复，并保留缺口。是否可进一步正常退出，需要真实任务证据支持，另行扩展判定。

已确认写入的大参数正文列为后续阶段：只有效果已知、下一决策已看过实际回执、精确参数可恢复且没有当前正文依赖，并满足原生交换约束时才能试验。失败写和未知效果维持原安全规则。不能通过重放写入找回输出。

### 4.6 恢复与历史读取统一事实、保留入口差异

`read_result(result/step_history/producer_exchange)` 是既有正式结果与历史入口；`read_recovery_evidence` 是一次恢复请求提供的精确载荷窗口入口。它们通过已有来源、Result/事件身份与 hash 建立追溯关系，保留各自的参数和权限命名空间。

不把恢复指针伪装为 Result JSON Pointer，不将同块编码引用当作 reader 选择器。错误给出有限、可复制的合法读取建议，不能自动转址到其他文件或调用工具。

按当前失败依赖预装必要证据，历史细节才分页；不可先分页未知效果、当前权威和提议的恢复契约。读取不足时报告具体缺口，不能借恢复 rationale 假设事实。保留现有八次恢复读取预算，是否调整由真实覆盖和成本数据决定，不在本方案首期增加固定次数。

### 4.7 恢复能力和持久化边界

可恢复性不能仅通过 schema 中出现 `read_result` 或存在 Result ID 判断。RunService 在请求冻结时提供可信能力：当前 grant、正式 Result 所在 scope、历史读取可用性、参数引用 resolver、backend 状态和 adapter 释放能力。旧宿主未提供可信能力时，保留既有策略，不凭工具描述升级为新释放能力。

历史原文可用性以执行持久化与正式 Result reader 为依据。异步长期历史投影尚未入库、归档不可达、TTL/清理或对象缺失均不能称为已恢复。新策略不得以异步历史 ingest 成功作为执行热路径的强依赖。

确实可能在活跃 Run 期间被清理的原始内容，应先在现有清理/归档契约中保证保留或提供受保护引用；本方案不触发物理删除。无法保证时禁止提前退出，并记录原因。取回时仍重新授权和核对版本；能力快照不是长期读权限。

## 5. 统一执行顺序与上下文不变量

一次请求按以下顺序组装：

1. 取得同一决策边界的规范状态、事件 watermark、有效授权、Skill 与绑定；已有 fence/revision 控制继续生效。
2. 构造现有当前视图与工作集，派生阶段需要及可信恢复能力。
3. 计算语义保留、正文驻留和原生交换三个决定；生成原因。
4. 选入必要精确内容，复用已授权窗口，做同请求无损共享；保留必要原生批次和 continuation。
5. 生成 Runtime 动态块、当前导航与历史目录，并同步维护 `promptSections` 与 legacy digest。
6. 使用同一布局编码器估算完整请求；必要时进入现有容量投影/压缩，再验证全部不变量。
7. Skill/授权/状态在组装期间变化时，通过既有重新组装或拒绝路径处理；禁止旧决定继续发送。
8. SDK/transport 最终验证角色、配对、尾部和预算后发送。诊断记录本次决定，后续提交的请求/检查点用于重建交付事实。

需要独立回归的不变量：

| 不变量 | 检验内容 |
| --- | --- |
| 单一事实 | Result/事件、状态和产物仍由原拥有者提交，派生视图没有独立授权或完成权 |
| 精确交付 | 新读取及当前依赖的必要值确实出现在下一次实际请求中，未被预览或省略标记替换 |
| 来源完整 | 身份、版本、范围和原生产者保持；未知保持未知；引用、索引和摘要不充当消费证明 |
| 安全恢复 | 正文、历史交换及参数分别可恢复，越权/缺失明确失败，读取从不重放效果 |
| 原生合法 | 完整配对、批次、reasoning continuation、错误/中断边界满足 adapter 与供应商协议 |
| 当前权威 | 用户纠正、Skill 更新/撤权、schema 变化下一请求生效，不为命中保留旧状态 |
| 可重建 | 相同正式记录与策略重建相同语义依据；已提交请求覆盖可重建，进程内 seen 标记不提供权限 |
| 容量诚实 | 当前必要内容无可行投影时明确失败，不默默截断、不把无法恢复内容写成已卸载成功 |

摘要为最后一层容量措施。接受摘要前仍验证必要内容、精确身份、当前权威及完整请求容量。无法从摘要证明语义无损，不将格式合法视为业务验收。

## 6. 配置、代理与 Prefix Cache

### 6.1 Runtime 配置

建议在现有 `RunService.contextPolicy` / 直接 `AgentLoopOptions.contextPolicy` 下增加可选配置，具体命名在实现时与现有类型核对：

```ts
contextPolicy: {
  // 现有 budgetStrategy、executionHistoryProjection 等继续使用。
  lifecycleProjection: "current" | "shadow-v1" | "lifecycle-v1";
}
```

字段省略等同当前实现。`shadow-v1` 只计算诊断与候选差异，不改变 messages、Runtime content、tools、预算、epoch 或缓存前缀。`lifecycle-v1` 分阶段验证后才启用。

不增加模型编辑项，不依靠模型选择不同生命周期。RunService 内部调用的规划、评估与恢复接受解析后的同一策略；独立公开入口新增可选参数，省略保持当前路径。配置启用后记录策略版本，重启续跑读回同一策略；历史 Run 缺失字段按 current，不静默迁移默认。

不覆盖 `budgetStrategy`：headroom 的增长/摘要预留与生命周期分别决定容量和驻留。试验至少区分 current/legacy、current/headroom 与 lifecycle/headroom，不能把同时启用多项变化的结果全部归因给生命周期。

### 6.2 两协议及新旧代理

本方案不新增 Prompt 布局或改变供应商角色：

- `stable-prefix-v1`：固定规则、当前精确 Skill 正文在动态状态之前。
- `history-prefix-v1`：稳定规则与 Skill、保留时序历史、最新高权威 Runtime 尾部。
- 生命周期导致历史释放、用户纠正、Skill 更新时允许并诊断前缀重建。
- 所有动态决定、scope、revision、计数和导航进入动态区，不能放到固定正文之前。
- 估算与发送复用编码器；sections 与 legacy 由同一类型化来源构造，不通过解析最终文本去重。

当前模型代理若只负责编码已组装请求，不必接收生命周期内部字段。若宿主希望跨代理传递新增的恢复/释放能力，必须明确协商；旧端按当前完整表示处理，不能因字段被忽略而发送只有引用的内容。无法保持必要语义时保留 current 投影并诊断降级。任何未来角色/布局协议变化须另行版本化。

## 7. 影响范围与代码落点

| 范围 | 主要文件/入口 | 工作内容与兼容要求 |
| --- | --- | --- |
| 核心判定 | 新内部 `context-projection.ts`；`current-evidence.ts`、`decision-working-set.ts`、`decision-evidence-projection.ts` | 共用理由与恢复条件，保持事实 reducer 和旧策略结果；先影子比较 |
| 执行装配 | `context-assembler.ts`、`agent-loop.ts`、`current-decision-view.ts` | 驻留决定、首次交付、容量顺序、批次与当前依赖保护；完整 formal evidence 不被 prompt 投影覆盖 |
| Result 与窗口 | `bound-result-preparation.ts`、`runtime-result-repository.ts`、`tools/result-tool.ts` | 授权窗口复用、精确恢复能力和受控目录；ResultRef、binding 与现有读取语义保留 |
| 规划/会话 | `planning/planner.ts`、会话工作集查询、Resolver 装配 | 阶段需要和有界历史入口；初始规划与新目标不伪造依赖；不改变 Resolver 关系判定 |
| 评估/发布 | `planning/assessment-context-projection.ts`、`planning/assessor.ts`、`step-result-committer.ts` | 同请求共享、实际呈现范围、必要证据；发布仍核验正式准备记录和授权 |
| 恢复/重启 | `recovery-context.ts`、`recovery-planning.ts`、`recovery-transcript.ts`、`run-service.ts` | 同源重建、读取入口区分、替换叶授权、评估重试快照；不引入新 replay 决策 |
| 读取导航 | `json-read-state.ts`、`json-read-continuation.ts`、Result 目录投影 | 无损范围合并、闭合导航退出、旧明细按需恢复；完整性与事实状态保持 |
| 遥测/编码 | `model-streaming.ts`、`prompt-sections.ts`、`prompt-protocol.ts`、provider transport | 互斥计量、有界原因、最终发送校验；不记录证据、参数和凭据原文 |
| 宿主与应用 | Local Runtime、Multi Runtime、Desktop；data-agent、Report Agent、HR 等下游 | 可选配置透传、实际包身份、旧适配器和重开；按受影响真实流程验收 |

第一期不需要数据库新表或公开 Result 协议变更。新增请求投影/呈现元数据使用既有记录的可选字段；如发现现有存储不能可靠原子保存，先独立设计版本化迁移和恢复回归，再推进后续阶段。禁止为了减少 prompt 改写旧正式事件。

## 8. 诊断与经济性测量

复用 `context.assembled`、`context.assessment_evidence_selected`、`model.request.started/contextComposition`、实际 usage 和 cache 诊断，添加有版本的有界字段。避免持久化每轮所有历史条目的完整决定。

建议记录：阶段、策略版本、输入总估算、互斥类别字符数、各保留原因的数量与大小、native/结构化/外置数量、同请求共享节省的编码字节、恢复能力 unknown/unavailable 数量、读取与摘要次数、前缀追加/重建原因。

类别包括固定规则、Skill、schema、当前权威与状态、精确证据、导航/目录、历史原生交换、摘要和协议 continuation。同一嵌套内容不能重复加入 totals；诊断自身开销单列。具体来源仅保存有限 hash/内部引用及差异摘要，不记录正文、私有推理或任意用户路径。完整 per-item 调试只在隔离验证中临时保存。

最终请求的互斥字节统计应覆盖编码后的 messages/instructions/input/tools；不能假装知道每条内容的精确供应商 token。共享、转义和 SDK 转换会影响体积，按最终 wire 总体估算并与实际 usage 对照。

真实对照固定模型、核包、Skill、配置、数据/目录快照、评估方式与布局。至少报告：

- 业务正确率、证据完整性、约束保持、未知效果和重复副作用；completed 单独列出。
- 全 Run 输入/输出 token、读取/摘要/recovery 额外调用、总模型轮次和总耗时。
- usage 覆盖率、cache 明确零/未知/已报告值、阶段明细及样本范围。
- 固定有效工作集条件下，增加无关或已闭合历史时输入增长；当前必需信息增长的任务不承诺常数大小。
- 全部失败样本与重读成本，不只挑成功或最快请求。

没有完整 usage 与价格时不估算费用；缓存命中仍完整占用窗口。更早重建前缀可能增加未缓存输入，需要与卸载后节省的后续请求一起比较。

## 9. 验证矩阵与验收标准

### 9.1 机械契约和应用链路

| 场景 | 必须验证的结果 |
| --- | --- |
| Tool → Step → 下游 Step → Run / 后续会话 | 同一 Result 身份、版本、授权及 lineage；精确值正确使用；索引不算消费 |
| 当前数据并行读取 | 每项必要值在下一次实际请求中完整出现，整批协议合法；交付前失败不标记已消费 |
| 卸载后需要旧精确值 | 从原授权 Result/历史恢复，同版本同范围；读回后能参与答案，不能只检查 hash |
| 参数与历史恢复 | 参数外置且 resolver 可用/不可用、重复 callId、孤儿回执、大正文；缺失明确暴露 |
| 版本与范围 | 文件替换/删除/重建、相同文本不同 scope、读取 selector 变化；旧 coverage 不污染新版本 |
| JSON 完整性 | NULL/false/0/空串/空数组/不存在、属性/字符/数组窗口、最后一页、部分来源；不混淆完整性 |
| 纠正、HIL、Skill、撤权 | 当前指令立即生效；旧摘要与旧绑定不恢复旧授权；当前正文只发一次 |
| 副作用与中断 | 成功写、失败写、未知效果、部分批次、sink 故障、取消/HIL/重启；不重复执行效果 |
| 评估与正式发布 | 当前候选与标准、必要来源精确、同请求共享、缺口显式；投影不能绕过 Step/Run 发布校验 |
| 恢复与替换叶 | 同一失败边界、读取入口、读取预算耗尽、权限变化、必要精确窗口交接；不扩大原 scope |
| 旧宿主和历史 | 无新字段、无事件、缺 reader、缺能力、旧配置、旧 proxy；保持当前或明确降级 |
| 两协议和布局 | Chat Completions / Responses、加密 continuation、三种布局、具名选择、无工具收敛、大小限制；检查最终 HTTP body |
| 长任务 | 固定有效集下 10/100/1,000 个历史交换，元数据也计入；再测试必要有效集增长时的显式容量失败 |

复用现有测试入口：`decision-working-set`、`decision-context-lifecycle`、`context-headroom`、`read-state-continuity`、`runtime-result-contract`、`result-read-recovery`、`recovery-context-budget`、`assessment-context-projection`、`prefix-cache-contract`、`history-prefix-contract`；代理 `prompt-prefix-proxy`；Local `model-settings`。按真实失败边界补测试，不新增只镜像内部字段的测试。

### 9.2 分期门槛

1. **影子阶段**：同一输入下 current 与 shadow 的模型请求、预算决定、角色、工具目录、布局与前缀不变；只有有界诊断增加。增量 CPU/存储开销测量并报告。
2. **无损共享阶段**：精确内容可逐字还原，必要值/引用与发布约束均通过；至少一条执行→评估→发布和一条失败→恢复→替换叶走真实仓库链路。
3. **生命周期试验阶段**：全部安全不变量通过；固定有效集的无关历史增长不再造成正文线性增长，目录开销有解释且不丢事实。
4. **业务阶段**：data-agent 的大查询/跨页与跨步骤综合，Report 的文档产物及修复、Desktop 的纠正/HIL/重开通过实际核包路径；HR 与其他受影响应用按可访问程度明确标注。Mock、健康检查和纯内核测试不能替代业务验收。
5. **默认候选阶段**：使用提前固定的任务集和评价规则，多次运行且包含失败样本。零新增越权、必要证据静默丢失和重复副作用；业务质量、轮次、时延及总 token 都报告。若有场景退化，先解释并修复或继续试验配置，不以平均节省掩盖。

样本数量与可接受性能波动在 P0 测量后、查看候选结果前固定。少量试跑只能用于排错，不能据其宣布普遍收益。默认启用通过独立决策实施，不随功能合入自动切换。

### 9.3 本次提交基线的已知失败

`f759a60e` 的提交前检查：内核构建、Local Runtime 与 Desktop 类型检查通过；所选六个内核测试文件共 91 项、89 通过、2 失败；proxy/Local 设置共 25 项通过。两项失败是 `runtime-result-contract` 中 caveated Step 发布与 terminal fence 的场景，均先遇到当前 evaluation contract 的要求校验。Multi Runtime 严格类型检查有 Report module 声明、内核严格类型及 storage/tool 泛型等诊断。

这些是本方案实施前已观测的基线，不等于已证明无关或可以忽略。P0 保存失败签名，区分 fixture 与行为问题；若阻断本方案受影响路径，在独立改动中修复并验证。不得通过删断言、放宽发布规则或将 baseline 失败算作通过。

## 10. 分期实施任务

| 阶段 | 可审查交付 | 主要动作 | 进入下一阶段条件 |
| --- | --- | --- | --- |
| P0：基线与路径核实 | 路径矩阵、包/配置身份、失败清单、可重放样本与测量规则 | 核实宿主真实安装/运行核包；保存真实请求有界组成；选定跨步骤、恢复、旧接口和大结果任务 | 每条目标路径可定位来源、版本、授权和实际发送；测量与质量规则已冻结 |
| P1：共用判定与影子观测 | 内部 projection 决定、共用依赖理由、恢复能力描述、有界诊断 | 从现有投影提取纯函数；current 结果保持，shadow 不改变发送 | 影子等价与相关回归通过；差异原因清楚，CPU/日志开销可接受 |
| P2：无损共享与导航退出 | 同请求窗口共享、闭合导航投影、目录恢复回归 | 优先处理已确认重复；保证被省略目录可查询；不改变正式结果和发布凭据 | 实际 wire 中必要值完整，执行/评估/恢复与发布链通过 |
| P3：生命周期策略试验 | `lifecycle-v1`、可信呈现范围、重启等价 | 先扩展可证明安全的读取退出；与当前依赖/首次消费/协议联动；保留 current 回滚 | 安全矩阵通过；大结果与跨步骤真实消费验收；无额外维护调用 |
| P4：恢复和其他入口收敛 | 独立入口可选配置、恢复入口诊断、历史参数和报告路径 | 覆盖规划失败、评估重试、替换叶、跨 Round/Run、错误报告；旧宿主保守处理 | 目标入口无绕过统一判定的隐蔽分支；仍有例外逐项记录 |
| P5：真实应用对照与发布候选 | 完整对照报告、消费者兼容记录、包身份和候选配置 | 固定数据与模型多次对照；消费方类型/构建/业务流程；再决定默认与发布 | 质量和成本验收达到事先规则；受影响下游未验证项明确，默认调整单独审查 |

P1～P4 可拆成多个小提交，但每个提交必须同时包含契约、必要测试和验证边界。消费者更新、安装、重启和部署是独立动作，不能从源码测试通过推导已生效。

## 11. 回滚与风险处理

- 试验策略关闭回到 current；从正式事件与原 Result 重建输入，不依赖试验期间的模型摘要恢复权限或事实。
- 已进入试验的 Run 在重启时保留已记录策略；显式切换回 current 时重建 projection/epoch、重新校验授权和 Skill，保留已提交效果和原预算，不重置失败计数。
- 新可选元数据对旧 reader 可忽略；旧请求继续完整 content。未知或非法 sections 仍按既有契约拒绝，不静默省略内容。
- 若实际卸载后出现必要值丢失、错误完整性、未知效果重复、越权或协议不合法，停止扩大该策略，保存全部失败样本并回滚该投影分支。
- 模型条目和需求范围不充分时继续保守保留；不以不断补 Prompt、按业务字段特殊解包或固定重试次数隐藏问题。
- 大量记录每轮完整归约可能产生 CPU 成本。先测量，必要时在后续以事件 watermark、reducer 版本、授权/Skill/绑定版本作键缓存派生结果；缓存可丢弃，不承载事实和权限，也不与首期生命周期改动同时引入。

## 12. 外部参考与取舍

以下链接在本次讨论中已在线读取。开源 main 分支持续变化，实施 P0 应记录所采用参考的 commit/path，不能把外部 benchmark 当作 AgentLoop 收益证据。

| 来源 | 已核实的做法 | 本方案采用与边界 |
| --- | --- | --- |
| [OpenHands Condenser](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/context/condenser/README.md) | 追加事件保留历史，通过 View 应用压缩记录；区分常规与强制压缩 | 借鉴正式记录与当前视图分离、显式不变量。AgentLoop 已有相应基础；不直接采用半段摘要/全量 reset 替换必要证据 |
| [OpenHands 批次原子性](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/context/view/properties/batch_atomicity.py) | 批次边界约束视图操作 | 复用 AgentLoop 已有完整批次保护，并纳入跨阶段实际发送测试 |
| [Deep Agents 摘要与历史卸载](https://github.com/langchain-ai/deepagents/blob/main/libs/deepagents/deepagents/middleware/summarization.py) | 长对话摘要，原消息卸载后端供检索 | 借鉴退出后保留明确入口；继续使用统一 Result/事件与授权，不另建普通历史文件协议 |
| [Deep Agents 文件中间件](https://github.com/langchain-ai/deepagents/blob/main/libs/deepagents/deepagents/middleware/filesystem.py) | 大工具输出卸载、预览与分段恢复 | 改进可操作导航和不完整标记；预览不成为读过原值的证明 |
| [Letta 状态型 Agent](https://docs.letta.com/guides/agents/memory/) | 窗口内和窗口外消息均持久化，旧消息可检索，记忆块可编辑 | 借鉴窗口驻留与持久保存分离；模型可编辑记忆不进入 Canonical/Result 权威链 |
| [Anthropic 上下文工程](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) | 轻量引用、按需读取、摘要与结构化笔记；说明检索的时间成本 | 以完整 Run 的质量、轮次、时延和 token 衡量；保留合理预装，按真实需求选择 |
| [Deep Agents context-retrieval-evals](https://github.com/langchain-ai/deepagents/tree/main/libs/evals/datasets/context-retrieval-evals) | 跨文件检索、聚合、多跳和时间问题的检索任务集 | 借鉴找回后实际使用的评测方法；加入 Result 授权、版本、副作用和真实业务产物，合成检索不替代应用验收 |

相关仓库依据：[统一 Runtime Result 契约](UNIFIED-RUNTIME-RESULT-CONTRACT.md)、[当前决策工作集](KERNEL-DECISION-WORKING-SET.md)、[当前精确证据](KERNEL-CURRENT-EVIDENCE-20261125.md)、[内容生命周期](KERNEL-CONTEXT-LIFECYCLE-20261125.md)、[现有容量验证边界](context-headroom-results-20261207.md)、[读取连续性](read-state-continuity-results-20261207.md)、[Result 读取恢复](kernel-result-read-recovery-results-20261208.md)、[Prefix 实施方案](context-compression-prefix-cache-implementation-plan-20261204.md)、[长历史布局结果](history-prefix-implementation-results-20261205.md)。旧文档中的历史协议、测量和部署记录按其日期与源码核对，不能覆盖当前 `f759a60e` 的实际契约。
