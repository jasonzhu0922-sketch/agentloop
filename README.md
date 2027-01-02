# AgentLoop

AgentLoop source code is licensed under the [Apache License 2.0](LICENSE).
Earlier releases may remain available under their original licenses; see
[`LICENSING.md`](LICENSING.md) for the migration boundary and third-party
license details.

AgentLoop 围绕用户目标执行工作，按需规划。一个 Runtime 可以装配多个助手实例，同一发布版本也可以部署到多个 Runtime。每次受理固定节点、助手、版本和存储域。内核复用正式 Action、Result 和交付回执，宿主在使用时核验当前权限。见[接入与多实例验证记录](docs/verification/agent-adapter/P7-P8.md)。

## 内核技术概览

内核围绕 **Loop 驱动执行、权威状态对齐上下文、分层管理长历史、证据支撑交付** 组织运行。模型负责理解、规划和语义判断；Runtime 负责授权、调度、事实提交、状态转换和完成边界。业务规则由应用、Skill 和 Tool 提供。

| 技术特点 | 实现方式 | 作用 |
|---|---|---|
| 多层 Loop 驱动 | Goal Loop 按需推进 Round，依赖调度推进 Step，Step Agent Loop 逐回合执行与修复 | 支持先取证再交付，并根据新结果调整后续计划 |
| 当前上下文对齐 | 从 CanonicalRunState、已提交 Action/Result 和产物版本派生 CurrentDecisionView 与决策工作集 | 让模型依据当前目标、缺口、事实和执行结果继续工作 |
| [独立上下文压缩引擎](#独立上下文压缩引擎) | 在当前授权和预算内比较完整请求，优先共享可逐项还原的重复值 | 为后续动作保留空间，保留来源、关键原值和工具回执 |
| 前缀缓存布局 | Runtime 统一选择 legacy、稳定指令前缀或历史前缀布局 | 为稳定内容提供供应商缓存复用条件 |
| Skill 生命周期 | 目录发现、按需加载精确正文、绑定版本与授权、更新或撤权后刷新 | 把工作方法与执行证据关联，避免摘要代替有效指令 |
| 统一结果协议 | Tool、Step 和 Run 使用统一 Runtime Result 身份，通过授权的 `read_result` 消费 | 支持跨步骤、跨轮次和跨 Run 复用已提交成果 |
| 可恢复执行 | 持久化 Action、checkpoint、评估、输入修订和人机交互，按正式回执与 checkpoint 续跑 | 保留失败边界和未知副作用，避免盲目重做已执行操作 |
| 宿主与领域解耦 | Headless 内核、可插拔模型/工具/存储，独立 Desktop 与云端宿主 | 在不同业务应用中复用同一套执行契约 |

下面按机制展开；[内核 README](packages/agentloop/README.md) 提供集成入口与具体配置。

当前仓库是 npm workspaces monorepo：

```text
agentloop/
├── agents/                       专业 Agent 源码、Skill、构建入口与领域测试
├── packages/agentloop-agent/     模块契约、实例装配和库存核验
├── packages/agentloop/           Runtime 内核：planning/runtime/tools/storage
├── packages/agentloop-skills/    可发布的内置 Skills 包
├── packages/agentloop-identity/  独立账号权威与共享认证协议
├── apps/agentloop-multi-runtime/ 多 Runtime 参考应用：Web、Router 与云端 Runtime Host
├── apps/agentloop-desktop/       Desktop App：标准 Local Runtime 的独立本机宿主
├── apps/agentloop-account-service/ Desktop 独立云端账号服务（本机可联调）
└── docs/                         架构、集成、运维和设计文档
```

## 应用形态与定位

[视觉设计师](agents/design-agent/README.md)由 Desktop 和 Multi Runtime 共用，[报告助手](agents/report-agent/README.md)由 Multi Runtime 装配。宿主分别选择和授权。独立验证运行 `npm run test:agents`，详见[迁移与验收记录](docs/verification/agent-host-decoupling/README.md)。

开发或优化业务助手时，从 [Agent 研发与迭代标准](docs/agent-development-standard.md) 进入。文档包括职责划分、双端验证、发布回退和可复用的案例记录。

`packages/agentloop` 是可复用的 Runtime 内核；`apps/` 目录提供不同应用形态与部署拓扑，并不是同一个服务的不同开关。Desktop 开发态也使用真实账号流程；独立账号服务的启动、共享身份与部署边界见 [Account Service README](apps/agentloop-account-service/README.md)，本机应用见 [Desktop README](apps/agentloop-desktop/README.md)。

| 入口 | 定位 | 运行边界 | 适用场景 |
|---|---|---|---|
| [`apps/agentloop-desktop`](apps/agentloop-desktop/) | **Desktop App** | 独立的本机 Local Runtime 宿主，通过 Account Service 认证，账号数据和工作区保存在设备上；界面在浏览器中运行。 | 个人设备上的本机任务与目录操作。 |
| [`apps/agentloop-multi-runtime`](apps/agentloop-multi-runtime/) | **云端多 Runtime 应用** | Router 管理云端会话、附件与调度；多个 Runtime Host 加载内核并完整执行 Run，共享执行状态和任务工作区。 | 多用户访问、集中部署与 Host 容量扩展。 |

两者各自拥有入口、配置和运行数据。Multi Runtime 的一个 Run 始终由一个 Host 完整执行，不会将同一 Run 的 Plan 或 Step 拆到多个 Host，也不支持运行中的 Run 在 Host 间迁移。Desktop 与云端不自动同步会话、附件、目录或工作区。第三方业务系统应依赖 `@zhujun/agentloop` 内核包，而不是把应用当作 SDK。

Data Agent 已在独立的 `data-agent` 项目中维护，通过内核包集成 AgentLoop。本仓库已于 2026-11-28 移除原 `apps/agentloop-data-agent` 及其专用业务维护脚本；启动、测试、业务 Skill 和数据配置由独立项目管理。历史验证文档与日志保留当时的路径和结果。

Multi Runtime 采用独立进程边界：`Router API` 只负责 HTTP 接入、身份、会话、附件、Assignment 和 Runtime 控制；`RouterService` 负责调度、容量、状态观察和持久化端口编排；`Runtime Host API` 只接收 Router 的受控 dispatch，并由 `RuntimeHostService` 驱动 AgentLoop 内核完整执行 Run。Router 与 Runtime Host 通过版本化的 `src/shared/contracts.ts` 交互，Router 不直接导入 Host 实现，Host 也不直接导入 Router 实现。

Multi Runtime Web 负责云端工作台，Desktop 是唯一的设备端宿主。旧 Local Agent 及其配对、Web 本机执行和独立发布链已退役；公共 `packages/agentloop-local-runtime` 继续供 Desktop 使用。未来远程控制通过 Multi Runtime 接入已授权的 Desktop 实现，目前尚未接入。详见[应用边界](docs/MULTI-RUNTIME-DESKTOP-BOUNDARY.md)。

可按下文启动 Desktop App 或 Multi Runtime 本地拓扑；分角色启动和部署方式见 [Multi Runtime README](apps/agentloop-multi-runtime/README.md)。

## 核心机制

AgentLoop 的执行链路是：

```text
登录用户任务
→ Skill 目录选择
→ Goal Loop：为当前 Round 制定 Capability-first Plan
→ Plan Admission / StepExecutionBinding
→ 依赖调度
→ Step Agent Loop
→ Computer / Plugin Tools
→ Canonical Evidence
→ Success Criteria + Skill Compliance Assessment
→ 修复或进入下一 Step
→ Round Result + 目标进展评估
→ 目标仍开放：基于结果规划下一 Round / 目标满足：Terminal Committer
```

Assessment 是状态提交前的结果集评估接口。新 Run 默认使用 `model`，按用户要求评估候选结果；只有宿主显式配置 `auto_approve` 时才跳过模型语义评估。新 Run 会持久化所选策略，统一编译目标评估契约；旧回执形状评估和对应开关已删除。已有 Run 保留历史记录，不自动迁移；缺少契约的历史 Run 不能继续旧评估。`auto_approve` 不代表独立语义验收。

### GoalPlan：渐进式 Round 与 Steer

- `CanonicalRunState` 维护整个 Run 的目标、约束和进展；Plan 表达当前 Round 的策略，Result 记录事实，Assessment 判断完成情况。多 Step 本身不等于多 Round。
- `RoundScope` 区分 `prerequisite` 和 `delivery`：研究轮先取得有明确完成边界和后续用途的证据，不必猜测完整交付计划；交付轮承担当前范围内的交付。每轮形成正式 Result，后轮通过显式绑定复用结果；未满足的全局目标保持开放。
- Round 完成后评估目标与开放事项，必要时启动下一轮。累计预算和无进展判定跨轮延续；仅有新 Plan 或新 Result ID 不证明进展。预算耗尽或停滞时保留部分成果和开放事项。
- 活动 Run 中发送的输入先进入会话草稿队列，点击 **Steer** 才提交给 Run。Runtime 持久化消息，并在规划、模型与工具、Step、Round 和终态等安全边界处理；进度问答保留原目标，明确的目标调整经过修订与重新准入。已发生的工具动作和回执保留，不因修订自动重放。需要澄清时进入持久化的人机交互流程。

设计与实现、升级和验收边界分别见 [GoalPlan 与 Steer 设计](docs/GOALPLAN-STEER-DESIGN.md)及[实现记录](docs/GOALPLAN-STEER-IMPLEMENTATION.md)。

### 单个 Step 的执行闭环

依赖调度选中一个依赖已满足的叶子 Step 后，Runtime 在该 Step 内运行一个有明确完成边界的闭环：

```text
领取依赖就绪的 Step
→ 建立执行上下文与 Run 授权快照
→ 模型提出 Tool 调用或完成候选
→ Tool 返回 Canonical Evidence
→ 证据进入下一模型回合
→ Success Criteria + Skill Compliance Assessment
→ 完成当前工作 / 范围内自主修正 / 按需工作变更或技术暂停
```

其中各层职责明确分离：

1. **Dependency Scheduler** 只选择尚未完成、依赖均已满足的 leaf Step；没有就绪 Step 的未完成 Plan 会被拒绝，避免死锁。
2. **Runtime Context** 为当前 Step 注入目标、依赖产物、成功标准、证据契约、可见目录、上传资源和关联 Skill。
3. **Capability Grant** 以 Run 级用户授权为工具执行边界（包括危险工具开关）；`StepExecutionBinding` 指引当前目标、优先能力和证据要求，但不会撤回已获 Run 授权的工具。上传资源、可见目录和 Skill 指令仍按 Step 隔离。
4. **Step Agent Loop** 在有界模型回合中执行“模型 → Tool → Evidence → 下一回合”。模型或 Tool 都不能自行把 Step 标记为完成。
5. **Tool / Action** 先经参数与授权校验，再持久化执行 Action；Tool 只返回结果、收据、诊断和副作用事实。
6. **Canonical Evidence** 将每个 Tool 结果持久化并投影给下一回合；成功 `load_skill` 会记录该 Skill 的激活证据。
7. **Assessment** 对完成候选核对 Success Criteria、证据契约、产物收据和已激活 Skill 的合规性；通过后才完成 Step。
8. **执行自主修正与技术续跑。** Execution 消费正式结果，在当前范围修正参数、前提和候选；能力或依赖确需变化时使用 request_work_transition 与既有 Planner。独立 Recovery Planner 已退役，技术 checkpoint、HIL、授权、版本、预算与交付核验保留。见[验证与迁移记录](docs/verification/execution-owned-recovery/20261231/README.md)。

### Step Agent Loop 的两阶段推进

这里的“两阶段”发生在**同一个已准入的 Plan Step 内**，不是把任务强制拆成两个 Plan Step，也不是让当前 Step 提前执行下游 Step。Runtime 在每个模型回合生成一个紧凑的 `loopStepFrame`，把该回合组织为：

```text
阶段一：Current Stage
  根据当前证据状态选择唯一优先动作
  （采集来源证据 / 产出或修复产物 / 验证既有产物 / 补齐证据 / 提交完成候选）
→ 阶段二：Next Stage
  仅声明进入下一动作的触发条件与目标，并交接可复用证据
→ 下一模型回合重新根据最新 Canonical Evidence 决策
```

- `RuntimeStepEvidenceState` 从已持久化的 Tool Evidence 派生 `nextAction`、缺失证据、产物状态、诊断和可用工具类别；它只投影继续当前 Step 所需的紧凑状态，而非重放完整历史。
- 当前阶段优先推进证据缺口：已有明确诊断时允许读取必要上下文、修复、重跑或验证；不会因为已存在中间文件就一概禁止写入或修复。无关的重复浏览、搜索或读取仍会被进度策略拒绝。
- 下一阶段只在其触发条件满足后才成为新的当前阶段；`handoffContract` 保留可复用输出并禁止重复动作。它不能越过当前 Step 的成功边界，也不能替代 Dependency Scheduler 对下游 Plan Step 的调度。
- 收敛或没有可用 Tool 时，Loop 切换为 `terminal_candidate`，由 Assessment 决定完成或返回定向修复，而不是由模型自行宣布成功。

当前 Round 的 leaf Step 完成后评估目标进展；只有满足整个 Run 的终态条件，才由 **Terminal Committer** 提交 Delivery 与 Outcome。

多 Runtime 部署下，Router 将不同用户的不同会话任务分派给不同的、各自加载 AgentLoop 内核的 Worker；单个任务仍由一个 Worker 完整执行，不拆分其 Plan 或 Step。设计见 [MULTI-RUNTIME-LOAD-BALANCING-DESIGN.md](docs/MULTI-RUNTIME-LOAD-BALANCING-DESIGN.md)。

### 上下文对齐：当前状态、精确证据与模型解释分层

上下文对齐的核心是让规划、执行、评估和恢复基于同一套权威记录，并按各阶段需要投影。每次调用重新装配当前所需内容：

```text
CanonicalRunState：当前目标、约束、开放缺口、计划修订
已提交 Action / Result：实际观察、执行结果与未知效果
WorkProductContext：当前文件版本、诊断、检查与交付绑定
    → CurrentDecisionView + DecisionWorkingSet
    → 当前阶段的 ModelInvocation
```

- **当前事实与历史表述分开。** 模型执行前的“准备做”不能覆盖执行后已提交的回执；旧版本文件的检查不能证明当前文件合格。模型可通过可选 `_agentloopContext` 提议解释与决策，Runtime 校验其来源和作用域；解释不会升级为用户授权或已验收事实。
- **精确值与导航分开。** 适合常驻的有界结果保留实际值；大型正文使用带 Result 身份、范围、完整性和续读位置的视图。预览、历史索引与 Result 摘要不能充当完整内容，跨 Step/Run 输入通过显式绑定和 `read_result` 消费。
- **请求与观察身份统一。** 内核根据生产者声明的有效参数、真实依赖、来源和权限签发身份，供工作集、进展、压缩与评估共用。语义未知时明确保留未知；内核不靠 SQL、字段名或输出路径猜业务等价。重复发布回执或支持文件不自动构成新事实、新进展。
- **修订保持连续性。** 用户原话、Run 参考时刻、已准入条件和结果来源保留各自身份。Execution 发现正式解释与证据冲突时返回原 Resolver；工作变更仍须准入与交付核验；重启不按新的当前日期重算旧 Run 的时间范围。

契约与边界见[决策工作集](docs/KERNEL-DECISION-WORKING-SET.md)、[请求与观察治理](docs/kernel-context-observation-identity-20261204.md)、[契约连续性](docs/kernel-contract-continuity-results-20261204.md)。

### 独立上下文压缩引擎

[压缩引擎](packages/agentloop/src/runtime/context-compression/index.ts)是内核里的独立模块，随内核运行，无需单独部署或配置。它解决的是同一份已选证据怎样放进本轮模型请求。比如多份查询结果使用相同的范围说明时，可以只写一次说明，各份结果仍直接给出数据行，并分别保留来源和版本。

1. **阶段选证，Runtime 核验。** 当前阶段决定需要哪些事实。Runtime 核验授权、版本、范围和回执，保留必要的精确值、未决失败与原生调用配对。历史何时能退出仍由既有规则决定。
2. **策略只选表达方式。** 内置策略只看到本轮选项、依赖、冲突、预算及前缀信息。策略可以在包内替换，原样策略用于对照。引擎不持有独立历史，也不增加模型调用。
3. **按完整请求比较。** 对可共享的值，内核先还原并逐项核对。内建适配器在本地通过 SDK 试编码，把工具、消息、引用说明和协议包装一起计入预算。在余量充足时优先保留稳定前缀。试算不发网络请求，也不更新缓存观测。
4. **失败时保留证据。** 方案无收益、校验失败或策略超时时保留可用的原样表达。实际发送前仍检查协议和容量。必要内容放不下时，继续走受控摘要、分批或容量错误路径。

宿主可在 `DomainContextProvider.project` 中用 `shareableValuePointers` 标明可共享的子树，在筛选完整结果前调用可选的 `measureProjection` 估算占用。宿主返回原始逻辑值和来源指针。请求内的局部引用只在对应 JSON 根里有效，不能用来读回 Result 或恢复权限。未接入的宿主沿用原有投影方式。

详见[引擎设计](docs/context-compression-engine-design.md)、[实现与验证边界](docs/context-compression-engine-results.md)和[策略与协议回归](packages/agentloop/tests/context-compression-engine.test.ts)。

### 长上下文：先投影，再压缩，原始记录可回查

`ContextAssembler` 管理执行阶段的模型输入投影，原始事件、Result、Plan、权限与验收记录保持其权威。处理顺序为：

1. **确定性投影。** 复用当前证据、写入回执和 Result 引用，减少重复正文；只有在依赖、效果、授权历史读取与模型协议均允许时，才释放已完成的原生交换。必要读取窗口、未闭合调用、未知效果和必须保留的 reasoning continuation 继续受保护。
2. **计算完整输入预算。** 系统规则、精确 Skill、Runtime 状态、工具 schema、历史及协议续接内容都计入输入；可用输入为“模型窗口 − 输出预留 − 安全余量”。Token 使用启发式估算，不能当作供应商精确计量。
3. **按完整交换分块总结。** 容量需要时，将旧历史与已有摘要增量整合为目标、约束、进展、决策、证据引用和待办；摘要输入、输出与缩减均有预算，不能切断 ToolCall/ToolResult 配对。
4. **验收后提交。** 摘要结构有效、下一次完整输入可容纳且比压缩前更小时，才提交新摘要、历史边界与 epoch。失败保留上一状态；同输入同预算的确定性失败不会机械重试。摘要不能代替 Skill 正文、批准权限或宣布完成。

Skill 的历史加载记录与当前有效激活分开管理：当前精确正文由已提交加载记录和有效授权重建，更新、撤权或正文不可用时刷新或要求重载。历史中的 `load_skill` 结果退出投影，不等于可以用摘要继续授权。

规划、恢复和评估有各自的上下文构造及输入预算准入；内建适配器还在 SDK/transport 编码后检查实际发送体，超限明确拒发。这些阶段不自动复用执行阶段的全部压缩策略，因此预算检查能阻止超限发送，不能保证任意恢复输入都能被压到窗口内。

详见[压缩与持久化契约](docs/RUNTIME-CONTEXT-COMPACTION.md)、[阶段预算准入](docs/phase-input-budget-results-20261205.md)。

### Prefix Cache：布局、容量与命中分别治理

压缩减少常驻内容；前缀布局为仍需发送的内容提供复用条件。宿主通过 `RunService.promptLayout` 或直接调用的 `AgentLoopOptions.promptLayout` 统一配置，显式 Runtime 配置优先于兼容读取的旧模型字段。

| 布局 | 供应商输入顺序 | 适用边界 |
|---|---|---|
| `legacy` | 保留旧编码布局 | 无显式配置时的默认回退；无结构化分段的旧请求使用完整 legacy |
| `stable-prefix-v1` | 固定系统规则 → 当前精确 Skill → 动态 system / Runtime 状态 → 历史 | 稳定固定指令；动态状态仍可能打断历史前缀 |
| `history-prefix-v1` | 固定规则与当前精确 Skill → 保留的时序历史 → 最新 Runtime 高优先级尾部 | 让保留且不变的历史具备复用条件；需端点支持尾部 system/developer 权威 |
| `history-prefix-v2` | 固定规则与当前精确 Skill → 当前步骤目标及验收标准 → 保留的时序历史 → 最新 Runtime 高优先级尾部 | 执行阶段可复用同一步的工作契约。当前操作绑定、授权、更新与证据仍在尾部。默认布局保持原设置 |

完整 content 与 `promptSections` 从同一份类型化区块生成。Chat Completions 和 Responses 共用布局编码与预算依据；Responses 将静态首段放入 `instructions`，当前状态尾部留在 `input`。非法分段、内容错配或 SDK 丢失尾部权威会明确拒绝；旧代理通过能力协商发送完整 legacy 降级。

Skill 更新、撤权、用户纠正、历史释放和压缩立即生效，允许重建前缀。缓存命中 Token 仍完整占用窗口。诊断区分布局、组件变化、历史追加/重建，以及供应商明确零命中和未报告 usage，哈希一致本身不是命中证据。

已有 Qwen 与 DeepSeek 长历史合成请求对照，证明该样本的缓存读取收益；时延收益因端点而异，不能推导所有任务提速或业务质量验收通过。配置未统一切换，启用前需验证目标供应商与实际应用流程。详见[长历史布局实验与边界](docs/history-prefix-implementation-results-20261205.md)及[Runtime 配置迁移](docs/runtime-prompt-layout-configuration-results-20261205.md)。

### 其他内核能力

- **Capability-first 与工具扩展。** Planner 声明 `requiredCapabilities`，Admission 解析为 `StepExecutionBinding`，Runtime 在 Run 授权范围内物化工具。支持内建 Computer Tools、Skill 执行器和可选 MCP ToolSource；GUI/浏览器驱动由宿主接入。危险 Tool 默认开启，Run/Batch 可显式设置 `allowDangerousTools: false`。
- **统一结果与交付。** Tool、Step 和 Run 使用 `agentloop.runtimeResult/v1`，关联生产者、输入、完整性和发布状态。产物检查绑定具体版本；检查证明其记录的范围，文件存在、工具成功或模型自述均不足以证明任务完成。详见[统一 Result 契约](docs/UNIFIED-RUNTIME-RESULT-CONTRACT.md)。
- **评估与有界修复。** Assessment 对照目标、成功条件、有效 Skill 和实际证据判断；支持模型评估及宿主配置的批准策略。拒绝反馈、重复失败与无进展进入修复、恢复或明确停止，结构纠正不会自动批准业务结论。
- **持久化与恢复。** Action、checkpoint、用户修订、HIL 和终态有独立提交边界；技术续跑根据正式 checkpoint 与执行器回执继续，业务修正仍由 Execution 决定。执行状态支持 SQLite 或原生 Redis；长期历史与文件归档有独立接口，切换配置不自动迁移数据。详见[执行状态契约](docs/RUNTIME-NATIVE-RECORDS-STATUS.md)与[长期历史](docs/RUNTIME-HISTORY-STORAGE.md)。
- **模型协议与观测。** 适配器承担 Chat Completions / Responses 编码、流式事件和 reasoning continuation，保留原生调用配对与能力声明。请求用量、阶段预算、压缩尝试、当前决策和缓存诊断可关联审查，运行事件通过持久化 SSE 向宿主投影。
- **可选扩展。** 内置 Skills 独立发布；记忆、连接器、模型和存储由宿主按需装配。账号认证、HTTP 路由和 Web UI 由应用拥有。

### 验证入口与当前边界

下表列出相关回归入口，具体执行结果以各实现记录为准，不表示本次文档更新重新运行过这些测试。

| 机制 | 主要回归入口 |
|---|---|
| Goal / Step Loop | [`goal-loop-contract.test.ts`](packages/agentloop/tests/goal-loop-contract.test.ts)、[`agent-loop.test.ts`](packages/agentloop/tests/agent-loop.test.ts) |
| 当前决策与工作集 | [`current-decision-view.test.ts`](packages/agentloop/tests/current-decision-view.test.ts)、[`decision-context-lifecycle.test.ts`](packages/agentloop/tests/decision-context-lifecycle.test.ts)、[`context-observation-identity.test.ts`](packages/agentloop/tests/context-observation-identity.test.ts) |
| 上下文与压缩 | [`context-assembler.test.ts`](packages/agentloop/tests/context-assembler.test.ts)、[`context-compaction-persistence.test.ts`](packages/agentloop/tests/context-compaction-persistence.test.ts) |
| 布局与发送预算 | [`prefix-cache-contract.test.ts`](packages/agentloop/tests/prefix-cache-contract.test.ts)、[`history-prefix-contract.test.ts`](packages/agentloop/tests/history-prefix-contract.test.ts)、[`phase-input-budget.test.ts`](packages/agentloop/tests/phase-input-budget.test.ts) |
| 宿主配置与代理 | [`model-settings.test.ts`](packages/agentloop-local-runtime/tests/model-settings.test.ts)、[`prompt-prefix-proxy.test.ts`](apps/agentloop-multi-runtime/tests/prompt-prefix-proxy.test.ts) |

这些机制不保证任意长任务的输入恒定、摘要语义无损或所有模型都能正确收束。当前仍有真实 Run 的恢复上下文膨胀案例，见[文档合并 Run 预算诊断](docs/run-e3b1bb9e-context-budget-diagnosis-20261206.md)。内核回归、消费方构建、真实供应商请求和应用业务验收是不同层次；支持能力以对应契约和实际验证范围为准。

## 快速启动：Desktop App

要求 Node.js 26+ 和本机 Python 3。在仓库根目录执行：

```bash
npm install
npm run build
npm run build:desktop
npm run start:desktop
```

启动器先启动本机 Account Service，再启动 Desktop；访问 `http://127.0.0.1:8796/`，注册或登录后在设置中添加模型 Provider、API Key 和模型，再显式选择模型开始任务。开发实例默认使用独立数据目录；启动参数、账号隔离、模型配置和打包说明见 [Desktop README](apps/agentloop-desktop/README.md)。当前根目录 `npm run build` 仍包含旧应用的 Web 构建；删除旧应用时需同步调整该脚本及其他依赖它的工作区脚本。

## 快速启动：agentloop-multi-runtime（多 Runtime）

要求 Node.js 26 或更高版本，且根目录已执行过 `npm install`。本地启动器会先重启并等待本机 Account Service 的健康检查，然后启动一个 Router、一个 Web 和两个 Runtime Host；Provider 密钥仅传给 Runtime Host，不会传给 Router 或 Web。Local Runtime Agent 是独立的设备进程，不会被云端拓扑隐式启动。

1. 创建多 Runtime 自有的 Provider 配置和本地密钥文件：

```bash
cp apps/agentloop-multi-runtime/config/llm-providers.example.json \
  apps/agentloop-multi-runtime/config/llm-providers.json
cp apps/agentloop-multi-runtime/.env.example \
  apps/agentloop-multi-runtime/.env
```

2. 编辑 `apps/agentloop-multi-runtime/config/llm-providers.json` 中的 Provider、Base URL、默认模型和 `apiKeyEnv`；在 `apps/agentloop-multi-runtime/.env` 填入该变量对应的密钥（例如 `OPENAI_API_KEY`）。不要把密钥写入 JSON 配置或提交到 Git。

3. 从仓库根目录启动：

```bash
npm run start:multi-runtime
```

默认 Web 地址为 `http://127.0.0.1:5174/`，Router API 为 `http://127.0.0.1:8788/`。以 4 个 Host 启动：

```bash
npm run start:multi-runtime -- --runtimes 4
```

可用 `RUNTIME_COUNT=4`、`--runtime-count 4` 或 `-n 4` 指定 Host 数量。`Ctrl-C` 会同时停止启动器创建的所有进程；端口冲突时可通过 `PORT`、`WEB_PORT` 和 `RUNTIME_BASE_PORT` 覆盖默认值。分角色启动、Docker Compose、共享 PostgreSQL/POSIX workspace 等部署方式见 [Multi Runtime 运行说明](apps/agentloop-multi-runtime/README.md)。

如需启用本机 Runtime，另行启动设备侧 Agent：

```bash
npm run start:local-agent --workspace agentloop-multi-runtime
```

它默认监听 loopback `127.0.0.1:8790`，拥有独立的设备身份、Supervisor 数据库、目录授权和本机 Runtime 状态；不要向它传递 Router/云端 Host 的 PostgreSQL、TiDB 或共享状态凭据。浏览器通过配对后的 Router 控制面使用普通 `local` 路径；只有明确的严格本地入口才使用 `strict_local`。

## 本地数据与配置

Desktop 按账号隔离本机 Run、附件、工作区及模型等配置。macOS 开发数据默认位于 `~/Library/Application Support/AgentLoop Desktop Development`；可通过 `--data-dir` 指定独立目录。模型和搜索凭据在 Desktop 设置中配置并保存在账号本机密钥库中。账号服务本机联调数据、Multi Runtime 的 `.env`、Provider 配置、数据库、附件和工作区也属于本地状态，不应提交 Git。详细路径与安全边界见 [Desktop README](apps/agentloop-desktop/README.md) 和 [Multi Runtime 运行说明](apps/agentloop-multi-runtime/README.md#存储模式切换)。

Provider 配置不应包含密钥值；部署环境使用对应的密钥管理方式。推送前可检查 `git status --short --untracked-files=all` 和已跟踪文件，确认没有误提交本地状态。

## Skills

开发自己的 Skill 请从[标准 Skill 开发与接入指南](docs/skill-development-and-integration.md)开始。可复制[对比度示例](examples/skills/color-contrast/)，执行 `npm run pack:skill -- examples/skills/color-contrast color-contrast.zip`，再把同一份 ZIP 导入 Desktop 和 Multi Runtime。

内置 Skills 位于 `packages/agentloop-skills/skills/`，由 `@zhujun/agentloop-skills` 通过 `bundledSkillDirectories()` 暴露给宿主，例如 `presentation-skill`、`xlsx`、`pdf`、`docx`、`frontend-design` 等。

Skill 加载边界：

- Planner 初始只看到 Skill 名称、描述、版本和位置。
- Skill 正文只在对应 Step 通过 `load_skill` 进入上下文。
- Assessment 对照同一版本 Skill 原文和运行证据判断是否满足。
- Package 导入会复制到用户隔离的只读 store，并在关键执行点复核 hash。

更多 Skill 设计见 [APP-DEVELOPMENT-GUIDE.md](docs/APP-DEVELOPMENT-GUIDE.md) 和 [INTEGRATION.md](docs/INTEGRATION.md)。

## API 与集成

Desktop 的本机 API 和账号边界见 [Desktop README](apps/agentloop-desktop/README.md)，Multi Runtime 的接入与部署见 [Multi Runtime README](apps/agentloop-multi-runtime/README.md)。第三方宿主可直接集成 headless 内核，参见 [内核 README](packages/agentloop/README.md) 和 [集成指南](docs/INTEGRATION.md)。

PlanTemplate 及规划生命周期插件入口已移除，接口与外部宿主的迁移边界见[移除记录](docs/plan-template-removal.md)。

## 常用脚本

```bash
npm run build
npm run build:kernel
npm run build:skills
npm run test                         # 内核、宿主与 Multi Runtime 契约测试
npm run test:unit
npm run test:kernel
npm run test:multi-runtime:contracts
npm run test:all-workspaces          # extended workspace suites
npm run typecheck
npm run build:desktop
npm run start:desktop
npm run test:desktop
npm run start:multi-runtime
npm run start:multi-runtime -- --runtimes 4
```

## 上游来源

AgentLoop 的 Runtime 设计参考并源码级核验了：

- PI Agent `58302d34e703e0453ea13bdd10c7e423589ce177`
- OpenCode `4d68d30b48a99379b2baaf597dbad576707ea36d`
- DeepSeek Harness `47f943859bef60e4160492346772ded9b24f765a`

完整映射见 [UPSTREAM-RESEARCH.md](docs/UPSTREAM-RESEARCH.md)，第三方许可见 [THIRD_PARTY_NOTICES.md](packages/agentloop/THIRD_PARTY_NOTICES.md)。

## 部署边界

Desktop App 是独立本机宿主，使用账号隔离的本机数据和工作区；开发态使用本机 Account Service，正式账号服务与安装包有各自的部署验收边界。Multi Runtime 提供 Router、独立 Runtime Host 和设备侧 Local Runtime Agent；生产多副本需要共享状态库和工作区、fenced lease、独立 Worker 以及受部署环境管理的鉴权与密钥。本机 Local Runtime 数据不与云端状态库混用。SQLite 不适合放在 NFS/RWX 卷上供多节点共享。

详细架构见 [ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 本机内核发布

独立的 report-agent 和 data-agent 可一次性绑定本机发布通道。之后在本仓执行 `npm run release:kernel`，再正常重启消费服务，即可使用已发布快照；无需再次复制 tgz 或修改消费端依赖。构建不等于发布。绑定、依赖隔离、回滚与验证见 [本机内核发布通道](docs/KERNEL-LOCAL-RELEASE-CHANNEL.md)。
