# AgentLoop 统一上下文管理优化实施方案（第二版）

日期：2026-12-09。源码参考提交：`f759a60e`。状态：实施设计，尚未实施本方案的代码改动。

本版整合原方案、外部架构审查和本次源码核对，作为后续实施依据。第一版保留于 [原方案](unified-context-management-optimization-plan-20261209.md)。附件中的建议作为审查材料，不自动成为实施指令。

本次仅进行文档设计和定点源码核对，没有重跑测试、安装候选包、重启服务或验证真实业务 Run。工作区存在其他未提交改动；实施 P0 必须重新冻结源码、构建产物、实际安装包和配置身份，不能仅用 HEAD 标识全部运行行为。

## 1. 目标、范围与主要决定

目标是让规划、执行、评估、恢复和后续会话使用同一组正式事实，在当前必要证据完整、授权有效、原生协议合法的前提下，减少重复内容和已不再需要的历史正文，改善完整 Run 的正确性、成本和时延。

本版作出以下决定：

1. 保留现有 CanonicalRunState、Result、Action、事件、工作集和各阶段装配链；各正式拥有者继续拥有事实、授权、效果和发布权。上下文投影只产生可丢弃的派生决定。
2. 分别表达事实身份、当前需要、实际提供的内容、呈现证据、恢复能力和驻留决定，禁止用一个 `consumed` 状态代替这些判断。
3. 先核实执行提交、可信恢复能力和实际呈现依据；随后进行影子比较与无损共享；最后试验有限生命周期释放。
4. 不新增模型每轮必须填写的上下文维护协议，不新增独立维护调用。优先用 Runtime 已有正式记录和受控 reader 完成管理。
5. `current` 保持既有路径；新策略可选、显式启用、按 Run 固定版本。预算、Prompt 布局、重试策略和工具排序分别维护，不随本方案静默切换默认值。
6. 收益按完整 Run 衡量，包括业务正确性、必要证据、额外读取、轮次、时延、输入输出 token、CPU 和存储开销。请求变短、前缀相同或单次命中不构成验收。

首期不建设新的通用事实数据库、记忆服务、独立执行引擎或自动重试系统，不改 Result 发布语义，也不触发原始内容物理删除。需要的跨模块契约在本方案中定义，模块细节继续由现有契约文档维护。

## 2. 当前实现与真实缺口

### 2.1 已有基础

| 能力 | 当前源码入口 | 实施含义 |
| --- | --- | --- |
| 调用身份与批次归并 | `tool-call-protocol.ts`、`agent-loop.ts` | 已有调度前校验、冲突拒绝和按调用 ID 归并；沿用并验证消费关系，不重新建立身份库 |
| 已提交结果交接 | `tool-result-handoff.ts`、`runtime-result-repository.ts` | 沿原 Action/Result 核实交接；交接失败不意味着原工具未执行，不授权重放 |
| 正式事件解释 | `committed-decision-records.ts`、`tool-event-outcome.ts` | 从已确认提交的事件派生证据，未知效果不自动升级为成功 |
| 当前语义与精确证据 | `current-decision-view.ts`、`decision-working-set.ts`、`current-evidence.ts` | 已有依赖、来源、完整批次和效果保护；提取理由，避免另造一套规则 |
| 绑定结果准备 | `bound-result-preparation.ts` | 授权、binding digest、版本和精确窗口参与后续核验；提示优化不能改写提交依据 |
| 评估同块无损编码 | `evidence-context-projection.ts`、`assessment-context-projection.ts` | 已有同请求引用和可逐字还原编码，优先复用；不能将技术可还原直接视为模型业务质量通过 |
| 历史与正文读取 | `result-tool.ts`、恢复上下文 reader | 正文、生产交换和恢复载荷已有不同入口，保持权限及指针命名空间 |
| 预算、布局与供应商准入 | `context-assembler.ts`、`prompt-sections.ts`、`prompt-protocol.ts` | 继续使用既有布局、编码器和容量路径，验证最终实际发送体 |

工具链已有补强及历史验证边界见 [工具协议补强结果](tool-protocol-chain-hardening-results-20261209.md)。该记录不是本版重新执行的验收，也不提供外部 exactly-once 保证。

### 2.2 本次确认的切入口

- `current-evidence.ts` 以后续 checkpoint 位置关系计算 `consumed`。这是既有流程边界信号，不证明具体范围已经进入最终请求、被正式引用或当前已不需要。首期保留旧策略行为，新释放策略不得仅依赖它。
- `context-assembler.ts` 的相关路径根据 `read_result` 名称及 schema 中的 `producer_exchange`、`step_history` 判断可读能力。这不能独立证明当前授权、后端原文、参数 resolver 和保留期限均可用。
- `model-streaming.ts` 在调用适配器前发出 `model.request.started`。该事件证明进入请求尝试，不证明供应商已接收，也不是逐 Result、逐范围的呈现回执。
- 当前依赖收集分布于工作集、评估选证和装配层。应复用身份、需要和恢复约束，同时保留各阶段独立的选证职责。
- 证据目录、覆盖状态、Result 导航以及每轮全历史归约都可能继续增长；需要同时测量输入和 CPU，不能只统计退出的正文。

以上是优化边界，不代表已证明它们是所有真实 Run 的主要成本。P0 先测量再确定优先级。

## 3. 正式拥有者与派生链

```text
正式拥有者：
  CanonicalRunState / 用户权威与 HIL / Plan 与 Action / Result 与事件
  Skill 与工具授权 / WorkProduct 版本 / 评估与发布记录
                              │
            同一决策边界、版本、授权与事件 watermark
                              ▼
             CurrentDecisionView / DecisionWorkingSet
                              ▼
                当前阶段需要 + 可信恢复能力
                              ▼
                   Context Projection
                              ▼
           RuntimeContextSnapshot / 原生消息 / tools
                              ▼
           共享编码、预算准入、SDK 与 transport 校验
                              ▼
                      供应商实际请求
                              │
          响应与正式 checkpoint 回到既有事件/状态体系
```

ReAct Controller 贯穿上述过程，负责调度和推进；它不是链尾另一个事实拥有者。Context Projection 不决定 Action 成功、冲突解决、授权扩大或 Run 完成。工具输出不能升级为系统指令，模型语义条目继续保持原有解释属性。

“统一事实”指身份、版本、作用域和权威来源一致，不要求把所有事实移入 CanonicalRunState，也不要求不同阶段发送相同内容。初始规划没有 Plan/Step 时使用真实 intent/task 作用域，不创建虚构授权。

## 4. 六个独立判断

| 判断 | 必须回答的问题 | 禁止推论 |
| --- | --- | --- |
| 事实身份与适用性 | 来源、Result/事件身份、版本、主体、时间、作用域和不确定性是什么 | 同文本不等于同事实；旧版本退出不等于冲突解决 |
| 当前需要 | 本阶段需要哪些精确值、范围、状态或来源，理由来自何处 | 未被引用、不在不完整依赖图中，不等于不需要 |
| 当前实际提供 | 本次请求实际携带了哪些值、范围和精度 | 元数据、预览和目录不等于精确正文 |
| 呈现与后续提交 | 内容经过哪次编码、请求、响应和正式 checkpoint | 请求开始不等于发送成功；响应不等于理解 |
| 可恢复性 | 当前授权下能通过什么入口恢复哪种内容，存储是否保留 | schema、Result ID、参数投影不等于全部原始内容可读 |
| 输入驻留 | 当前如何提供这些内容，哪些正文或原生交换允许退出 | 正文退出不等于事实失效；native 退出不等于正文已退出 |

`Presented`、`Referenced`、`No longer required` 作为独立事实或判定使用，不建立自动递进状态机。后续行动引用过某项证据，不能证明以后不需要；模型未引用也不能证明无依赖。

模型 carry/retain 和语义条目仍可提供原契约允许的信息，但释放必须同时受 Runtime 身份、依赖、恢复和协议约束。模型声称“已理解”“已记住”不构成释放依据。

## 5. 三项衔接契约

### 5.1 执行提交契约

先沿既有执行链核实以下事实：

1. 调用属于明确请求、批次和 Action/Step 作用域，身份在原有效范围内唯一，流式 ready 与最终响应没有冲突。
2. 授权、规范化参数与实际执行对应；回执按身份关联，乱序不改变归属。
3. invocation、operation、protocol 和 effect 状态分别解释。调用关闭、声明合法、操作成功和业务完成互不替代。
4. Result 正文及完整性已经由原拥有者提交，关联原 Action、生产者和 scope；必要 tool 事件交接可定位。
5. sink 失败或进程中断时，使用既有交接恢复和 action fence，保留未知效果；不因回执缺失重新执行工具。

不重新设计全部 Tool Execution Protocol。只修复阻断本方案目标路径的真实缺口，独立提交和验证。执行成功与事件交接不必假定为跨系统原子事务，应明确中间状态及其恢复规则。

### 5.2 上下文呈现契约

区分以下边界，并复用既有请求/checkpoint 元数据承载关联：

| 边界 | 可证明的事实 | 不能证明的事实 |
| --- | --- | --- |
| 投影已准备 | 已计算拟发送范围和表示 | 后续装配没有改变内容 |
| 最终编码已校验 | 本次最终请求包含经核对的内容、角色、引用和原生配对 | 请求已发送或供应商已接收 |
| 请求已尝试/已发送 | 按 transport 能力记录对应本地边界；不可观测时保持 unknown | 模型实际使用全部内容 |
| 响应已收到 | 本次尝试有响应或受验证的流式记录 | 响应完整、语义正确或状态已经提交 |
| 后续决策已提交 | 该决策及其请求依据进入原正式记录 | 所有证据均被理解、未来均不需要 |

新增内部版本化的请求呈现元数据，实施时复用已有 request/attempt/checkpoint 标识，不生成平行身份体系。至少关联：

- 决策边界、策略和编码版本、当前授权/绑定/Skill 修订，以及现有记录中可引用的事件 watermark。
- Result 或其他正式来源、不可变版本/摘要、view、selection 和明确的范围单位。
- 实际内容精度、实际范围、native/inline 表示及同请求引用目标。
- 最终编码核对结果、尝试与响应关联、后续提交关联和缺失原因。

记录来源、范围和摘要，不复制正文、参数、凭据或私有推理。摘要只用于完整性校验，不构成读取权限。

从类型化内容装配时维护来源映射，并在布局编码及 SDK/transport 边界核对；禁止解析最终 Prompt 猜测来源。SDK 改写导致来源映射无法核对时，该路径不提供新释放策略所需的呈现证明。现有 sections 非法、尾部权威丢失等协议错误仍在 HTTP 发送前拒绝。

呈现记录分为当前请求完整的临时映射与可持久重建的必要范围凭据。只对拟依赖它释放的内容要求完整可核对凭据；有界摘要或条数截断不能证明被省略条目的呈现。必要凭据无法在预算内保存或无法可靠关联提交时，该条目禁止新增释放，不丢弃必需值。禁止每轮持久化全部历史投影决定。

旧记录缺失这些字段时保持 unknown，不回填“已呈现”。外部 HTTP 与本地持久化不存在自动原子性；收到响应但提交前崩溃的窗口按未知处理。已提前执行的流式调用继续受原 Action/fence 保护，不通过重复工具执行弥补呈现记录。

首期正常生命周期释放要求：目标范围有最终编码核对依据、对应响应满足现有完整性约束、关联后续正式决策已提交。请求失败、取消或半批次不满足这组条件。未来若放宽为其他交付条件，须独立说明依据并回归，不自动使用“已发送”替代。

### 5.3 上下文释放契约

正文退出是输入表示变化，不改正式事实。新策略必须同时满足：

1. 正式来源及内容已提交，身份、版本、完整性和作用域可核对。
2. 首次必要交付满足上节条件；既有 `consumed` 只能作为流程边界辅助信号。
3. 当前精确需要由仍驻留内容满足，或已有可核对的正式承接；没有充分理由证明当前不需要时继续保留。
4. 当前权限下具有对应内容种类的真实恢复能力，并有活跃期保留保证。
5. 当前权威、动作前沿、未决冲突、未知效果、覆盖和必要读取缺口保持可见。
6. 原生调用/结果配对、批次和 reasoning continuation 由 adapter/transport 约束单独判断。
7. 完整最终请求重新通过预算、表示和协议校验，不能在后续组装中遗漏必要内容。

区分三种操作：

| 操作 | 条件及含义 |
| --- | --- |
| 原生交换释放 | 原生消息可移除，但同请求所需精确内容仍可能通过 Runtime 内联保留；不计为正文退出 |
| 正常生命周期退出 | 本阶段不再需要该正文，或所需精确内容已由同身份的当前表示无损承接；满足全部释放条件 |
| 容量下受控外置 | 正文仍可能需要；沿既有容量路径显式保留缺口与真实读取入口，不标记为已充分消费或当前精确输入已满足 |

如果当前决策需要精确值而请求仅有外置引用，需求仍未满足。可以进入受控读取步骤，但不能让 Assessment、计算证据或正式发布把该引用当作已经呈现的精确值。若现有流程要求该请求直接具备精确输入，必须保留正文；容量无解时明确失败。

## 6. 投影决定的数据模型与职责

### 6.1 内部派生表示

不直接以审查示例替换现有公开类型。以下是内部设计示意，`Existing*` 为占位名，实施时复用现有来源、scope、selection、授权和范围类型：

```ts
interface ContextProjectionItem {
  source: ExistingSourceRef;
  scope: ExistingScope;
  version: ExistingVersion;
  needs: readonly {
    precision: "exact" | "provenance" | "summary";
    selection?: ExistingReadSelection;
    reasons: readonly ExistingNeedReason[];
  }[];
  provision: {
    precision: "exact" | "provenance" | "summary" | "none";
    selection?: ExistingReadSelection;
    carrier: "native" | "inline" | "absent";
    sameRequestTarget?: ExistingProjectionAddress;
    satisfaction: "satisfied" | "read_required" | "unsatisfied";
  };
  presentation: ExistingPresentationEvidence | "unknown";
  recovery: readonly {
    kind: "result_body" | "producer_exchange" | "exact_arguments" | "recovery_payload";
    capability: ExistingScopedRecoveryCapability;
  }[];
  disposition: "retain" | "share" | "externalize";
}
```

局部精确范围使用 `exact + selection`，不把 partial 当成较低精度；“子范围完整”和“全来源完整”分别描述。同请求引用是一项当前编码关系，不是耐久存储地址。已外置内容在当前 provision 中为 absent，恢复定位由相应 reader 能力描述。

校验规则至少包括：

- 精确需要只能由同身份、同版本、同作用域且覆盖所需范围的精确内容满足；summary/provenance 不能代替。
- 同请求引用的目标必须实际进入最终请求，精度和范围足够，引用无环且不会因后续裁剪悬空。
- 相同字节可共享编码，但不同来源保留各自身份、权限和 lineage；共享不新增引用关系之外的权威。
- 内容当前呈现、持久来源可读和长期授权相互独立；能力未知不能解释为 available。
- 用户权威、Skill 和原生 continuation 保持原拥有者与既有协议，不强制发布成 Result。

以上对象不新设公开 snapshot phase 枚举，不供模型填写，也不能成为授予读取权限的通用句柄。

### 6.2 统一入口与内部职责

增加内部 `runtime/context-projection.ts` 作为统一入口，按职责组织纯函数：

1. 从已有记录和阶段声明收集需要及理由。
2. 核对当前身份、版本、授权和能力描述。
3. 匹配需要与当前可提供内容，选择驻留和共享方式。
4. 校验缺口、恢复、原生约束和最终请求映射。

不预先拆成多个框架或服务；当职责与测试边界需要时再拆文件。领域判断、业务字段路径和 SQL 语义由应用或既有生产者声明提供，不进入通用投影规则。

执行、评估和恢复共用约束，不共用全部历史。各阶段拥有者追加候选、标准、失败边界等必需项。首期把既有 required 集合按精确需要保留，之后才根据明确契约细化为 provenance 或范围需要。

## 7. 可信恢复能力与存储保留

RunService 在同一决策边界内根据当前 grant、Result scope、reader、参数 resolver、后端状态和 adapter 能力构造恢复能力描述。直接调用和旧宿主缺少这些事实时，保持 current 路径或逐项禁止新释放，并诊断能力缺口；不能根据工具文案或模型声明补造。

| 内容种类 | 能力核对重点 | 不足时的处理 |
| --- | --- | --- |
| Result 正文及子范围 | 已提交 payload、版本/hash、view/selection、授权、后端可达及保留 | 不新增提前退出；读取失败返回具体缺口 |
| 生产交换 | 原调用、事件/历史 entry、原 Result 关联、完整回执及可定位索引 | 不能用 Result 根正文替代整段交换 |
| 精确工具参数 | 原参数或引用 resolver 实际可用，范围与完整性可核对 | 参数投影不能标记为精确参数可恢复 |
| 恢复请求载荷 | 当前恢复请求提供的受控载荷、页和预算 | 保持恢复指针命名空间，不自动转成 Result JSON Pointer |

能力描述至少区分 availability、authorization 和 retention 的 available/unavailable/unknown 或相应现有状态。只存储可引用的授权版本/作用域，不保存凭据。能力快照不是长期授权，取回时必须重新检查。

不每轮额外探测远端或重读完整正文。优先使用执行持久化回执、正式 reader 和存储保留契约；无法证明可用时保持 unknown。异步长期历史 ingest 不是执行热路径提交完成的替代物。

对可能 TTL 清理的原文，先在现有归档/清理机制中保证活跃 Run 保留或加入受保护引用，再允许提前退出。若保证尚不存在，该后端不进入试验路径。本方案不新建通用租约系统；确需存储改造时另行设计迁移、清理及故障回归。

正文恢复只能执行读取，不能重放原工具，尤其不能重放写入。授权撤销立即生效，既有投影、摘要、引用和旧呈现记录均不能恢复旧权限。

## 8. 首批优化内容

### 8.1 同请求精确内容共享

先测量 bound Result、current evidence、timeline 和评估输入的实际重复。用 Result 身份、payload hash、view、selection、版本和授权核对窗口；内容编码共享继续复用 `projectEvidenceContext` 等现有能力。

共享从单块现有编码扩展到新的装配位置时，必须明确本请求引用根和目标保留关系，不能让局部 JSON Pointer 误指向另一个块。仅做最终投影共享，不先缩减 BoundResultPreparation，也不跨请求持久化共享地址。

原始文本含非规范 JSON、重复键、空白差异或不安全数值时，保持可逐字还原的原编码。NULL、false、0、空串和空容器不与 missing 混淆。用户原始权威和当前精确 Skill 继续遵守原契约。

当前请求的实际范围、正式完整准备记录和发布核验分开保存；目录卡不能代替现有非空精确窗口。独立评估重新授权并核对当前范围，不能继承执行阶段的“读过”结论。

### 8.2 读取覆盖、目录与导航

精确值、coverage/缺失事实、导航诊断分别投影。同源、同版本、同 scope、同范围单位的覆盖才可无损合并；数组、属性和字符范围不能互换。

保留有用 nextRead、values_omitted/partial、未解缺失、当前版本失效和纠正入口。成功读取一个子选择不证明父对象或全部来源完整。已闭合且无当前需要的导航明细可退出，但省略内容必须有真实受控目录查询和读回验证。

禁止以 `slice(-N)` 代替生命周期。对目录筛选保留计数及定位说明，但计数不当作已读取内容。必要 coverage 无法无损压缩且超预算时明确容量失败，不制造 complete。

### 8.3 有限生命周期试验

正常退出先限于三类：

1. 同授权、同版本、同选择的可证明重复读取，所需精确值仍由保留项提供。
2. 被正式新版本替代且无当前精确依赖、无未决历史冲突需要的旧读取。
3. 已有可核对显式承接，当前项仍提供必要值与来源的历史细节。

不同来源、仍有效且无明确承接的累积读取，不按年龄、下一轮调用或未被引用自动驱逐。容量压力沿既有受控外置路径处理，缺口保持可见。

失败写和未知效果继续受原保护。已确认写入的大参数正文放到后续独立试验：必须效果已知、实际回执完成必要交付、精确参数可恢复、无当前正文需要，并满足原生约束。

## 9. 请求装配顺序与 Shadow

### 9.1 一次请求的顺序

1. 获取同一决策边界内的正式状态、事件 watermark、授权、Skill、绑定和能力事实。
2. 构造当前视图与工作集；阶段拥有者提供必需项及保留理由。
3. 分别决定语义保留、精确正文驻留和原生交换保留，生成读取缺口或无法满足原因。
4. 装入必要内容，复用授权窗口，执行同请求无损共享，保留所需批次及 continuation。
5. 生成 Runtime 动态区、导航和目录，同步维护 sections、legacy content 和 digest。
6. 用同一布局编码器估算完整请求；必要时走既有容量措施，并重新校验需要与实际提供是否一致。
7. 状态/授权/Skill 在异步装配期间变化时按既有 fence/revision 重新装配或拒绝；不能发送旧决定。
8. SDK/transport 最终核对来源映射、引用、角色、配对、尾部和容量，再发起请求。
9. 沿原请求/事件/checkpoint 路径记录响应与提交关联，供下一决策派生呈现事实。

摘要仍为容量手段，不能证明语义无损、授权有效或任务完成。当前必要内容无合法表示时明确失败。

### 9.2 Shadow 的承诺和限度

`shadow-v1` 仅计算候选决定和有界差异；实际消息、tools、预算、epoch、前缀、reader 调用及模型调用次数均保持 current。Shadow 不得改变参与 current 的对象、缓存键和状态，也不得为获取候选能力额外探测工具或远端服务。

分别检查：实际请求与 current 等价；候选决定可解释；诊断和候选计算的 CPU/内存/存储开销可接受。Shadow 缺少新呈现凭据时将候选标为证据不足，不推断已可释放。

Shadow 通过只证明观察路径不改变行为，不能证明释放后的业务安全。后续启用必须通过读回并实际使用、独立评估和发布等验证。

## 10. 各阶段、历史与旧宿主兼容

| 消费路径 | 共用约束 | 保留的阶段边界 |
| --- | --- | --- |
| 会话解析与初始规划 | 正式来源、授权、版本及有界选择 | 新目标不默认导入全部旧结果；没有 Plan/Step 不伪造授权 |
| 执行及下游 Step | 精确需要、首次交付、Result 身份与真实 reader | 显式绑定与读取覆盖不因交接扩大 scope |
| Assessment 与正式发布 | 当前授权、候选、标准和必要精确范围 | 不沿执行 native 释放结果直接选证；发布仍核验完整正式依据 |
| 恢复与评估重试 | 原失败边界、未知效果、正式来源及能力 | 当前必要恢复契约预装；历史细节才分页，读取预算耗尽报告缺口 |
| 替换叶、跨 Round/Run | 原 Result lineage、显式授权输入及当前版本 | 不继承旧步骤权限或把旧模型声明升级为事实 |
| HIL、重启和会话续接 | 从正式记录重建策略与语义依据 | 重核授权/Skill/版本；进程内 seen 标记不提供交付或读取权 |
| 直接 runAgentLoop 与旧宿主 | 新字段可选、缺失保守 | 无可信能力或必要记录时保持 current 或禁止对应新释放 |

执行→评估→发布和失败→恢复→替换叶应在首批优化中验证，不能等全部实现后再检查跨阶段安全。P4 扩大的是入口覆盖范围。

`read_result` 和 `read_recovery_evidence` 共用正式身份追溯，保留各自参数和指针命名空间。同请求引用不是 reader selector；错误只返回有限合法读取建议，不自动转址。既有恢复读取预算首期不调整，以实际覆盖和成本另行决策。

## 11. 配置、代理与 Prefix Cache

### 11.1 可选策略

在现有 RunService / AgentLoopOptions 的 `contextPolicy` 下增加可选字段，最终命名以类型实施为准：

```ts
interface ContextPolicy {
  // 既有字段继续保留；以下为新增的可选字段。
  readonly lifecycleProjection?: "current" | "shadow-v1" | "lifecycle-v1";
}
```

省略等同 current，不改变现有 budgetStrategy 和 executionHistoryProjection。新配置由 Runtime 解析并传至内部规划、执行、评估和恢复入口；独立公开入口保持可选。不是模型编辑项，也不成为供应商参数。

启用策略前持久化该 Run 的有效策略版本；重启沿原记录恢复。历史 Run 无字段按 current。未来实现不支持已记录版本时明确停止或通过显式迁移切回 current，不静默选用另一策略。

能力不足时按条目保守保留并诊断；若目标路径整体无法提供新策略保证，明确降级为 current 并记录原因。不能因为恢复字段被忽略而只发送引用。

### 11.2 布局与代理

- `promptLayout` 仍由 Runtime 统一配置，显式 Runtime 配置优先，包括 legacy；旧 provider/model 字段只保留已有读取兼容。
- `stable-prefix-v1` 保持固定规则与当前精确 Skill 在动态内容之前；`history-prefix-v1` 保持静态部分、保留历史、最新高权威尾部的布局。
- 所有投影决定、scope、revision、计数和诊断进入动态区。Skill 更新/撤权、用户纠正和历史释放立即生效，允许前缀重建。
- 从同一类型化来源构造 legacy 和 sections；修改时间、bound Result、恢复提示等追加内容时同步维护分段及 digest。估算与发送复用编码器。
- Chat Completions 与 Responses 检查最终 messages/tools 或 instructions/input/tools。历史尾部保持原生 system/developer 权威，Responses 仅首静态 system 进入 instructions；无法保持时发送前拒绝。
- 旧适配器继续完整 content，无 sections 走 legacy；非法或错配 sections 不静默降级。既有非 legacy 与 user-envelope 冲突继续在配置准入时拒绝。
- 代理只编码已组装请求时无须认识内部生命周期字段。新增跨代理能力或呈现回执时必须协商；不支持则使用 current 完整表示，保留原有大小限制及实际布局诊断。
- 不在本方案中改变 tools 排序、具名 toolChoice、strict 或布局默认值；当前 schema 和撤权不能为命中被冻结。

缓存命中 token 仍完整计入窗口。usage 明确零、未报告和已报告非零分开记录，不能把 SDK 补零当作真实零命中。共同前缀不等于真实收益证据。

## 12. 代码落点与提交边界

以下均相对于 `packages/agentloop/src/`，宿主和测试除外：

| 范围 | 主要入口 | 预计改动与边界 |
| --- | --- | --- |
| 共用投影 | 新内部 `runtime/context-projection.ts`；`current-evidence.ts`、`decision-working-set.ts`、`decision-evidence-projection.ts` | 复用需要与理由；保留原事实 reducer 和 current 输出 |
| 能力与装配 | `runtime/run-service.ts`、`context-assembler.ts`、`runtime-result-repository.ts`、`tools/result-tool.ts` | 宿主构造可信能力，禁止仅凭 schema 升级释放能力 |
| 请求呈现 | `runtime/model-streaming.ts`、`prompt-protocol.ts`、`prompt-sections.ts`、模型 adapter/transport | 类型化来源映射、最终核对、可选请求/提交关联；不改供应商角色 |
| 窗口共享 | `runtime/bound-result-preparation.ts`、`evidence-context-projection.ts`、`planning/assessment-context-projection.ts` | 先共享最终表示；不削弱准备记录或正式发布核验 |
| 目录和覆盖 | `runtime/json-read-state.ts`、`json-read-continuation.ts`、Result 目录入口 | 无损覆盖与有界导航，省略前验证受控定位能力 |
| 多阶段 | `planning/planner.ts`、`assessor.ts`、`runtime/recovery-context.ts`、`recovery-planning.ts`、`recovery-transcript.ts`、`step-result-committer.ts` | 独立需要、同源恢复与发布；不引入新 replay 决策 |
| 配置和消费方 | Local Runtime、Multi Runtime、Desktop、data-agent、Report、HR | 可选配置、旧记录、重开、真实核包与业务流程 |

提交遵循“契约 + 窄范围实现 + 必要回归 + 验证边界”。身份/交接真实缺陷、无损共享、呈现元数据和生命周期启用分开提交，不将新缓存、预算算法和默认切换混入同一批变更。

首期不要求数据库新表或公开 Result 协议变更。若现有记录无法可靠保存需要的请求关联，先独立评审可选字段或版本化迁移及恢复行为，再启用依赖它的释放。不得改写旧正式事件以补造证明。

## 13. 分期实施与准入

| 阶段 | 可审查交付 | 核心动作 | 进入下一阶段条件 |
| --- | --- | --- | --- |
| P0：事实、能力与基线 | 实际路径矩阵、源码/包/配置身份、失败签名、呈现边界及存储能力表、固定任务与测量规则 | 核实原 Action→Result→事件→请求→checkpoint；确认目标后端和真实消费方；按必要范围修复阻断缺口 | 每条首批路径可定位身份、版本、授权、提交和实际发送；测量规则在候选结果前冻结 |
| P1：统一需要与 Shadow | 内部投影决定、能力输入、有界原因与差异、开销报告 | 镜像 current；新策略证据不足标 unknown；不得产生额外 reader 或模型调用 | current/shadow 实际请求和预算等价；无状态污染，开销有测量 |
| P2：无损共享与导航 | 同请求精确共享、可查询省略目录、跨阶段验证记录 | 只消除已证明重复；保留正式准备依据和全部当前必要值 | 两协议 wire 及引用完整；执行→评估→发布、失败→恢复→替换叶通过目标仓库链路 |
| P3a：呈现与恢复凭据 | 最终来源映射、可选持久呈现元数据、原文保留保证和崩溃窗口回归 | 先在 current 路径记录并验证，不启用新增释放；核对旧记录与不支持宿主 | 目标范围可重建；中断不补造呈现、不重放效果；能力与保留可证明 |
| P3b：有限释放试验 | 显式 lifecycle-v1、三类正常退出、current 回滚 | 只启用满足完整条件的路径，缺口保守保留；读回后实际使用精确值 | 安全矩阵通过；固定有效集下历史增长不再导致已闭合正文线性驻留；目录与 CPU 增长可解释 |
| P4：入口扩展 | 规划、恢复重试、报告、替换叶、跨 Run、旧代理覆盖和例外表 | 复用统一约束，保留阶段选证与原有权限边界；大写参数另列试验 | 目标入口无隐蔽绕过；不支持路径明确 current 或禁止对应释放 |
| P5：业务对照与发布候选 | 多次完整 Run 报告、应用兼容记录、候选包/配置身份 | 固定模型、数据、Skill、评估及布局对照，包含失败样本 | 达到事先确定的质量/成本规则；未验证应用明确列出；默认调整单独决策 |

P0 只阻断缺少必要事实的目标路径，不要求先重写整个 Runtime。P1/P2 可在尚不具备新释放凭据的宿主进行观察或严格无损优化；P3b 必须依赖 P3a。

## 14. 验证矩阵与失败边界

### 14.1 必须覆盖的场景

| 场景 | 必须验证的结果 |
| --- | --- |
| 新读取首次交付、并行与乱序 | 每项必要值进入下一次实际请求；对应 call/result 正确，完整批次保留 |
| 重复/冲突 ID、未知/缺失/重复回执 | 在对应边界拒绝或保留未知，不串线、不启动额外效果 |
| 请求准备后失败、发送超时、响应后提交前崩溃 | 不把 prepared/started 升级为已呈现；恢复不重复工具执行 |
| 流式 ready、提前执行和最终响应冲突 | 保留已提交调用与效果，半响应不提供完整消费证明 |
| 精确需要但仅有外置引用 | 标为 read_required/unsatisfied；不能凭引用满足计算、评估或发布要求 |
| 同请求共享及后续预算裁剪 | 原值可逐字还原，目标不丢失、引用不悬空，业务模型实际正确使用 |
| 卸载后需要旧值 | 从原授权、同版本同范围读回并用于后续答案或产物；不只检查 hash |
| 正文/生产交换/参数/恢复载荷 | 各 reader 能力分别有效；缺 resolver、对象缺失、TTL 和断网明确失败 |
| 重启、HIL、撤权、Skill 更新 | 策略和必要凭据可重建；当前授权/正文立即生效，不复活旧权限 |
| 版本、scope 与 selection 变化 | 同文本不串来源，旧 coverage 不污染新版本；不同单位不合并 |
| JSON 边界 | NULL/false/0/空值/missing、子选择/父对象、尾页/累计覆盖含义保持 |
| 执行→评估→发布 | 评估有独立精确依据；共享与外置不绕过准备记录和提交核验 |
| 失败→恢复→替换叶、跨 Run | 失败边界和未知效果仍可见，旧输入不扩大新 scope，预算不足报告缺口 |
| 旧配置、旧事件、无 reader/能力、旧适配器和代理 | current 或明确降级，不补造元数据，不发不可恢复的引用请求 |
| 两协议、三布局、continuation 和无工具收敛 | 最终 HTTP body 角色、尾部、工具、大小、预算及来源映射一致 |
| 10/100/1,000 个历史交换 | 固定有效集测正文、目录、CPU/内存/存储；有效集本身增长时诚实报告容量边界 |

恢复能力释放后突发失效仍可能发生；验证应证明失败暴露、读取缺口保留、无副作用重放，而不能承诺外部后端永久可用。

### 14.2 回归与消费方入口

按变更边界选取并补充有意义的失败样本，已有入口包括：

- 内核：`tool-protocol-chain`、`tool-call-scheduling`、`decision-working-set`、`decision-context-lifecycle`、`context-headroom`、`read-state-continuity`、`runtime-result-contract`、`result-read-recovery`、`recovery-context-budget`、`assessment-context-projection`。
- Prompt：`packages/agentloop/tests/prefix-cache-contract.test.ts`、`history-prefix-contract.test.ts`，验证仅动态 revision/身份变化时稳定前缀不变，动态状态更新、Skill 不重复、更新和撤权生效。
- 宿主：`apps/agentloop-multi-runtime/tests/prompt-prefix-proxy.test.ts`、`packages/agentloop-local-runtime/tests/model-settings.test.ts`，验证可选配置、能力协商、旧端完整表示、重开及实际两协议发送。
- 真实应用：data-agent 大查询/跨页/跨步骤综合；Report 文档产物与修复；Desktop 纠正/HIL/重开；HR 与其他受影响应用按可访问程度验证。

真实应用须核对运行服务加载的实际核包和配置。类型检查、构建、mock、合成源与健康检查不代替业务验收。无法运行的应用逐项标为未验证，说明剩余契约风险。

### 14.3 已有失败与本次验证边界

第一版记录的提交前检查为：六个定向内核文件 91 项、89 通过、2 失败；proxy/Local 设置 25 项通过；内核构建和 Local/Desktop 类型检查通过；Multi Runtime 严格类型检查存在诊断。

工具协议补强文档另记：专项 21/21、定向 132 项中 2 失败、宽回归 392 项中 16 失败、Multi Runtime 28 条诊断。两份记录覆盖范围不同，不相加，也不将名称相同的失败解释为细节必然相同。

本版未重跑上述检查。P0 保存当前环境、命令、失败名称及错误细节，识别 fixture、真实行为和时序问题。阻断本方案目标路径的失败独立修复；不得删断言、放宽发布规则或把 baseline 失败算作通过。

## 15. 观测、经济性与验收规则

### 15.1 有界诊断

复用 `context.assembled`、评估选证、请求组成、实际 usage 和 cache 诊断，增加版本化字段。按阶段记录策略、保留/共享/外置数量、原因、恢复未知/不可用数量、请求映射覆盖率、读取缺口、额外 reader/摘要调用和前缀追加/重建原因。

输入组成采用互斥类别：固定规则、Skill、schema、当前权威/状态、精确证据、导航/目录、原生历史、摘要及 continuation。同一嵌套内容不重复计入总量；记录最终编码字节及整体估算，不伪装为逐字段精确供应商 token。

投影、能力解析、归约、共享及诊断的 CPU/内存/持久化开销单列。发布报告保留全部失败；生产诊断仅保存有限内部引用、摘要和计数，不记录正文、参数、凭据、私有推理或任意用户路径。

### 15.2 对照规则

固定模型/provider、核包、Skill、工具与授权、评估方式、布局、数据/目录快照、执行器和持久化后端。样本数、重复次数、质量门槛及可接受性能波动在 P0 测量后、查看候选结果前确定。

至少区分 current/legacy、current/headroom 和 lifecycle/headroom；采用相同布局和对应配置进行比较，不把同时变更预算或模型的结果归因于生命周期。需要比较布局时单列实验。

每组报告：

1. 业务正确率、证据完整性、约束保持、越权、未知效果和重复副作用；`completed` 另列，不代替业务正确。
2. 全 Run 输入/输出 token、模型轮次、总耗时、额外读取/摘要/恢复成本和工具执行次数。
3. usage/cache 数据覆盖率、明确零/未知/已报告值、样本范围及阶段明细。
4. 固定有效工作集下无关或已闭合历史增长的输入曲线，以及有效信息本身增长时的容量行为。
5. CPU/内存/存储和尾部时延，不能只报告模型请求节省。

没有完整 usage 与价格时不估算费用。释放造成前缀重建时，将增加的未缓存输入与后续节省一并计算。单次最快请求、合成检索和机械还原不能替代真实业务质量。

验收要求零新增越权、必要证据静默丢失、错误完整性和重复副作用；质量、轮次、时延及 token 均报告。某个场景退化不能用平均节省掩盖，修复或保持试验配置。默认启用不随功能合入自动发生。

## 16. 回滚与实施交付

关闭试验时回到 current，从正式 Result、事件和当前授权重建输入，不依赖试验模型摘要恢复事实。显式切换策略时重建 projection/epoch，保留已提交效果、预算和失败计数，重新核对 Skill、授权及版本。

出现必要值丢失、悬空引用、完整性扩大、越权、未知效果重放或供应商协议非法时，停止扩大对应分支并保留失败样本。若原文已不可读，回滚也不能补造内容，须明确报告缺口；因此原文保留是提前释放的前置条件。

新可选字段允许旧 reader 忽略，但旧宿主只有在能沿 current 完整重建时才能续跑；不能仅因为字段可忽略就假定其能接管新策略 Run。

全历史归约若测得瓶颈，可在后续用事件 watermark、reducer、授权、Skill 和绑定版本缓存派生结果，另行验证增量与全量等价。缓存必须可丢弃，不承载事实或权限，不与首期释放同时引入。

每个实施交付应包含：实际改动及公共契约、受影响消费方与兼容措施、源码和运行包身份、执行过的验证及失败、未验证路径、候选配置及回滚方式。源码修改、构建、安装、重启和部署分别记录。

## 17. 依据与参考边界

仓库契约依据：

- [统一 Runtime Result](UNIFIED-RUNTIME-RESULT-CONTRACT.md)、[当前决策工作集](KERNEL-DECISION-WORKING-SET.md)、[当前精确证据](KERNEL-CURRENT-EVIDENCE-20261125.md)、[内容生命周期](KERNEL-CONTEXT-LIFECYCLE-20261125.md)。
- [工具执行链路审计](tool-protocol-execution-chain-audit-20261208.md)、[工具协议补强及验证边界](tool-protocol-chain-hardening-results-20261209.md)。
- [容量验证](context-headroom-results-20261207.md)、[读取连续性](read-state-continuity-results-20261207.md)、[Result 读取恢复](kernel-result-read-recovery-results-20261208.md)。
- [Prefix 实施方案](context-compression-prefix-cache-implementation-plan-20261204.md)、[长历史布局结果](history-prefix-implementation-results-20261205.md)、[仓库工作约定](../AGENTS.md)。

外部架构审查中的执行提交、呈现和释放契约，以及精度/驻留分离建议已吸收；其中尚未核实的仓库判断不作为实现事实。OpenHands、Deep Agents、Letta 和 Anthropic 的参考路径保留在第一版；本次未重新在线核实。实施引用时记录 commit/path 与适用边界，不借外部 benchmark 宣称 AgentLoop 收益。
