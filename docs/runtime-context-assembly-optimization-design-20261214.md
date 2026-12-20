# Runtime 上下文装配优化设计

## 目标

首要目标是让每个阶段的模型清楚看到当前目标、有效约束、已确认事实和未解缺口，并在首次决策时选对下一步；减少重复正文和输入 token、模型轮次及延迟是次级收益，必须与业务正确性一同度量。装配器只生成单次请求的派生视图，不建立第二套事实或授权状态；规划、执行、评估、恢复和发布仍分别由其正式拥有者声明需要。

设计依据包括本次同题隔离真实 Run `debfac00-3850-4c5d-9a38-2a8f27df0e96`、[上下文分析和 Run 数据](/Users/zhujun/coding/agentloop/docs/report-prefix-context-analysis-d0b4bbac-20261214.md)、[稳定前缀实现与验证](/Users/zhujun/coding/agentloop/docs/prefix-cache-implementation-results-20261205.md)、[长历史前缀布局验证](/Users/zhujun/coding/agentloop/docs/history-prefix-implementation-results-20261205.md)，以及当前 `StageContext`、`PromptSections`、`ContextProjectionNeed/Provision`、`ContextPresentation`、`DecisionWorkingSet` 和正式 Result repository 实现。

```mermaid
flowchart LR
  O[正式拥有者<br/>Intent · Plan · HIL · Skill · Result · Working Set] --> N[阶段 need 与 source provision]
  N --> A[单次 invocation 的类型化装配映射]
  A --> C[选择当前 consumer 与 carrier]
  C --> P[PromptSections · native history · tool schemas · ResultRef]
  P --> E[同一布局编码器<br/>预算估算与协议编码]
  E --> W[SDK / transport wire 核对]
  W --> D[有界诊断与供应商 usage]
```

装配映射是从正式拥有者读取事实后生成的单次视图，不写回并取代 Plan、Result、授权或历史记录。

## 本次暴露的问题

Run 首个至末个执行请求的 Runtime context 从 45,577 增到 109,139 字符，增加 63,562。Skill 激活后，正文和 Runtime 加载包装一起占 6,514 字符，其中作者提供的 `SKILL.md` 正文 3,607 字符，loader 元数据和动作目录 2,890 字符。Runtime wrapper 中两个包目录字段重复提供同一路径；一个 executor 的两个 action 又同时列在 Skill 加载正文和模型工具目录中。工具 schema 提供了参数结构，动作目录没有重复完整 schema，但重复了名称、归属和调用说明。

45,577 字符的执行基线已经出现在 Skill 加载和报告 MCP 返回之前。当前 `buildStepRuntimeContextSnapshot` 一直装配当前步骤、semantic frame、handoff frame、result bindings、工具选择策略、evidence policy、decision authority 和工作区信息；其中 `beforeAcquiringEvidence` 是一段较长的通用流程说明，而同一执行叶中的 Skill 又有自己的取数与 Result 承接步骤。仅靠总量不能判断各字段字节数，也不能断言某一规则不需要；应比较它们和当前 step 的缺口、绑定与下一项可用操作，找出阶段完成后仍然原样驻留的说明。

Report Data MCP 两次成功返回的完整业务数据共 9,082 字符。服务端以 `structuredContent` 返回精确数据，另以 179 字符文本返回摘要；AgentLoop MCP adapter 再生成 `text`、`content`、`raw` 和 `evidenceReceipt`，引入可测的包装重复。模型投影能去掉部分别名，但仍同时发送摘要和回执。该重复低于 Runtime context 增长一个数量级，不能解释其余增长。

现有 `modelInvocationComposition` 能核对互斥顶层组成，但 Runtime context 只有总字符数。其 `decisionContextDiagnostics` 通过标签和正则解析工作集；本次执行 Runtime context 使用 `<execution_context>` JSON，所以工作集、当前证据等子项显示为 0。该数值是诊断未覆盖的结果，不表示这些内容不存在。Assessment 有单独统计，但不能代替执行阶段的分项记录。

### Prefix Cache 的现状和约束

本次 Run 实际采用 `history-prefix-v1`。Skill 激活后，`instructions` 组件维持 26,442 bytes；`tools` 从 35,733 bytes 稳定到产物登记阶段工具集变化，再在末轮保持 36,893 bytes。历史按当前投影 append、unchanged 或 rebuild；rebuild 出现在执行步 5、8、9。Runtime 动态尾部 `runtimeState` 从步 2 的 66,719 bytes 增到步 10 的 135,992 bytes，且每轮内容都变化。13 个模型请求累计 489,892 input tokens、79,872 明确 cache-read tokens（16.3%），6 个请求明确为零。该 Run 证明布局诊断和供应商 usage 可同时观察，不能由一次样本推断 cache 命中带来时延收益。

稳定 `instructions` 的缓存降低重复前缀的供应商计算量，不减少实际输入 token 或上下文窗口占用；cached tokens 仍完整计入窗口。删减重复的稳定 loader 内容仍能降低上下文大小，但会在新版本首次请求重建前缀，这是语义更新应允许的变化。需要评估它在后续请求上的收益，不能为保持旧缓存而冻结 Skill 或当前权限。

历史配对实验也显示供应商差异：`history-prefix-v1` 在合成增长历史上分别取得 Qwen 80.71%、DeepSeek 83.10% cache-read 占比；Qwen 平均首字时延下降 34.2%，DeepSeek 平均时延则上升约 11%。所以方案以压缩**当前动态尾部中不需要模型读取的内容**为目标，保留稳定内容和历史已有的缓存布局。`stable-prefix-v1` 与 `history-prefix-v1` 的既有顺序不能混为一套：前者保持规则/Skill 后接 Runtime 动态区与原历史；后者保持规则/Skill → 保留的原生历史 → 最新高优先级 Runtime 尾部。首批不改这个顺序，不把运行时状态搬到历史前面，不阻止合法的历史重建，也不为缓存冻结 Skill、授权或工具 schema。

本次每个执行请求的 `contextPresentation.wireVerified=true`，StageContext 的 5 项 needs 均被标为 locally satisfied，`repeatedDeclarations=0`、`repeatedAtomBytes=0`；但它同时声明 `semanticCoverage=local_renderer_declarations_only`、`semanticDuplicateCoverage=unknown`。这证明当前已声明输入可在最终编码中定位，不能证明 Runtime tail 内没有未声明字段或语义重复。新的分段测量应沿用现有 source/need/provision 与最终 wire 核对，并将 Runtime tail 的每段变化关联到同次请求的 historyContinuity、orderedPrefix、工具 schema hash 和真实 cache usage。此次 Run 的两个 planning 请求及 assessment 请求 `comparisonAvailable=false`，执行阶段首轮后可比较；后续基准需核对这些入口实际使用的 Run/phase/store scope，不能把未比较请求算作稳定前缀证据。

## 装配器应维护的单次请求视图

继续使用 `assembleStageContext`、`ContextProjectionNeed/Provision`、`PromptSections`、`contextNeedsForSections`、`contextSourcesForSections`、`decideContextProjection` 和 `prepareContextPresentation`。扩展这条现有临时映射链，为嵌套 typed fragment 保留编码长度和 carrier 位置；不另加 `ContextAssemblyLedger`、第二套 need 解析器或新的业务状态。映射由各正式拥有者提供字段，不另存一份业务状态。每个待呈现项至少关联：

- owner 与来源身份：producer、ResultRef、Skill/action、CanonicalRunState 字段或 Plan 输入。
- version、scope、selection、precision，以及对应的当前阶段 need。
- 实际提供情况：完整值、结构化摘要、精确引用、read_required 或 unsatisfied。
- 选定 carrier、呈现范围、稳定性，以及该呈现是主值还是有明确原因的重复。
- 恢复能力由授权、Result repository、实际 reader 和保留契约提供；缺少这些证据时保持 unknown。

这些判断彼此独立：来源适用性、当前 need、实际 provision、呈现与提交、可恢复能力、驻留决定都不能折叠成一个 `satisfied` 标记。映射描述具体请求中如何编码，不赋予权限，也不能用不完整的依赖图或未引用推断以后不再需要。

装配顺序建议为：

1. 阶段拥有者声明本阶段必需的当前输入、标准、授权和结果需求。执行阶段只投影当前叶契约与实际依赖；评估仍按 Assessment 自己的证据要求装配；Recovery 基于当前目标和正式进展重新规划。
2. Runtime 把生产者提供的类型化字段映射到稳定规则、当前合同、Skill、动态状态、正式 Result 引用、历史和工具目录等 carrier。相同来源、版本、scope、selection 和精度的精确值可以在同一编码根里共享；不同 Result 身份和不同范围必须保留。
3. 为每项需求选择对当前 consumer 足够的表示。模型需要判断的关键值在当前请求直接可见。确定性 Skill action 需要消费的大型数据可以由已授权的 Runtime 工具按 ResultRef 读取；此时模型视图保留足以选择该 action 的 Result 身份、来源、范围、状态和准确的读取能力，不把“可读取”伪装成模型已读取。Assessment 或发布确实需要正文时，由其消费者获取精确内容并留下呈现证据。
4. 按 Runtime `promptLayout` 从类型化区块构造请求。`stable-prefix-v1` 与 `history-prefix-v1` 各自保持已验证顺序；恢复提示、授权和最新状态放在各自布局规定的动态位置。预算估算和实际发送复用同一编码器；Sections 不存在、失配或代理不支持时保留完整 legacy 内容并记录降级。

## 可优先改造的流程

**先修观测。** 扩展现有类型化 `ContextProjectionNeed`/`Provision`、`PromptSections` 来源映射和 `ContextPresentation`，为执行请求记录来源段级字符数与哈希：稳定 Skill 正文、loader 元数据、执行合同、working set 中的 currentEvidence / actionHistory / inventory / receipts、runtime result context、循环状态、native history、tool schemas。计数在结构化内容装配时生成；最终请求边界验证每个来源实际进入哪个 carrier。再与现有 prefix diagnostics 的 instructions/history/runtimeState/tools 组件及供应商 usage 对齐。保持有界，只记录身份摘要、范围、计数和映射状态，不记录正文、凭据或私有推理。不要建立第二套需要/状态账本，也不要解析最终 Prompt 猜来源。

**收拢 Runtime 通用包装。** 让 named action 工具 schema 成为可调用动作和参数的权威目录；Skill loader 只提供 Skill 的精确作者正文和当前调用真正需要的 package alias。删除重复包路径和无用的动作目录描述。HIL、路径、named-action 规则等 Runtime 不变量只在其正式拥有者处呈现一次；旧宿主仍收到兼容的完整表示。

**按当前需要装配通用策略。** 以正式 step binding、evidence contract、Result bindings 和当前 gap 决定哪些通用操作规则需要出现在这次判断里。来源获取尚未满足时提供读源纪律；已有完整 scope-matched Result 且当前阶段没有新来源缺口时，不重复长篇解释如何发现和读取数据。撤权、冲突、失败和未知效果规则仍由拥有者按当前事实呈现；不能因“已调用过”或 history 未引用就省略。

**按 consumer 交接大型 Results。** `materialize_result_json` 已能按授权从 Runtime Result repository 读取 ResultRef 并写入完整、校验哈希的 evidence bundle。可以把 Skill 的 MCP Results 声明为该 deterministic action 的消费输入，让模型用准确的 ResultRef 选择并物化，避免先把完整行正文放入每次模型请求再由 Runtime 读取同一 Result。正式 Result 和来源身份继续保留，Assessment 能力、权限范围和历史恢复不因此改变。先覆盖 MCP 成功、失败/partial、同请求多个 Result、权限撤销和跨步交接，再判断自动绑定与模型显式选择的边界。

**统一 MCP 面向模型的结果投影。** 正式 Result 保留原始 `structuredContent`、producer identity、调用参数、版本和审计回执。模型 projection 可去除 `text`/`content` 的别名重复，并避免把从同一文本摘要机械展开的 1 KB `evidenceReceipt` 与摘要同时提供；需要的来源事实可用一个有界摘要加 ResultRef 表达。执行器需要完整数据时从正式 Result 读取，不从摘要重建。MCP API 业务 payload 的字段裁剪由 Skill 与服务共同确认，不按字符串使用次数自动删列。

**按当前工作图缩小工具描述面。** 当前 `report_data_call` schema 约 1 KB，整个 Report Data MCP 的两工具目录约 2 KB；真正可见的总工具目录约 34 KB。可以评估平台授权的 MCP source/operation 与当前 admitted Skill action 的交集，减少无关 operation schema。与此同时，`prepare-inputs` 与 `generate` 在 Skill manifest 中重复声明同一个大 `request` schema；可评估由正式当前请求绑定共享输入定义，避免每个 action 重载完整领域描述。工具授权仍按 Run grant 决定，不能为缓存冻结旧工具。

## 分阶段验证

第一阶段只加临时装配映射和 wire 统计，以同题真实 Run 取得 execution / assessment / recovery / publication 的子段基线，不改生命周期或默认布局。第二阶段先去除确认过的精确包装重复和重复通用说明，检查每项来源的身份、版本、scope、selection 与当前 need。第三阶段再接入针对 deterministic consumer 的正式 ResultRef 交接，覆盖读回、失败和撤权。每阶段都验证 Run 工具选择与首次参数正确、Result 没有被重新取数或重建、DOCX 与正式来源一致、History 和 assessment 满足原证据契约、历史 Run/旧 Host 可读；同时比较各阶段 token、轮次、时延和供应商缓存 usage。

不因缓存命中、年龄、未引用或已转成文件就释放正式 Result；内容容量不足时明确报告缺口。只有来源及范围证据证明当前 consumer 不再需要精确正文，并且可信 resolver 能在授权下恢复时，才另行评审驻留策略。
