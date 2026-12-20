# 上下文与工具契约结构范式

日期：2026-12-16。状态：顶层设计规约；P0 基线完成，P1 影子测量已加入，真实工具集合尚未裁剪。本文件定义目标结构、迁移边界与验收条件。

## 1. 目标与研发边界

AgentLoop 应让每个阶段只看到完成该阶段决定所需的最小充分信息。当前模型请求中，正式事实、派生摘要、能力目录、工具教程、当前状态和历史记录存在多层组装；减字只能缓解表象，结构必须确保同一事实只在其拥有者维护、同一规则只在一个契约位置维护、Runtime 可确定的绑定不重复交给模型。

这是研发中的系统。实施时可一次性更改当前 Prompt、工具及持久化形状，直接迁移所有实际消费者并删除旧路径。不新增旧协议兼容层，不做新旧双写/双读，不静默回退。该边界只覆盖本方案实际修改的结构，不顺带删除无关功能。正式事实、授权、安全、来源及业务交付要求继续有效。

范式来源为仓库根目录 [AGENTS.md](../AGENTS.md) 的“上下文与工具契约结构范式”。本文件补充具体数据流和分期。

## 2. 结构模型

```mermaid
flowchart LR
  F[正式拥有者<br/>CanonicalRunState / User-HIL / Plan / Action / Result / Grant / Assessment]
  D[按阶段声明需要<br/>阶段 owner 提供理由和选择边界]
  R[Runtime 确定性绑定<br/>身份 / 版本 / scope / grant / resolver]
  V[类型化阶段视图<br/>只含本阶段最小充分信息]
  T[现有 RuntimeTool 单一来源<br/>用途 / schema / 副作用元数据]
  P[阶段模型决定<br/>只处理真实未决选择]
  E[正式决策与提交<br/>Action / Result / Assessment / publication]
  W[最终供应商请求核对<br/>Chat / Responses]
  F --> D --> R --> V --> P --> E
  T --> V
  V --> W
```

图中的阶段视图、目录摘要和请求映射是临时派生数据，不成为事实、授权或恢复能力的新拥有者。正式记录保留原身份、版本、scope 和 lineage。一个视图可以为了不同消费阶段采用不同编码，但每个值必须指回同一正式来源及转换规则。

每个阶段投影记录以下可审计元信息：正式来源身份、版本、scope、selection、当前需要及理由、是否精确提供、所在载体、正式 checkpoint/请求关联、缺口，以及 Runtime 可验证的恢复入口。未核对的实际传输保持 unknown。模型声称已读、已理解或会引用，不构成提供、提交或释放证明。

## 3. 各阶段的模型输入

| 阶段 | 必须直接呈现 | 由 Runtime 固定 | 不进入该阶段的内容 |
| --- | --- | --- | --- |
| Resolver / 会话解析 | 当前用户意图、有效用户约束、判断来源/能力适用性所需的短能力目录、历史范围提示 | 当前会话和授权的正式身份；目录从实际注册能力派生 | 可调用工具完整 schema、凭据、全部历史正文、操作教程 |
| Planner | 用户目标与约束、候选输入/输出、需要判断的来源与方法、能力摘要、规划控制 schema | 可唯一确认的当前来源、协议身份、用户已给出的确定边界 | 执行工具全量 schema、执行结果正文、与规划选择无关的状态 |
| Execution | 当前工作及验收目标、关键有效约束、精确所需输入、未决局部选择、失败/未知效果、当前能力及可调用 schema | 唯一输入和版本绑定、范围、当前 grant/admission、目标绑定、确定默认值 | 其他阶段的工具、未授权能力、完整旧 Plan/Result 重复文本 |
| Assessment | 用户原始要求、当前有效验收标准、候选交付、精确相关证据、遗漏/失败/未知效果 | 当前提交身份、证据 source/selection、权限与接受规则 | 执行工具目录/schema、模型之前的自我评价、无关历史 |
| Recovery / Replan | 当前目标与仍有效约束、正式进展、失败边界、未知效果、可用能力、需要恢复的精确证据 | 新 Run/Plan/Step 身份、当前权限、可读范围、已完成事实 | 旧计划的隐式义务、旧 proposal 作为当前指令、工具教程全集 |
| Compaction / 交接 | 后续目标、仍有效要求、正式进展、当前依赖和未决失败/效果 | 原记录身份与顺序、有效状态、当前授权 | 将摘要提升为正式事实，或把“已压缩/未引用”作为释放决定 |

阶段 owner 声明必须做的判断、候选、标准和失败边界。Runtime 拥有来源绑定、当前授权、确定的身份映射、精确装配、最终编码核对和正式提交。模型只处理存在多个合法选项的语义判断。阶段可以拒绝继续，并指出具体缺口；不得用简短视图假装所需精确内容已具备。

## 4. 工具契约：唯一来源、按阶段投影

目标是复用现有 `RuntimeTool` 注册项作为唯一工具定义来源，包含：

- 稳定名称与一句话用途：只说明这个操作解决什么，以及关键副作用类别。
- 一个参数 schema：字段说明定义业务含义、单位、枚举/范围、必要性、默认值、互斥和条件。参数由生产者在本处声明一次。
- 非模型授权元数据：effect、grant/capability、execution mode、来源 lineage、结果类型、必要的可靠性约束。调用参数不能创建这些权利。
- 可选短目录摘要：仅在不需 schema 的阶段投影，必须从同一 RuntimeTool 定义生成。不能与完整 description 同时重复表达。若现有 RuntimeTool 类型无法承载唯一来源，改造现有类型，不另加平行类型。
- 结构化错误映射：失败按字段路径或正式边界返回，复用同一 schema 的约束，不再维护一份 prompt 教程。

例如 `computer_run_command` 的工具说明应概括执行方式与关键效果；`command`、`args`、`cwd`、`timeoutMs` 的语义和边界留在 schema；当前 Run 的授权、执行器、工作目录绑定及输出 target 由 Runtime 的当前 admission 提供。不可变输入证明和交付绑定继续由各自正式契约校验。精简不能把独立的安全/证据承诺缩成模型自行记忆的一句泛化提示。

### 能力与工具的关系不是第二张手工映射表

能力域有必要，因为 Planner 需要表达“当前工作需要读工作区文件、读取结构化数据、写产物或做外部查询”等稳定操作意图；执行方法可以替换。脆弱的做法是集中维护 `capabilityId -> [toolName...]`，同时工具又有自己的注册和描述。

目标是在现有 `RuntimeTool` 注册项中声明它实现哪些已有 capability ID；在唯一 capability catalog 中定义 ID 的业务/证据语义、适用边界和风险；由 Runtime 从本轮已注册的 `RuntimeTool` 与 grant 派生反向候选集合。不再手工维护 capability→tool 名称表。每个工具实现只在自身注册项声明一次；`PlanningCapability` 的语义定义不列出工具实现名。一个能力可以映射到零个、一个或多个替代实现，一个工具也可以提供多个能力。替换/重命名工具只更新该工具注册及其消费者，不改 capability ID；新增独立工作能力才新增稳定 ID，并补齐该能力的 Planner/Admission 语义验证。

当前 `ToolSource.capabilities` 属于 source 范围。它适合表达这个 provider 有哪些粗粒度来源能力，不能自动视为该 source 下每个 MCP operation 都精确支持同一方法。逐工具的候选集合应以每个 `RuntimeTool` 的 operation 能力为准；若上游只提供 source 级能力，解析器只能保守报告 source 可用，不能把所有工具都宣称为每个能力的实现。

P0 已发现当前代码用 `CAPABILITY_TOOL_BINDINGS` 维护静态关系，同时用 `RuntimeTool.source.capabilities` 维护动态关系；实施时要收敛到上述单一归属。测试应核对：每个 capability 至少有一个当前授权实现才可进入执行候选；撤权或工具移除后立即消失；同 capability 的替代工具保留模型选择空间；没有重复的手工 name list；工具名更改不会改用户/Plan 的 capability ID。

### 阶段的可见 schema

授权是调用的必要条件，不是所有阶段默认可见的充分条件。Runtime 按当前阶段、正式工作、admission 和 grant 建立可见工具范围。若当前工作已唯一绑定读取方式，模型不再重复选择来源身份；若仍有多个适用来源或方法，Planner/Execution 在声明范围内选择。下轮权限、Skill 激活或 schema 改变时，下一请求立即反映新状态，缓存不得延迟撤权。

禁止通过工具描述、历史成功、旧 schema 或使用意向推导权限。工具搜索/延迟加载属于之后可评估的优化，不能先于阶段范围证明；目录压缩不能隐藏模型必须选择的合法选项。

## 5. 正式内容、当前视图与历史

- **当前必需精确值：** 在本阶段视图直接提供精确值或明确需要受控读取。不可只提供 hash、来源目录、摘要或局部引用，并将 need 标为满足。
- **同内容跨载体：** 可共享编码，但各 source identity、权限、版本、scope、selection 和 lineage 不合并。局部编码引用不得冒充耐久 Result ID 或 reader selector。
- **当前不需要的内容：** 可不投影至该请求；原正式记录仍保留。省略理由记录在派生视图，不改变历史时间线。
- **摘要：** 只陈述可回溯的正式进展、采用定义及未决项；清楚区分用户权威、已批准事实、旧候选和已关闭失败。摘要不是权限或接受证据。
- **恢复：** 能力根据当前 grant、实际 repository/resolver、同版本和同范围能力、存储保留契约判定。缺少其中任意证据就保持 unknown/unsatisfied。恢复执行受控读，不重放获取工具；尤其不重放写入或未知效果。
- **生命周期释放：** 本方案先统一来源/need/provision/presentation/recovery 事实和统计。不得单凭年龄、下一轮请求、未引用、缓存收益或单项 satisfied 自动释放正文。任何新释放规则须独立设计、评审并使用真实 Run 验收。

## 6. 实际发送与 Prefix Cache

Legacy content、Prompt sections、运行时动态块、工具 schema、历史消息及 Responses instructions/input 必须从同一类型化来源构造。追加、修正、恢复、重新组装都维护映射。不得解析最终 Prompt 或通过正则识别业务来源。

稳定内容保持在动态内容之前；动态权限、当前工作、撤权和 Skill/schema 变化立即生效，允许缓存失效。稳定前缀是布局优化，不负责精简事实，不改变窗口计数，不替代实时状态。估算和观测与实际 Chat Completions / Responses transport 共用编码器；在真实 HTTP 请求边界核对角色、顺序、sections、tools 与工具选择。不能确定的转换记为 unknown，不补造精度。

## 7. 分期实施

### P0：锁定基线和重复图

按每种真实阶段/请求类型采集无敏感正文的组成计数与类型化来源映射：目标与约束、能力摘要、完整 schema、Skill、Runtime 状态、Result/历史、包装层、修复提示。记录请求字符/精确编码预算、可获取的供应商 usage 与 cache usage 覆盖、请求数、修正数、来源读取和最终交付质量。运行规模按真实 Run 的轮次、工具数、Result 数、历史长度及上下文增长分桶。

产物必须指明每个重复值的拥有者、所有发送载体、阶段必要性、能否由 Runtime 推导、删/并之后的风险。先固定代表性 Run 及业务质量门槛，再查看候选结果；不得以平均字符下降牺牲长尾复杂任务正确性。

### P1：定义单一类型化契约和投影器

先按 `step_execution.policy_applied.modelToolSurfaceShadow` 记录本轮实际 ModelInvocation 工具定义字符数和 preferred 子集字符数，字段明确标为不应用的影子值。用代表性真实 Run 查看 different nextAction、Skill 激活前后、工具拒绝/修复和当前 Step 边界的可节省上限；preferred 名称只是既有排序建议，不构成工具可隐藏证明。之后再建立唯一 `RuntimeTool` 来源并派生阶段目录、执行 schema 和授权外元数据，建立引用正式身份的阶段输入视图，直接迁移所有当前消费者并删除重复说明/映射。

验收：每个模型字段可追溯；同一工具摘要由 schema/用途同源导出；不存在重复规则；不产生新事实或权限来源；当前实现没有新旧双路径。

### P2：收敛 Resolver 与 Planner

Resolver 只获取适用性判断需要的目录；Planner 获得真正计划选择的信息和控制契约。执行参数 schema 与长操作教程不再无条件进入这两个阶段。Runtime 对确定输入/输出/来源/授权执行一次绑定，真正多选项保留语义决定。同步删除旧提示注入与消费者。

验收：不同权限/可见输入下，模型只能选择合法候选；首次规划需的业务边界仍直接可见；解析和规划不能调用被隐藏的 schema；无候选时反馈精确缺口。

### P3：收敛 Execution、Assessment 与 Recovery

Execution 只装配当前工作可用的 schema、当前精确输入、未决选择和局部有效规则。Assessment 独立从用户目标和正式 evidence 建视图；Recovery 从正式进展与失败事实重新规划，不隐式继承旧叶义务。直接迁移阶段消费者并删除全量目录、重复投影和旧 prompt 分支。

验收：执行→评估→发布，下游真实接收；失败→恢复→替换叶；撤权；未知效果；跨 Step/Run；评估拒绝和最终答复边界均有效。不能以字段存在或最终数字正确替代动作/证据检查。

### P4：精简并标准化工具面

先对高成本工具逐项做责任分解，优先 `computer_run_command`、`computer_patch_file`、`computer_write_file`、`computer_read_file`。删掉已被 Runtime 确定的参数和说明，只在 schema 的实际消费者需要时保留字段细节。按操作语义统一工具 schema 结构，不把完全不同的副作用拼成一个难辨工具，也不为统一外观抹去业务或权限边界。对外部 MCP，保留其业务 schema 并从外层适配，不用通用重写猜测含义。

验收：正常与边界调用首次参数正确；授权及 effect fence 不变；Result 和 artifact receipt 语义完整；错误指出修正字段；工具组合在实际任务中可辨别；无旧字段或并行 schema 路径。

### P5：真实规模对照及删除旧结构

对同一批锁定配置、供应商、应用、Skill/权限、执行器和数据样本跑改造前后对照。删除已无消费者的提示片段、状态副本、描述、映射分支、生成物和测试旧形状。运行内核契约、所有当前消费者构建与类型检查、应用业务路径，以及隔离的新真实模型代表性 Runs。单独报告源码、实模、包/安装、应用验收状态。

验收：首轮决策及业务准确率达到预先固定门槛；修正次数、重复输入、全请求组成和 Run 规模有可解释净收益；来源、权限、精确范围和未知效果无退化；实际发送体与类型化视图吻合。任一质量门槛失败，继续修结构，不以兼容旧实现或单次通过掩盖。

## 8. 禁止的实现形状

1. 新增第二个 canonical state、shadow ledger、跨阶段记忆表或保存 Prompt 文本的来源仓库。
2. 同一规则同时维护在 ToolContract/schema、catalogSummary、System Prompt、Skill 和 Runtime 提示中。
3. 让模型为已唯一确定的文件、Result、版本、授权或交付目标重复传 ID。
4. 为减少请求而把必需精确值移成外部引用，同时仍标记其已经提供。
5. 用工具 schema 推断授权、来源或可恢复性；用授权推断当前任务需要该工具。
6. 用新协议名称掩盖旧路径仍在生产/消费同一状态，或保留新旧双读/双写和隐藏 fallback。
7. 仅报工具数、description 字符或 cache hit 就宣称上下文/成本/质量改善。
8. 只测试 Prompt 内存表示，不检查最终供应商请求和下游消费。

## 9. P0 结果、首批候选和待验证假设

[Pi/Hermes 固定版本比较](pi-hermes-tool-context-comparison-20261216.md)显示 Pi 用较小的标准编码工具组与按需 Skill；Hermes 有 41 个核心名称，并以工具集、条件提示及外部工具延迟目录控制实际发送面。本仓库历史工具契约整理的合成清单净减约 3.7%，而描述移位没有显著改变完整发送大小。

### 历史真实请求基线

已存 Data Agent 与三类 Multi Runtime 应用的完成 Run 语料包含 267 个 Run、3,273 个模型请求。2,694/2,694 个执行请求有组成记录；usage 有 3,194/3,273 个请求。该语料是 2026-12-10 的完成样本观察，不是随机样本、质量基线或 A/B。Data Agent 子集 168 个完成 Run、1,953 个请求，其中 1,681 个执行请求。执行 inputTokens 的 p50/p90/max 为 69,002/94,913/117,407；每 Run 峰值 p50/p90/max 为 83,733/110,000/117,407。

Data Agent 执行请求累计字符分类：工具 schema 152,861,572（42.6%）、Runtime context 129,808,160（36.2%）、历史工具结果 49,702,795（13.9%）、system prompt 20,380,411（5.7%）。同一批次的历史结果正文中位数 26,164 字符，p90 为 73,531，最大 133,324。65 个同 Step 转换出现原生历史正文下降，其中 37 个总请求字符未下降。这说明只缩短原生工具历史不一定降低总请求；不能由此判断增长部分是语义重复。

`selectedDefinitionExactCopiesFromPriorDiscovery` 的既有计数实际指选中的业务语义定义被复制进工具参数，不是工具 schema 复制。Data Agent 统计有 154/179 个这种选中定义副本，分布在 100 个 Run。它们可能是 query preparation 的证据绑定契约，不能仅按字节相同就删除。语义重复覆盖未建立前，保留此类携带并单独核实其接收端。

两个详细 Run 的请求阶段轨迹分别包含 23 和 12 个请求。第一个 Run 的 recovery_planning Runtime context 为 259,400 字符，连续三次请求保持该长度，对应 109,179、111,316、112,391 inputTokens；执行 schema 最大 109,848 字符，历史工具结果最大 109,699。第二个 Run 的执行输入峰值 101,309。内容来源数据没有细分到 recovery `runtime.base` 内部字段，因此该 259K 仍需归因，暂不能定义删除项。

### 当前代码与真实模型样本

当前 `agent-loop.ts` 的 Execution 将 `grantedMaterialized.definitions` 交给 `stepExecutionStrategy`，之后按 preferred names 重排但保留全部 definitions；`validateToolRecommendations` 要求当前 tool catalog 不得漏掉 grant 中工具。当前代码并未将每个 Step 的偏好集合当作 schema 可见范围。见 [agent-loop.ts](../packages/agentloop/src/runtime/agent-loop.ts) 的 `prepareModelStep`、`orderDefinitionsByPreference` 与 `validateToolRecommendations`。

在本规约完成后，使用当前隔离合成文件任务记录了 11 个真实模型请求：Planning 2 个工具，Execution 16–17 个，Assessment 2 个。Execution schema 合计约 16.7–18.4K 字符；Runtime context 38,793–56,339 字符。逐 section 哈希表明同一个请求内部没有完全相同的 system/runtime section 字节；`runtime.base` 是一个聚合 section，不能据此证明其内部没有重复。11 请求含一次 temporalScope 修正、两次搜索调用；最终 artifact 已注册且内容符合样本。故 `passed=true` 不等于首次决定正确或 Run 无修正。

之后在 `step_execution.policy_applied` 增加 `modelToolSurfaceShadow`：记录实际 ModelInvocation 工具定义和 preferred 子集的字符数，明确标记未应用。另一次真实隔离 Run 共 8 个请求，无 rejections，首次 search 参数正确，唯一 artifact 已注册且匹配。Execution 有 16 个普通工具、约 27.5–28.3K 定义字符；仅按 preferred 名称筛选仍会保留 **16/16**。SQLite 中的正式 Plan/Step binding 有 3 项 required capabilities，其中包括宽泛的 `authorized_tool_use`；它解析到 15 个工具名。实际调用了 `computer_search_text`、`computer_write_file`、`verify_artifact_acceptance` 和 `register_artifacts`，而 Plan 没有声明 `workspace_file_read`，是宽泛 capability 让模型仍看到并调用搜索工具。

基于现有 capability 映射，影子集合 `workspace_file_read + workspace_artifact_write + artifact_acceptance + request_human_loop + register_artifacts` 为 11 个工具，覆盖上述 4 次实际调用。第一执行请求的工具说明加 schema 约 26,458 字符，影子集合约 20,193，差 6,265 字符；后续无新增控制工具的执行轮差 6,530 字符，包含提交控制的末轮差 7,578 字符。这个集合不包括 `read_result`、`materialize_result_json`、表格读取/计算和未绑定目标控制。它只在这一单任务里覆盖了已发生的调用；不证明它覆盖未来合法选项，也不证明这些排除项在其他任务可隐藏。因此首个必须验证的结构事实是 Planner 是否能稳定列出该 Step 所需的具体能力，包括 workspace read，而不是用 `authorized_tool_use` 兜底。

已在 v2 Planner 约束中加入具体能力完整选择要求；Chat Completions 与 Responses 的本地 provider-wire 回归通过。用户明确授权外发后，修改版 Planner 已用隔离合成任务完成真实模型复验。Run 完成，9 个请求，产物注册且匹配；首次决策未通过，因为有一次 recurringTime 解析拒绝。正式 Plan 选择了 `workspace_file_read`、`workspace_command_computation`、`workspace_artifact_write` 和 `artifact_acceptance`，不再含 `authorized_tool_use`；它解决了 P0 中未声明工作区读取能力的问题。按此 Step capability 计算的样本影子集合每轮 12 项（含 HIL 和发布控制），当前执行面为 16–17 项，工具定义字符约减少 4.5–4.7K；四种实际调用均在集合中。该 Run 没有应用筛选，所以还不能证明少发这些 schema 后模型仍能正确决策。原自动审查拒绝与后续明确授权的顺序保留在[外部模型复验记录](../verification/context-tool-p0-20261216/real-model-review-boundary.md)。

对 recurringTime 误判的通用修正已加入 Resolver 规约：只有实际日历/日期区间、钟点或重复条件才产生时间字段；内容中的先后、相邻位置和工作步骤顺序不算时间。以“匹配行前后各两行”为回归，Resolution 保持 `temporalScope`、`recurringTime` 缺省。新 Resolver 回归 1/1 通过；Runtime clock、temporal-first-choice 与 rolling temporal 契约合计 35/35 通过。这里没有预置任务日期或“最近一周”等默认范围；绝对/相对时间的通用边界仍按用户原话和 Runtime clock 解析，业务时区与财年语义仍由相应域提供。

当前 `authorized_tool_use` 在解析器中扩展为全部 Run 工具，所以 binding 没有收窄可见集合。当前 preferred 排序不能减少 schema；用“本轮执行工具名单”替换正式能力契约会漏掉已观测到的搜索调用。真实筛选之前，先要求并验证更精确的 `requiredCapabilities`，再由 Runtime 将能力、目标控制和当前 grant 合成 schema 可见集合；同时保留仍需模型选择的合法方法。该映射尚未实施。

下一阶段先定义并核对该关系：Run grant 是可执行上限，Plan/Step 的 required capability 是该工作的方法/证据约束，model-visible schema 是本轮决策所需操作的候选集合。v2 `methodSelection=at_dispatch` 保留合法方法选择空间；不能把一个 receipt producer 误当成唯一方法。对普通规划，应让 Planner 选出完成当前工作的具体能力，而非附加把全部工具展开的 `authorized_tool_use`。用现有能力解析契约形成影子候选，逐任务检查漏选操作和可节省 schema，再做有界真实模型试验；在漏选率、成功率和交付质量满足门槛前不应用筛选。

无正文记录保存在 [P0 影子请求测量](../verification/context-tool-p0-20261216/live-binding-current/summary.json)、[聚合结果](../verification/context-tool-p0-20261216/baseline.json)、[测量入口](../verification/context-tool-p0-20261216/p0-measure-live.mjs) 和[分析脚本](../verification/context-tool-p0-20261216/analyze.mjs)。脚本只保存工具名称、section 键/稳定度/长度/hash、消息角色/长度及 usage，不保存 Prompt、参数值或工具正文。精确 hash 只能证明字节重复；跨阶段语义等价仍为 unknown。

### 下一项结构试验

第一候选不是立即裁剪，而是将两种集合分开：Run grant/admission 决定工具“可以执行”；阶段视图决定模型“本轮能看见哪些 schema”。以当前 Plan/Step 的正式 action/tool bindings 与有效权限生成可见集合；在多个合法方法仍需模型选择时保留足够选项。先影子计算各 Step 的 schema 字符覆盖和被隐藏候选，再以真实同类任务验证调用选择、拒绝、成功、业务证据与交付质量。未证明不会隐藏必要操作前，不改真实模型可见集合。

随后单独分解 recovery 与 execution 的 `runtime.base`：P0 只证明其整体体量很大，没有证明具体字段冗余。来源与 needs/provisions 必须来自生产者的类型化声明；不能扫描/正则最终 JSON 来猜。若需要新增逐字段 source/need 诊断，必须复用现有请求/attempt/checkpoint 身份且只留有界长度、source identity、selection 和 hash。

旧 Run、旧宿主是否仍留在本次改造触及路径，实施时逐项迁移并删除，不建立兼容版本；无关能力不做顺带删除。

验证入口至少包括 `packages/agentloop/tests/context-projection.test.ts`、`context-presentation.test.ts`、`prefix-cache-contract.test.ts`、`history-prefix-contract.test.ts`、阶段 assemble 与交接测试，并根据实际消费者覆盖 Runtime、Desktop、Multi Runtime 和 Data Agent。安装重启、真实模型和业务验收分别记录，不互相替代。
