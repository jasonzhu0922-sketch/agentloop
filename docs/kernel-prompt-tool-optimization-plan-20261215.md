# AgentLoop 内核 Prompt 与工具契约分阶段优化方案

日期：2026-12-15  
状态：分阶段实施中。首批及后续源码精简、交付/Recovery 修复、隔离候选、发送边界和部分消费验证已执行；新候选完整合成 Run 与 Recovery 探针通过。真实应用业务验收、安装重启和发布未完成。详见[后续实施记录](kernel-prompt-tool-followup-results-20261215.md)；[首批记录](kernel-prompt-tool-optimization-results-20261215.md)保留原失败事实。

## 1. 目标与实施边界

目标是让模型在第一次决策和工具调用前看清目标、可用输入、合法选项及关键约束，在保持业务交付质量的前提下减少重复输入、无效修正和完整 Run 的开销。

本方案遵循以下决定：

1. 不以 description 或 System Prompt 的字符上限作为验收目标。工具首次正确使用需要的信息必须完整；较长但必要的说明可以保留。
2. 优先消除同请求的重复和不属于当前阶段的操作细节，再优化措辞。把文字从 description 搬进字段说明不自动等于 Token 减少。
3. 工具用途与关键执行语义、字段用法、结构约束、当前状态、失败诊断分别由对应拥有者提供。首次调用必需的知识不能等失败后才补充。
4. 保留 CanonicalRunState、用户权威/HIL、Plan、Action、Result、Skill/grant、产物和 Assessment 的正式拥有者；派生摘要和投影不产生事实、权限或完成依据。
5. 沿用现有装配、分段、编码和提交链；不新增模型每轮维护上下文的独立调用，不新增正文释放策略。
6. 目录摘要、工具可见性和工具授权分别处理。本轮不因“当前不推荐”裁掉已授权工具，也不改变排序、strict、toolChoice、默认布局或执行器边界。
7. 新 Run 验证统一使用 agentloop.planDraft/v2；历史 v1 Run 保持读取和恢复兼容。新 replan 继续围绕当前目标与历史进展重建，不继承旧叶契约作为默认义务。

架构依据：

- [仓库工作约定](../AGENTS.md)
- [统一上下文方案 v2](unified-context-management-optimization-plan-v2-20261209.md)
- [Recovery 目标重建契约](recovery-goal-replan-contract-20261213.md)
- [Prefix Cache 实施契约](context-compression-prefix-cache-implementation-plan-20261204.md)
- [Runtime 标准执行器](runtime-executor-standard-plan-20261215.md)

## 2. 审阅事实与统计边界

### 2.1 当前工具如何携带

| 边界 | 当前行为 | 本方案的含义 |
| --- | --- | --- |
| 工具注册 | 工具对象提供 description、inputSchema、parse、execute，以及授权/效果等元数据 | 注册不等于所有阶段都发送 |
| 会话解析 | availableTools 保留工具完整 description、来源和副作用；可调用的业务工具并未开放 | 解析只判断能力适用性，存在用能力摘要替换操作教程的空间 |
| 初始规划 | 提供能力目录；v2 原生 tools 为规划提交/修正和用户输入控制 | 不应把全部工具字符数加到每次规划请求上 |
| 普通执行 | 每轮 materialize 当前授权且可见的工具，并发送完整说明/schema | 工具没有被调用也可能持续占用上下文 |
| 工具推荐 | preferredToolNames 只排序，不裁掉未推荐的已授权工具 | 不能误报为已经按当前任务选择后加载 |
| Skill action | 当前 Step 绑定、授权、成功加载和激活共同决定可见性；切换 Skill 更新集合 | Skill 目录改变应继续立即生效 |
| 评估、恢复、压缩 | 各有独立工具集合或无工具调用 | 需要按请求阶段统计 |
| 历史与缓存 | 每轮重发当前 tools，不把每一轮 schema 作为历史条目追加；历史调用/结果另行保留 | 重复输入成本和历史增长分开统计；缓存 Token 仍占窗口 |

主要源码入口：

- [工具注册与 materialize](../packages/agentloop/src/tools/tool-registry.ts)
- [执行目录与推荐排序](../packages/agentloop/src/runtime/agent-loop.ts)
- [会话解析器目录投影](../packages/agentloop/src/runtime/run-service.ts)
- [Skill 激活要求](../packages/agentloop/src/tools/skill-action-tools.ts)
- [Skill 切换](../packages/agentloop/src/tools/skill-loader.ts)

### 2.2 字符快照

以下是本轮审阅的源码装配/受控构造结果，不是生产请求 Token、真实缓存命中或性能收益。动态 Skill action 与外部 MCP 定义不计入静态 36 个工具。

| 项目 | 字符数 | 范围 |
| --- | ---: | --- |
| 36 个静态工具 description 合计 | 22,725 | 顶层说明，不含 schema |
| 36 个定义序列化合计 | 44,268 | name、description、inputSchema；不是某个 Run 的实际目录 |
| 会话解析器 System | 28,696 | 固定规则，不含目录、动态状态和历史 |
| v2 Planner 基础 System | 12,963 | 无动态实践指导，不含 Runtime 上下文 |
| 普通执行基础 System | 8,604 | 默认宿主提示词、空 operation profile |
| 最终交付基础 System | 10,383 | 同上，增加最终回复和图表规则 |
| 默认 result-context 评估基础 System | 7,037 | 无修正、空 operation profile 的受控构造 |
| USER_AUTHORITY_INSTRUCTION | 1,292 | 在独立决策阶段出现是必要性问题，不能直接当跨阶段重复删除 |
| USER_DELIVERY_SCOPE_INSTRUCTION | 3,028 | 与各阶段追加规则存在语义重叠 |
| RESULT_CONTEXT_ASSESSMENT_INSTRUCTION | 1,489 | 同时进入评估 System 和 submissionContract.instruction |

确认的切入口：

- 评估默认路径在同一请求装配中重复提供同一评估说明。
- execution operation 的 topLevelPrompt、executionRules、successEvidence 同时进入 System profile 和 Runtime profile。当前类型注释要求详细规则主要留在 Runtime，实际装配存在偏离。
- 解析器沿用完整工具 description；其当前职责无需学习全部操作参数。
- patch 的 Runtime 要求 startLine 与 match=unique 二选一，模型 schema 尚未表达这一关系。
- 解析器关于目标范围、历史复用、reply/execute、补充输入、时间与记忆包含多处相近规则。
- 新 Run 默认使用 result-context-v1；legacy Assessment 和旧局部 Recovery 仍须兼容，不能把旧路径的文本删除算作新默认路径收益。

### 2.3 基线身份

审阅时 HEAD：4d51db29a521cbe364b0820040fb635ab23ce330。工作区存在大量未提交改动，HEAD 不能代表本次全部行为。以下 SHA-256 只标识本轮定点读取的源码快照；阶段 0 必须重新核实并记录实际测试包与运行配置。

| 文件 | SHA-256 |
| --- | --- |
| runtime/run-service.ts | 6f87ecf1a9e6af3d5ebd13e5b4300d19297c34c176729e0337fd12134110f205 |
| runtime/dynamic-prompt.ts | ab5d841d51beee45c8684aa9949b915fff4efb67ab7bbc9aa98a75f711489c2a |
| runtime/execution-context-policy.ts | 5c17aed9b3e2c900794ffcebb4a17bd77c1c76fe0298823cfe6a8ef6f284cde5 |
| runtime/agent-loop.ts | 50cc1d5b6f7f1d8425fbac8072353dfd9db4acd48ea4e98b223fa853c6e43aef |
| planning/planner.ts | ac2ad599a5746c75f89212e9f61278013acf3d8c64274b27e896fddeb7db6bca |
| planning/assessor.ts | c26089e38ae39d9261c98079bef1e2fd361a043cf3130c32bced0c27d0aac57a |
| tools/tool-registry.ts | c6845576016f3cfa80f81139c250b4376ab231ff213c4439dc32cdf15b9431e4 |
| tools/computer-tools.ts | 686ad3748e838ce5e27c93082d2823746a8893bb2f407b11669a278db1a746c0 |

文件均位于 packages/agentloop/src/。实施前重新检查调用链及消费者，不以本表替代当前源码。

## 3. 阶段与交付顺序

| 阶段 | 目标 | 主要交付 | 进入下一阶段的条件 |
| --- | --- | --- | --- |
| 0 | 固定事实、业务案例和测量边界 | 基线清单、请求组成统计、兼容矩阵和配对案例 | 能区分重复、必要规则、实际发送和历史增长 |
| 1 | 消除已确认的同请求重复 | Assessment/profile 去重及契约回归 | 必要内容仍直接可见，授权/评估/提交行为保持 |
| 2 | 补齐并标准化工具契约 | 首批高影响工具的说明、字段 schema、诊断改写 | 正常/边界调用一次表达正确，旧合法调用兼容 |
| 3 | 解析器使用能力摘要 | 可选目录摘要与旧生产者回退路径 | 能力识别和目标关系不退化，执行定义保持完整 |
| 4 | 重组各阶段 System Prompt | 通用原则、阶段职责、条件协议和宿主呈现的清晰装配 | 决策顺序清楚，真实失败案例与旧协议回归通过 |
| 5 | 完整应用验证和发布 | 候选包、配对实模报告、安装验证及业务验收记录 | 质量达到门槛，明确各应用覆盖和剩余边界 |

每阶段形成独立可审阅差异及验证记录。阶段 1 的实模核对、阶段 2 的工具调用核对等随阶段完成，不把真实模型质量检查全部推迟到最终发布。某阶段出现新业务回归时，停止扩大范围，保留失败 Run 和对应输入/配置，定位信息缺失或职责偏移。

## 4. 阶段 0：建立可比较基线

### 改动和工作项

1. 冻结源码差异、构建产物、已安装包版本、宿主配置、模型/provider/协议、promptLayout、上下文策略、评估模式及 Run 固定协议。
2. 复用现有 request/attempt/checkpoint 身份和遥测，统计每阶段固定规则、Skill、动态状态、历史、工具说明/schema 的开销。不建设平行身份或正文仓库。
3. 同请求的字节重复与语义重叠分开：前者可确定计量，后者逐项列出保留语义和合并依据，不能靠相似度自动删除。
4. 核对估算编码、SDK 编码、HTTP attempted 等边界。真实接收、response completed、正式提交分别记录；无法观测的边界保持 unknown。
5. 以现有真实失败/历史案例和正常对照建立固定案例集。缺少可合法重放的业务环境时，用脱敏 fixture 补契约覆盖，同时明确其不是业务验收。
6. 生产诊断只保留有界摘要、来源/范围、计数、字节/hash 和 usage，不记录 Prompt/工具正文、凭据或私有推理。完整 fixture 请求仅使用获准的隔离合成数据，不采集线上私有发送体。

### 案例覆盖

- 当前用户纠正、已确认 HIL、多轮复用同一事实、目标相同但证据范围变化。
- 时间固定字面量、相对周期、through-now、领域定义待发现、重复时段条件。
- 必需附件、明确文件数量、真实上传、来源可自主取得时不误问用户。
- patch 正常、过期 revision、unique 定位、精确空白、无效互斥；append 和命令未知效果。
- 目录能力问答、明确指定 MCP/Skill、功能描述未指定生产者、能力存在但当前不可调用。
- Result 精确窗口、部分覆盖、0/false/null/缺失、已注册文件不等于业务正确。
- 执行→Assessment→发布→预览/下载；失败→目标重建→换叶→消费旧合法 Result。
- v1 Run 在 v2 宿主重开；Skill 切换/更新/撤权；Chat Completions 与 Responses、新旧代理。

### 验收

交付基线表及案例期望，所有数字带阶段、样本、协议和实际观测边界。确认实际工具集合，禁止用“36 个静态定义”替代真实每轮输入。既有基线失败单列，后续新增失败单独归因。

## 5. 阶段 1：消除确定重复

### 1A. Assessment 说明唯一呈现

- 在 result-context 默认路径中保留 System 的完整评估语义说明。
- submissionContract 只提供当前提交结构、数量、顺序和 Runtime 身份归属；删除其中与 System 相同的说明正文。
- 检查所有调用入口。若独立调用没有获得 System 说明，该入口仍须获得完整语义；不能因主路径去重使其他入口缺失。
- 旧宿主/消费者读取相关投影时保持容错；不删除正式状态、Result 字段、旧评估解析协议。

### 1B. operation profile 单次投影

- 列出 topLevelPrompt、planningRules、executionRules、successEvidence 的当前消费者。
- 同一请求中，顶层操作原则只出现一次，详细规则按阶段投影一次。建议顶层原则保留 System，当前阶段详细规则保留 Runtime 决策视图，遵循既有类型意图。
- 共享类型化生产源，legacy content 与 promptSections 同步生成；维护来源、scope、版本、selection 及呈现映射。
- 保留 profile 的身份和必要分类；classification-only 与 guidance 的语义标识一致，不让分类标签成为授权。
- 不把执行所需规则藏进历史或多层引用；Profile/Skill 更新与撤权在下一请求生效。

### 回归与验收

- 通过真实装配入口检查同一内容只编码一次，当前规则直接可见；验证模型实际动作遵守规则，而不只是检查字符串计数。
- result-context-assessment、assessment-submission-protocol、assessment-context-projection、context-presentation、context-projection、prefix-cache-contract、history-prefix-contract。
- 两供应商协议最终发送体、无分段旧调用者、自定义 systemPrompt 和旧代理完整 legacy 回退。
- 以固定 Assessment 与 operation 案例做实模小批配对；对照验收判断、额外读取、无效修正、调用数和输入输出 Token。
- 不放宽 Assessment，也不把真实失败结果改标为完成。

## 6. 阶段 2：标准化工具定义，先补齐再精简

### 统一表达规则

| 信息 | 主要位置 | 要求 |
| --- | --- | --- |
| 用途、选择场景、关键执行影响 | 顶层 description | 模型能分辨何时选该工具 |
| 字段意义、值来源、单位、默认值 | 字段说明 | 与实际 parse/default 一致 |
| 类型、界限、枚举、互斥/依赖 | schema 与 Runtime 校验 | 供应商支持边界明确；Runtime 继续校验 |
| 当前资源、授权、预算、采用版本 | Runtime 当前视图 | 不使工具 schema 随普通 revision 反复变化 |
| 返回值中必须继续使用的 handle/selector | 简短说明及类型化返回契约 | 首次正确调用和下一步选择需要的信息可见 |
| 某次失败的确切修正 | 结构化诊断 | 指出缺口和合法选项；不能替代首次必要说明 |
| 通用登记/验收原则 | 统一规则 | 各工具保留与自身不同的特殊限制 |

不统一强推 strict，不改字段名称、offset 单位、旧别名或默认值。结构 schema 收紧前先核对 Runtime 已接受的合法输入与旧应用；仅约束原本必定被拒绝的模型输入，也要验证 provider 编码支持。

### 首批工具

| 工具/组 | 重点改动 | 必须保持 |
| --- | --- | --- |
| computer_patch_file | revision 来源、精确行、位置选择各归字段；表达 startLine/match 互斥；合并重复 hash 提醒和交付说明 | 原子性、空白精确性、不重叠/顺序规则、stale 后不能仅换 revision 重放旧 hunk、合法旧调用 |
| computer_write_file | mode 与 append 规则归字段，集中预算和通用交付规则 | append 不添分隔符、不重复已提交内容、输出预算、版本句柄 |
| computer_run_command | argv/cwd/超时、computationInputs/outputBindings 分别说明 | 标准执行器、沙箱、自定义 transport、计算证据、真实文件变化与未知效果 |
| read_result / computer_read_file / visible_read_* / read_source | 同结构表达身份、selector、单位、覆盖和 continuation；保留既有字段 | Result/file 指针命名空间、读取授权、固定版本、原生窗口语义 |
| convert_artifact | 去除字体/渲染器等无需模型选择的实现教程 | 可用格式和限制、覆盖语义、实际交付与必要 Skill 检查 |
| websearch / webfetch | 接口用法与一般研究指导分开；泛化局部例子 | snippet 不等于完整证据、render 限制、原文续读和来源约束 |
| recall_task_knowledge / record_execution_insight | 合并重复策略教程，简明呈现适用性与证据性质 | 历史不自动为当前事实、无授权扩张、假设与验证分离、无进展不重复 |
| GUI 工具 | 从真实 driver 核实后补坐标/按键/返回约定 | 不编造坐标单位、原点、组合键或平台能力 |

随后逐项复核其余内置工具。完整静态清单见附录 A。动态 Skill action 从 Skill/action 输入及结果拥有者生成说明；MCP 远端 schema 保持原始业务契约，不通用改写或注入内核字段。

### 回归与验收

- computer-tools、tool-repair-contract、tool-protocol-chain、runtime-executor、table-tools、source-tools、web-tools、skill-action-tools、artifact-registration、human-loop-uploads。
- 从真实调用边界检查 description/schema/parse 一致；补跨边界及已复现回归，不为低影响措辞镜像增加大量断言。
- 使用候选包验证 Local、Desktop、云端与 data-agent 的命令/文件/结果读取路径，自定义 transport 拒绝后不回退本机执行。
- 工具语义和合法调用保持；首轮调用正确率不退化、重复调用/修正不增加。若变短但错误增多，重新补足信息，不让模型承担未表达的协议。

## 7. 阶段 3：解析器使用适用的能力摘要

### 设计

1. 在工具生产者元数据及 PlanningToolSummary 中评估新增可选 catalogSummary 的最小契约，最终名称以公共 API 审查为准。它不进入供应商原生工具字段，也不替代原 description。
2. 摘要描述选择能力所需的用途、输入/输出类别、副作用、来源及关键限制。复杂业务工具可较长，以足够区分适用性为标准。
3. 内置工具由对应定义拥有者声明；Skill 沿既有 metadata/action 声明；MCP 仅使用明确的上游/宿主摘要。未知 MCP 工具保留原说明。
4. 会话解析的 availableTools 优先使用显式摘要，无摘要回退完整 description。旧生产者、旧代理、旧宿主可继续正常工作。
5. 执行阶段继续发送完整 description 和原 inputSchema。摘要不改变允许调用的集合、作用域、来源身份、资源绑定或 Skill 激活。
6. 不额外增加“让模型先选工具再读取说明”的模型轮次，不通过字符串截取、关键词或最终 Prompt 解析生成摘要，不把缺字段当作能力不存在。
7. 沿现有类型化投影维护摘要来源/版本；保留完整原定义。定义/摘要更新及撤权立即影响下一请求，不能为缓存冻结旧能力。

### 消费链检查

RuntimeTool → 工具拥有者/Skill/MCP → toolSummaries → PlanningToolSummary → resolver availableTools。检查索引导出、插件与连接器、代理序列化、Desktop/Local/Multi Runtime、下游应用是否复制或读取这些类型。新字段不得造成旧 schema 或 description 被静默丢弃。

### 回归与验收

- conversation-capability-catalog、conversation-reconstruction、planner-capability-recovery、skill-tool-catalog-integration、skill-tool-disclosure。
- 覆盖有/无摘要、旧对象往返、缺关键限制的摘要被修正、MCP 不可改写、配置目录与 Run 授权目录的范围区别。
- 显式指定来源/Skill、功能性描述、只问能力而非执行、当前能力不可调用但已配置等案例实模配对。
- 解析器获得摘要后，目标、历史关系、证据策略、来源与 HIL 判断不退化；执行定义不丢信息。只对有显式摘要的覆盖范围报告收益。

## 8. 阶段 4：重组 System Prompt 与阶段职责

### 4A. 规则台账与通用原则

对每条规则记录拥有者、适用阶段、保留语义、现有重复位置、依赖 schema/当前状态及回归案例。台账是设计/测试材料，不是新的 Runtime 事实库或模型维护协议。

通用原则集中表达：当前用户权威和有效纠正、HIL 的作用域、推导目标不新增要求、证据与成功边界、授权与未知效果。各阶段独立获得自己必需的规则，同请求不再反复换措辞重申同一要求。

保留原始用户要求、有效来源限制、未决冲突、精确事实与未知效果；通用规则不能通过“精简总结”替代这些内容。

### 4B. 会话解析器

按决策关系组织规则：

1. 识别当前目标与历史关系；目标关系和证据选择分别判断。
2. 核对候选事实的主体、定义、范围、时间、新鲜度与争议；选择现有证据或明确缺口。
3. 确定语义目标是否清晰、输入是否能自主取得、是否需要真正用户决策。
4. 保持请求意图，表达时间/来源/必需能力；运行方法与工作图由 Planner 选择。
5. 仅在用户显式建立持久记忆时提出记忆候选，维持完整适用范围和证据边界。
6. 根据当前工具 schema 提交控制结果。

澄清职责明确为：目标/外部效果本身不明时由解析器请求；目标清楚而生产前缺少具体输入时保留待办交付，交由已有 Planner/HIL 链处理。实施前沿真实 HIL 继续路径验证，不能把未完成文件请求改成已完成的对话回答。

时间和记忆的详细字段规则放回对应 typed schema，保留语义判断、来源与状态边界。不能用关键词预筛选跳过复杂时间、未知记忆概念或用户确认。

### 4C. Planner

保留目标、真实输入、执行方法、必要工作依赖与最小可验收边界。合并重复的目标范围/来源/工具命名空间提醒。Runtime 仍派生正式身份、资源读取和交付检查。

正常规划、局部表示修正和语义重建按既有状态提供相应规则；已知高频错误的首轮必要提醒继续保留，不一律移到失败后。新 Plan 用 v2，旧 v1 读取恢复不受新表达反向约束。

### 4D. 执行与 Assessment

- 执行提供当前 Step 边界、合法能力、实际输入、采用定义和未解决问题；保留选择下一动作是否有实际进展的原则。
- 统一语言、HIL、目标范围、来源呈现和候选提交的重复说明；候选控制依据当前真实协议和可用工具表达。
- 默认 Assessment 只承担该阶段的语义判断，身份/物理检查仍由 Runtime 绑定。语义内容未看到不能批准。
- legacy Assessment 与当前 result-context 分开维护；不给旧 Run 偷换协议，也不因结果相近忽略协议失败。
- 当前 result-context 已经简化，无需再增加审核层、claim 清单或独立审计门槛。

### 4E. Recovery 与压缩

- Recovery 保持围绕目标、进展、能力、已完成事实、未决失败和未知效果选择新计划；旧 Plan 只是历史尝试。
- 旧局部 revision 的规则只在相应历史协议使用；新 replan 不默认继承旧叶标准/输入。
- 压缩阶段基本职责已经清楚，优先级较低。保留约束、来源、未知和导航能力，不新增正文释放，不把摘要当精确证据或旧授权。

### 4F. 宿主呈现

评估把具体图表 JSON、渲染限制等归入宿主已有的呈现能力链；默认 Desktop/云端的现有图表能力保持。没有明确能力协商时保留完整现行规则。

这项若需要新增宿主协议，单独提交兼容设计并验证后实施，不阻塞其他去重项，不顺带改变默认语言、图表行为或应用 UI。

### 回归与验收

- initial-planning-boundary、plan-draft-continuity、plan-draft-evidence-contract、conversation-reconstruction、human-loop、result-context-assessment、candidate-recovery-chain、recovery-replan-paradigm。
- 同时覆盖执行→评估→发布→消费、在途用户纠正、历史复用/刷新、真实缺输入、撤权、旧配置和重开。
- 每一批规则合并都列出原语义→新呈现位置→案例覆盖；模型实际动作遵守约束。
- 比较完整 Run 的交付成功、首次语义选择、额外 HIL、证据读取、repair/recovery、时间与 Token。不得只报告 System 字符缩短。

## 9. 阶段 5：应用兼容、真实模型与发布

### 9.1 消费路径矩阵

| 消费方 | 必查契约和用户流程 |
| --- | --- |
| 内核直接调用者/第三方插件 | 自定义 System、旧无 sections 输入、可选元数据、完整旧 schema/description、合法输入 parse |
| Local Runtime | 模型配置、运行配置、旧配置重开、标准执行器和自定义 transport |
| Desktop | 多轮纠正、附件/HIL、Skill 切换、文件 patch、登记交付、图表和预览/下载 |
| Multi Runtime / Router / Host | 代理能力协商、两模型协议实际发送、新旧版本往返、云端 Run 和旧 Run 恢复 |
| data-agent | 现有字段/工具来源、查询和结果消费、绑定和错误传播、用户纠正、恢复与结果交付 |
| report-agent / HR 等 Skill 应用 | 正确场景范围、附件/来源/MCP、源数据→生成→检查→登记→业务消费、失败后的目标重建 |

无法访问、无凭据或缺业务数据的路径标记未验证；类型检查、健康检查和 mock 不替代实际流程验收。不得因此宣称整体兼容。

### 9.2 Prefix Cache 与发送边界

所有阶段涉及 Prompt/目录时均检查：

- legacy、stable-prefix-v1、history-prefix-v1；Runtime 配置优先、旧配置兼容。
- 固定规则与精确 Skill 在动态信息之前；当前规则正文和工具集合不变时，revision/身份变化不破坏既有稳定前缀。
- typed sections 与 legacyContentSha256 同源，追加/纠正/布局转换同步更新映射。
- Chat Completions messages/tools、Responses instructions/input/tools 经过 SDK 和 transport 后的权威、配对、内容和位置。
- 新旧代理能力协商；无法理解新字段时完整 legacy 回退并记录边界，非法 sections 明确拒绝。
- Profile/Skill 正文更新、撤权、工具 schema 更新下一请求立即生效。
- 不为优化默改工具排序、strict、toolChoice 或默认布局；这些变化如另行提出，单独评估工具选择质量和真实缓存。
- 原始 usage 的明确零与未报告分别统计；输入缓存命中不等于不占窗口。

基础入口：prefix-cache-contract、history-prefix-contract、context-presentation、context-projection；代理入口为 apps/agentloop-multi-runtime/tests/prompt-prefix-proxy.test.ts；Local 配置入口为 packages/agentloop-local-runtime/tests/model-settings.test.ts。

### 9.3 配对验证与质量门槛

使用相同用户输入、能力/数据版本、配置、provider/model 和明确预算比较基线与候选。把合成、脱敏业务复现、真实业务分别标记；同一随机模型场景多次运行，报告每场景样本数与失败分布。案例数量不足时明确限制，不从单个最快请求推广性能收益。

| 指标 | 验收原则 |
| --- | --- |
| 正式业务交付 | 关键案例满足用户要求；任何授权、来源完整性、未知效果或交付协议回归均阻断发布 |
| 首次决策与调用 | 不以增加 repair、HIL 或读回换取表面缩短；报告每场景首轮成功及变差案例 |
| 完整 Run 开销 | 输入/输出 Token、调用数、修正、额外读取、总时长及必要 CPU/存储统计 |
| 工具目录 | 按实际每轮集合报告；摘要覆盖与旧说明回退分开 |
| 缓存 | 原始 usage 覆盖率、明确零/未知、样本和质量同时报告 |
| 版本和安装 | 源码、构建包、消费方依赖、实际安装、重启后生效各自核实 |
| 历史兼容 | v1 Run 在 v2 宿主恢复、旧评估/局部 revision、旧配置和在途 Run 不被静默迁移 |

正式发布依据是业务质量、兼容性和实测开销的综合结果；不提前承诺固定百分比降 Token 或提速。

### 9.4 发布与回退

1. 形成候选包，保留源码差异、构建和依赖身份；先在隔离的应用配置验证。
2. 分别记录源码测试、候选包类型检查/构建、安装重启、真实模型与业务验收结果。
3. 仅将已通过覆盖范围的改动纳入对应宿主发布；下游未验证则明确标记剩余风险。
4. 复用现有安装/发布/回退流程，不为本方案增加平行策略系统。若确需新的配置协商，先明确旧宿主回退语义，不静默切换默认值。
5. 回退到已记录的包/规则版本；已发生的 Action、Result、交付和失败记录保持，不重放未知效果、不删除内容、不重标旧 Run。
6. 发布后只持续观察本方案需要的质量与开销指标。发生回归，按具体阶段回退和定位，不能通过放宽正式验收隐藏问题。

## 10. 本轮交付与后续实施记录

本轮只新增本方案文档。审阅已完成定点源码核对、静态工具目录构造、基础 System 装配字符统计及 operation 双份投影的受控标记检查。以上不是实现后的回归或真实模型验收。

后续各阶段结果记录至少包含：

- 最终改动及受影响的应用/公共类型/协议/默认行为；
- 保留的必要信息、具体去重位置及兼容措施；
- 源码、包、配置、模型与数据版本；
- 执行的测试及实际业务流程，失败、未运行和无法访问的边界；
- 首次正确性、最终交付和完整 Run 开销对照；
- 尚未安装/重启/发布/验收的事项及可操作回退依据。

## 附录 A：静态工具复核清单

以下 36 个名称是审阅时定义清单，不能当某次请求的可见目录。字符数是 description 快照，不含 schema；阶段 0 重新生成。

| 组 | 工具 | 字符数 |
| --- | --- | ---: |
| HIL | request_human_loop | 517 |
| 记忆/发现 | recall_task_knowledge | 1,300 |
| Result | read_result | 620 |
| Result | materialize_result_json | 436 |
| 记忆/发现 | record_execution_insight | 1,604 |
| 工作区 | computer_list_directory | 176 |
| 工作区 | computer_read_file | 765 |
| 工作区 | computer_find_files | 363 |
| 产物检查 | verify_artifact_acceptance | 733 |
| 工作区 | computer_search_text | 374 |
| 表格 | computer_inspect_table | 183 |
| 表格 | computer_compute_table | 248 |
| 写入 | computer_write_file | 1,289 |
| 写入 | computer_patch_file | 2,372 |
| 命令 | computer_run_command | 1,869 |
| GUI | computer_snapshot | 35 |
| GUI | computer_click | 24 |
| GUI | computer_type_text | 43 |
| GUI | computer_press_key | 45 |
| GUI | computer_navigate | 49 |
| 转换 | convert_artifact | 1,547 |
| 可见目录 | visible_list_directory | 189 |
| 可见目录 | visible_find_files | 346 |
| 可见目录 | visible_index_directory | 722 |
| 可见目录 | visible_extract_tables | 532 |
| 可见目录 | visible_search_text | 462 |
| 可见目录 | visible_read_file | 559 |
| 可见目录 | visible_read_files | 299 |
| 上传来源 | read_source | 557 |
| 上传来源 | extract_source_tables | 542 |
| 上传来源 | materialize_source_file | 564 |
| Skill | load_skill | 452 |
| Web | webfetch | 682 |
| Web | websearch | 1,212 |
| 交付 | register_artifacts | 689 |
| 旧交付兼容 | bind_delivery_target | 326 |

## 附录 B：阶段专用控制工具

同名工具可能有按 Run 固定的协议变体，不以同名推导相同输入 schema。

| 阶段 | 控制工具 |
| --- | --- |
| 会话/在途输入 | resolve_conversation_turn、submit_conversation_turn_correction、submit_run_input_decision |
| 规划 | submit_outcome_plan、request_planning_input、submit_plan_field_correction |
| 执行 | submit_step_candidate、resolve_temporal_scope |
| 评估 | submit_assessment、repair_assessment |
| 恢复 | submit_recovery_decision、submit_recovery_replan、submit_recovery_graph_correction、submit_recovery_field_correction、submit_plan_revision_assessment、read_recovery_evidence |

阶段工具、动态 Skill action 和外部 MCP 另行从真实配置/Run 统计，沿同一“首次必要信息完整、当前状态清晰、精确契约不变”的标准优化。
