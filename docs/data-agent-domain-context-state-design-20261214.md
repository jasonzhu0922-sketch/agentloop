# Data Agent 固定领域上下文状态设计

状态：设计提案，尚未实现。

## 目标与边界

本设计解决 Data Agent 如何在多轮执行中维护一份结构固定、内容动态的领域状态，并把当前状态提交给 AgentLoop，使后续决策可以接着已有进展工作。固定的是字段语义、来源规则和更新规则，不是查询步骤或任务拓扑。

Data Agent 拥有问数领域记录及其投影：语义选择、局部查询工作项、准备绑定、执行尝试和问数结果关系。AgentLoop 拥有 Run、用户权威、Plan/Step、Action、Result、事件、授权和 Assessment。双方通过同一 Run/Action/Result 身份和版本化来源关系连接；领域投影不成为第二套 CanonicalRunState，也不构成授权或完成证明。

设计目标是让每次模型决策直接看到当前目标、有效口径、已有结果、失败和剩余缺口；让 Data Agent 不要求模型额外维护一份自然语言状态；让历史恢复能从已提交事实重建关系；让精确内容是否已提供、还需读取、不可读取或未知可核对。

## 启用开关

由所属 Agent Runtime 在 Run 创建时配置，模型不能自行打开或关闭。multi-runtime 每个 Agent module 注册自己的状态 writer/projector；Run 协议固定对应的 `agentId`，内核不在多 Agent 之间共享一个 provider。当前开关为：

```ts
domainContextMode: "off" | "focused"
```

- `off`：无领域状态写入或动态投影，保持旧行为。
- `focused`：要求注册与当前 Agent 身份一致的受信任 `DomainContextProvider`；已提交工具结果后由该 Agent 的 writer 更新状态，每次执行模型决策前由同一 provider 生成投影，内核验证扩展 ID、Run scope、来源/需要映射和大小后，将其作为动态 Runtime section 呈现。

开关值随 Run 配置保存，用于恢复和重开。旧 Run 缺少该字段时按 `off` 处理。`focused` 只提高当前领域状态在决策上下文中的相关性和优先级，不改写用户权威、Kernel 授权、阶段职责或正式完成条件。若领域内容缺失会阻止某项交付，阻断规则必须由相应应用/Skill 的评估契约明确声明。

Runtime 配置和模型 Prompt 布局是两个独立选项。开启领域上下文不得隐式切换 `promptLayout`，不得把开关作为供应商参数传出。

## Data Agent 维护的固定结构

建议 Data Agent 对外投影使用 `data-agent.domainContext/v1`。结构是派生视图；其每个事实必须能回溯到正式 Run 状态、Data Agent 自己的正式记录或已提交 Tool/Result 回执。

```ts
interface DataAgentDomainContextV1 {
  schema: "data-agent.domainContext/v1";
  basis: {
    runId: string;
    intentId?: string;
    canonicalRevision?: number;
    domainRevision: number;
    phase: "planning" | "execution" | "assessment" | "recovery";
    throughCheckpoint?: string;
  };
  goalBindings: GoalBinding[];
  adoptedSemantics: AdoptedSemantic[];
  openSelections: OpenSelection[];
  queryWork: QueryWorkItem[];
  results: QueryResultFact[];
  openIssues: DomainIssue[];
  currentNeeds: DomainNeed[];
}
```

首版字段建议如下：

| 区域 | 作用与来源 |
| --- | --- |
| `basis` | 投影所依据的 Run、目标/意图、阶段、领域 revision 和最后一个已处理提交检查点。用于发现过期投影，不是事实或授权。 |
| `goalBindings` | 将问数目标、交付要求关联到 CanonicalRunState 中真实的 `intentId`/`targetId`。不复制并改写用户原文。初始规划没有 Plan/Step 时仍使用真实 intent/task scope。 |
| `adoptedSemantics` | 已选业务定义、实体/主体、期间、粒度、单位、筛选、selection 依据、目录/定义版本及其选择动作。候选不进入已采用区；准备成功只证明绑定可用，不证明业务选择正确。 |
| `openSelections` | 尚未裁定的候选、歧义和待确认判断；保留提出者、依据与关联目标。不得用准备/执行成功自动关闭业务歧义。 |
| `queryWork` | 应用级局部查询工作项及其目标、语义绑定、依赖和尝试。它不是内核 Step；一个交付目标可对应多个查询，一个查询可有多次准备/执行尝试。 |
| `results` | 已提交的 Runtime Result / Data Agent 结果身份、实际查询范围、目录版本、完整性、关键观察和读取能力状态。区分完整结果存在、当前视图已提供的范围和仍需读回的范围。 |
| `openIssues` | 区分工具/数据源故障、业务判断未决、证据不足和正式 Assessment gap；每项标出拥有者、来源、影响目标及当前状态。 |
| `currentNeeds` | 当前阶段需要精确提供的源/版本/scope/selection、所需值或范围、直接提供/受控读回/unknown 状态。由当前阶段和应用/Skill 契约决定。 |

查询工作项 ID 使用 Data Agent 命名空间并在 Run 内稳定。首个准备动作可由服务端创建 ID，并在回执中返回；后续基于 `base_execution_context_id`、准备上下文和正式动作关联到同一工作项。若分支无法无歧义归属，应保留为未归属尝试并报告关联缺口，不能依自然语言相似度合并。模型确需决定分支关系时，通过正常工具参数明确给出，不能另设一个“更新进度”轮次。

## 状态的正式来源与写入规则

Data Agent 的状态由已提交事实增量更新，再通过 reducer 生成当前固定结构。不得让模型提交一整份可覆盖状态 JSON 并把它直接当作事实。

| 状态变化 | 正式输入 | reducer 可得出的内容 | 不得推导的内容 |
| --- | --- | --- | --- |
| 目标或用户要求更新 | Runtime 接受的用户消息/CanonicalRunState 新 revision | 当前有效目标绑定；旧投影保留为历史依据 | 未接受的用户文本不是当前目标 |
| 语义候选被选择 | Data Agent 正常工具调用参数中的候选 ID、selection evidence 和所属 checkpoint | 一项选择声明；来源定义及版本 | 候选出现、被引用不等于已采用 |
| 准备成功/失败 | 已提交的准备工具输入和结果回执 | 准备绑定的可用状态、版本和诊断 | 成功不证明口径正确；失败不自动撤销既有成功 Result |
| 查询成功/拒绝/失败 | 已提交的工具调用/结果配对及 Result 身份 | 实际范围、参数、完整性、故障分类、结果关系 | SQL 意图不等于实际执行范围；失败不等于空集 |
| 读取精确结果内容 | 受控 reader 的正式读取回执及其范围 | 本轮已提供的精确范围和剩余范围 | Result 存在、路径可见或摘要存在不等于模型已收到正文 |
| 模型的业务判断 | 有明确 schema、Run scope 和依据的正常决策提交 | 待核验的领域判断及其证据链 | 自述不能成为授权、执行事实或 Assessment 结论 |
| Assessment/用户澄清 | 正式 Assessment 或已接受用户决定 | 对应阶段拥有的正式结论/约束 | 执行阶段的“证据足够”声明不能代替独立 Assessment |

Data Agent 仍由可信服务端维护并持久化领域记录。每次执行模型决策时，内核通过 `DomainContextProvider.project` 读取最新投影，并把当前 Run scope、CurrentDecisionView 和已提交工具回执提供给宿主 reducer。内核不会从模型文字写入业务状态，也不持久化完整外部领域 payload。

领域投影使用如下公开类型：

```ts
interface DomainContextProjection {
  schema: "agentloop.domainContextProjection/v1";
  extensionId: "data-agent";
  scope: DomainContextScope;      // 必须与本轮 projection input 完全一致
  revision: string;
  content: string;
  sources: ContextProjectionNeed[];
  needs: ContextProjectionNeed[];
}
```

`extensionId` 必须与宿主注册项一致；projection scope 来自请求参数，投影输入中的 tool evidence 仅包含已提交结果。内核检查 schema、来源/need 列表、ID 唯一性和有界大小；完整来源授权、记录耐久性和业务归约仍由宿主负责。projection 不并入 CanonicalRunState，也不给扩展字段增加内核语义。

Data Agent 在它自己的正式提交边界追加幂等状态记录，并以已提交 checkpoint/ToolCall ID/Result 身份作为重建依据。Runtime 当前接收的是宿主生成的投影，而不是完整的扩展写 payload。后续如需把扩展更新索引纳入 Runtime 事件，事件应只保存有界的 owner、revision、来源 ID 和 digest 元数据；不可把完整查询正文或业务数据写进通用事件日志。

每个 Run 都有一个 Run 级写入区域：所属 Agent 的 `updateAfterToolCommit` 回调在 Runtime 提交 `tool.result_committed` 后执行；Agent 先原子地更新自己持有的状态 store，再返回 `DomainContextUpdate` 元数据。外部宿主也可调用 `RunService.writeDomainContextState(actorUserId, update)` 提交同一类型的更新。RunService 校验 owner、focused 标记、extensionId 和 intent scope，仅把 ref/revision/source IDs/digest 等有界元数据记入 Run 事件；完整投影正文仍留在 Agent store。

writer 或 Runtime 元数据记录异常时，内核不更新本地更新前沿，标记上下文 stale，并继续执行已提交动作和后续模型轮次；投影读取异常时沿用上一份可用投影并标记 stale，没有旧视图时向模型呈现 unavailable 状态。失败诊断不包含领域 payload。Agent writer 必须幂等、原子；Runtime 事件写入失败后，下次投影从该 Agent 的正式 store 与已提交回执重建。

## Data Agent 内部组件与处理路径

Data Agent 实现四个逻辑职责，可先放在现有 semantic retrieval 服务附近，不要求马上拆成独立服务：

1. **事件适配器**：消费 Runtime 已提交的用户更新、工具调用/结果、Result 读取和 Assessment 关联；以原始 Run/ToolCall/Result 身份为输入，不解析最终 Prompt。
2. **领域归约器**：把正式输入归约成 `data-agent.domainContext/v1`。按 source revision、catalog revision、selection 和 scope 保留事实身份；保留失败尝试和未知效果。
3. **持久化/重建层**：保存带版本的追加记录或可靠 checkpoint，提供从提交事件重建投影的能力。`PreparedContext`、discovery、Result handle 等临时 Map 句柄仅是运行能力，不是耐久状态；重开 Run 时由原拥有者重新核验，不能由领域投影恢复资格。
4. **阶段投影器**：根据 `phase` 和应用/Skill 声明的 needs 输出本阶段紧凑 view 与来源映射。规划、执行、评估、恢复各自独立选择证据，不共用一个“已消费”布尔值。

Data Agent 的状态维护调用链：

```text
Data Agent 工具动作
  -> Runtime 执行授权与提交 Tool 结果
  -> AgentLoop 提交 tool.result_committed
  -> 当前 Agent Runtime 调用所属 Agent module 注册的 updateAfterToolCommit
  -> Data Agent 校验 scope、来源和幂等键，在自己的耐久存储追加事实记录
  -> Runtime 尝试保存有界 revision/ref/digest 元数据；异常时标记 stale，不阻断流程
  -> 下一个执行模型决策边界调用同一 Agent 的 DomainContextProvider.project
  -> AgentLoop 校验 projection 并装入动态上下文
```

不增加模型专用的 `save_state` 工具或周期性维护轮次。领域关系优先从正常 `discover/prepare/execute/read` 工具输入和回执得到；只有正常业务工具无法表达、且确实影响后续决策的业务判断，才增加最小类型化决策输入，并把它作为有来源的“模型判断”而不是程序事实。

## Data Agent 视图示例

```json
{
  "schema": "data-agent.domainContext/v1",
  "basis": {
    "runId": "run-123",
    "intentId": "intent-1",
    "canonicalRevision": 4,
    "domainRevision": 9,
    "phase": "execution",
    "throughCheckpoint": "checkpoint-18"
  },
  "goalBindings": [{ "targetId": "target-amount", "status": "open" }],
  "adoptedSemantics": [
    { "kind": "metric", "ref": "metric.amount", "revision": "catalog-7", "selectionEvidence": "toolcall-6" },
    { "kind": "period", "value": "2026-11", "source": "user-intent" }
  ],
  "openSelections": [],
  "queryWork": [
    { "id": "data-agent:query-1", "targetIds": ["target-amount"], "status": "completed", "attemptIds": ["toolcall-12"] },
    { "id": "data-agent:query-2", "targetIds": ["target-count"], "status": "failed", "attemptIds": ["toolcall-15"], "issueIds": ["issue-2"] }
  ],
  "results": [
    { "resultId": "result-4", "queryWorkId": "data-agent:query-1", "complete": true,
      "provided": { "scope": "all rows", "selection": "all", "precision": "exact" }, "sourceToolCallId": "toolcall-12" }
  ],
  "openIssues": [
    { "id": "issue-2", "kind": "remote_execution_failure", "queryWorkId": "data-agent:query-2", "status": "open", "sourceToolCallId": "toolcall-15" }
  ],
  "currentNeeds": [
    { "targetId": "target-count", "need": "successful exact query result", "satisfaction": "unsatisfied" }
  ]
}
```

示例只说明结构和身份关系，不规定具体 SQL、指标或业务流程。金额结果保留为成功事实；数量失败仍然是缺口。模型可以基于诊断决定如何继续，不能因为存在一个成功分支就把整个目标标成完成。

## ContextAssembler、长度和前缀缓存

领域视图通过类型化 Runtime sections 注入当前配置所指定的动态区域，保持 `RuntimePromptSections` 与 legacy content 同源。领域 schema 的静态说明可留在应用 Skill/稳定规则中；每轮状态、revision、结果和缺口属于动态内容，不能放在固定规则或精确 Skill 正文之前。

每个阶段只提供当前需要的字段。关键精确值直接可见；其余内容用声明了根、范围和 selection 的来源引用；引用不能代替需要的精确内容。不得仅凭固定结构存在、年龄、未引用或缓存收益释放正文，也不得因 `focused` 开关降低完整性要求。

`stable-prefix-v1` 下 Runtime 动态状态在历史前，领域 revision 改变可能导致其后历史不能共享前缀；`history-prefix-v1` 下最新动态状态位于保留历史之后，适合评估长历史复用。遵循 Runtime 已选布局，不在 Data Agent 自行切换。缓存命中不能从相同文本/哈希推断，缓存 Token 仍计入窗口。诊断只记录有界来源、范围、revision、字符/token 计数和状态，不记录凭据、私有推理或不必要的结果正文。

## 恢复、撤权与不确定状态

- Run 恢复后先按 extensionId、Run/intent scope 和 canonical revision 重新验证扩展记录，再从正式事件或可信持久层重建投影。
- 目标修订时，按新目标重建适用关系。旧查询、结果和失败作为历史进展保留，但不因目标相同而自动把旧局部选择认作当前选择。
- 目录/语义版本变化只使受影响的绑定过期；不可影响的正式 Result 仍按其自身 source/version/scope 评估。
- 权限撤销立即生效。保留 Result 身份不等于可读；必须由 Result repository/reader 重新确认当前授权和可读范围。
- 无事件、检查点截断、跨代理丢失身份映射、写扩展记录与接收 Runtime 提交之间发生崩溃时，状态保持 `unknown`/`stale`。不得从摘要、工具 schema、旧成功或模型陈述补造 `available`。
- 外部系统拒绝但原因无法归属到 SQL/绑定时，保留为数据源/远端故障；不通过修改业务状态把它解释为空结果。

## report-agent 与其他 Agent 的复用

Data Agent 的接口形态可作为扩展上下文公共接入契约的首个外接消费方。multi-runtime 的 `createAgentRuntime` 每个 deployment/agentId 建立独立 RunService。模块只能注册 extensionId 与自身 agentId 一致的 writer/projector；不同 Agent 使用独立 store 和状态 namespace，不会共享 projection。Report Agent 可以投影目标—Skill—来源回执—产物注册—核验关系。其既有 `PlanningExtensionContext` 继续负责规划时的应用约束，不替代执行中动态状态。

内核只通用处理身份、版本、scope、needs/provisions、呈现和恢复能力；指标含义、SQL 来源、报告 Skill 或产物业务字段由 Data Agent、report-agent 或 Skill 声明。旧宿主未协商该能力时继续完整 legacy 路径；不能理解协议版本时拒绝启用 focused 模式并给出明确诊断，不能静默只发送引用或不完整视图。

## 分阶段落地与验证

1. **契约样例与离线归约**：固定 schema、事件类型、scope、revision、幂等键和未知状态规则；从已有 Tool/Result 记录构造领域视图，不接入模型。
2. **Data Agent 单 Run 写入与重建**：先验证候选/采用、成功/失败、多个分支、用户修订、结果读回范围、重复提交、重开和授权撤销。所有派生投影都能从正式来源重建。
3. **AgentLoop focused 开关**：增加可选 per-Run 配置和扩展能力协商；无 provider 旧路径完全兼容；校验扩展更新的身份、提交次序、来源与范围。
4. **端到端问数验证**：固定模型、目录快照和问题，覆盖简单直答、多查询、部分失败保留成功分支、恢复、Assessment 与跨 Run 绑定。核对实际动作遵守目标/期间/筛选，不只核对最终答案或字段仍在。
5. **长度/缓存独立评估**：比较完整 Run 的正确性、无效修正、轮次、时间、输入/缓存 Token、阶段正文增长、重复量、精确范围、读回和实际使用；分别区分源码测试、候选包、安装重启、供应商真实请求和业务验收。
6. **report-agent dogfood**：沿相同协议接入一个有真实来源和多个产物的报告流程，验证内建 Agent 不需 kernel 领域特例且交付/注册契约保持兼容。

单个失败样本不能作为领域专用内核分支的依据。没有足够真实 Run 统计前不新增正文释放策略、不改变默认 Prompt 布局、不声明 Token/缓存收益已成立。

## 当前内核实现与未实现边界

- AgentLoop 现有 `CanonicalRunState`、`CurrentDecisionView`、`DecisionWorkingSet`、`tool.result_committed` 和 ContextAssembler 是内核正式状态、提交及装配的复用基础。新增的 `DomainContextProvider`、`DomainContextProjection`、`DomainContextUpdate`、`RunService.writeDomainContextState`、`domainContextMode` 和动态 `runtime.domain-context` section 提供 Agent 隔离的读写接点。
- 新 Run 将 `{ mode: "focused-v1", extensionId }` 固定在 `executionProtocol.domainContext`；恢复必须重新注册相同 extensionId。旧 Run 缺字段继续关闭。multi-runtime 从 Agent module contribution 注册 writer/projector；直接 AgentLoop 调用也可显式传入 mode/provider。
- 当前 provider 已接入执行模型决策边界。初始规划、独立评估和 Recovery 尚未接入该 provider；它们不能因执行接入而被视为已覆盖。
- Data Agent 当前已有 `scenario-binding` 宿主执行约束、`PreparedContext`/`ResultHandle`、semantic retrieval receipts 和 `queryObservationAdapter`。它们证明了若干领域来源存在，但没有构成完整的耐久领域 reducer、按阶段状态投影或 per-Run focused 开关。
- report-agent 当前 `reportPlanningExtensionContext` 是 Planner 扩展上下文，不是动态领域状态写入机制。
- Data Agent durable reducer/revision store、report-agent 接入和 multi-runtime 写入 API 路由仍待实现及验证；当前内核 API、module contribution 接点和执行阶段消费已提供。
