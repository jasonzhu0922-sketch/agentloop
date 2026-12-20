# 当前内核 System 注入逐项审查

日期：2026-12-18。状态：**审查与原文导出完成，建议尚未实施**。本轮没有修改产品源码，没有安装、重启、部署、真实模型调用或业务验收。

当前内核确有可继续精简之处，主要是**同义规则重复、共享规则混入阶段专属细节、条件教程常驻，以及模型可见协议与内部包装措辞混用**。不是发现整份 System 被简单重复发送，也不能通过删掉所有跨阶段相同规则解决。

本审查是 AgentLoop 通用内核审查，不是问数专项。会话答复与工作区操作/文件交付能力共存；不能因为最终 surface=conversation，就取消脚本、文件、转换或工作区能力。应用自定义 systemPrompt、应用能力目录和领域流程均未计入下列内核数字。

## 原文与逐项结果

| 内容 | 入口 |
| --- | --- |
| 11种阶段/条件组合，320项原文、来源分段、字符数和逐项审查 | [System逐项审查](../verification/kernel-system-audit-20261218/item-review.md) |
| 可机器读取的逐项分类与原文 | [item-review.json](../verification/kernel-system-audit-20261218/item-review.json) |
| 工作集、动作解释、可选协议、写入预算及Runtime视图 | [Runtime逐项审查](../verification/kernel-system-audit-20261218/runtime-item-review.md) |
| 历史重建、收敛、失败修复、工作产物声明等15组条件源码原文 | [条件注入源码审查](../verification/kernel-system-audit-20261218/conditional-source-review.md) |
| 字符、分段及两个API离线编码文件索引 | [inventory.json](../verification/kernel-system-audit-20261218/inventory.json) |
| 当前源码快照身份与审计后漂移核对 | [source-manifest.json](../verification/kernel-system-audit-20261218/source-manifest.json)、[review-validation.json](../verification/kernel-system-audit-20261218/review-validation.json) |

逐项分类区分保留、语义重复、合并候选、条件化候选、字段下沉、阶段错位、协议路径错位和结构载体。复用同文审查意见只避免重复审查，不意味着不同阶段可以不提供自身所需规则。320项含标签、结构数据及条件变体，共139种不同文字。

## 当前基础体量

字符按 JavaScript `string.length`（UTF-16 code units）统计，不是Token，也不是实际供应商计费量。下列为当前生产builder在通用合成输入下的输出；Runtime内容随输入和正式状态变化，不能视为所有Run固定大小。

| 阶段/条件 | 基础System字符 | 合成Runtime字符 | 完整原文 |
| --- | ---: | ---: | --- |
| Resolver | 24,755 | 未在此探针装配 | [原文](../verification/kernel-system-audit-20261218/exports/resolver.md) |
| 按需Planner | 12,908 | 9,527 | [原文](../verification/kernel-system-audit-20261218/exports/planner.md) |
| Execution最终交付叶 | 10,677 | 8,994 | [原文](../verification/kernel-system-audit-20261218/exports/execution-final.md) |
| Execution中间叶 | 8,898 | 8,994 | [原文](../verification/kernel-system-audit-20261218/exports/execution-intermediate.md) |
| Execution澄清叶 | 9,607 | 8,994 | [原文](../verification/kernel-system-audit-20261218/exports/execution-clarification.md) |
| Assessment | 8,042 | 6,279 | [原文](../verification/kernel-system-audit-20261218/exports/assessment.md) |
| Recovery | 3,052 | 4,233 | [原文](../verification/kernel-system-audit-20261218/exports/recovery.md) |
| 运行中用户输入解释 | 1,724 | 3,217 | [原文](../verification/kernel-system-audit-20261218/exports/run-input.md) |
| Compaction | 188 | 无 | [原文](../verification/kernel-system-audit-20261218/exports/compaction.md) |
| Execution最终叶＋时钟 | 11,493 | 8,994 | [原文](../verification/kernel-system-audit-20261218/exports/execution-clock-only.md) |
| Execution最终叶＋时钟＋已解释时间区间 | 12,986 | 8,994 | [原文](../verification/kernel-system-audit-20261218/exports/execution-time-resolved.md) |

RunService通过 `withRuntimeClock` 包装各阶段模型调用，基础行没有计入该公共追加；单列两个时间条件例子。时钟例子增加816字符，时钟及区间例子增加2309字符。供应商编码器还会追加工具调用规则，最终高优先级内容见每阶段 `*-chat-wire.md/json` 与 `*-responses-wire.md/json`，不能仅以基础System行代表最终请求。

Execution最终叶10,677字符中，默认base只有266，内部信息边界648，contract为9506，profile251，其余为分隔字符。主要审查对象是contract和Runtime指导，不应只盯默认中文base。Planner的base4918/contract7338；Assessment的base2424/contract4738。这些分段长度含共享规则，不能跨请求相加后称为可省量。

Runtime附加样例：工作集说明3391、动作解释647、共享可选协议1610、写入预算视图1258字符。这些有条件出现，不能全部相加为每轮固定负担。摘要格式及要求1877字符位于user角色，不是System；Runtime视图11236是pretty JSON展示长度，对应合成发送内容8994字符，不可混计。

## 重点发现与处理方向

| 优先级 | 位置/原文片段 | 判断与目标 |
| --- | --- | --- |
| P0 协议一致性 | `EXECUTION-TIME-RESOLVED-040`: `propose planRevision.temporalScopeRevision ... during recovery`；`RECOVERY-006`: `supply temporalScopeRevision beside plan` | 公共时钟提示教内部包装路径，当前模型工具 `submit_recovery_replan` 则要求与plan并列。修提示的模型可见路径；时间修订能力继续保留。内部 `decision.planRevision.temporalScopeRevision` 的存在不是模型schema依据。 |
| P0 架构措辞 | `RUN-INPUT-001`: `active plan-first Run` | 当前为目标执行与按需规划，应更新角色说明；这句话不能证明旧Plan-first入口还在执行。 |
| P1 同请求语义重复 | `EXECUTION-FINAL-002/019`中文规则；`017/029`Runtime责任；`006/018`及Runtime `decisionAuthority.instruction`的HIL规则 | 各主题单一拥有者、同请求一次表达。HIL纠正时序、变更须再确认、profile不授权限等独有语义不能顺手丢掉。默认base可被应用替换，不能仅删其中一处就假设所有调用仍有规则。 |
| P1 System与Runtime重复 | `EXECUTION-FINAL-022`: `Before any next action, assess its expected marginal benefit...`；Runtime `toolSelectionPolicy.marginalBenefitDecision`: `Before every next action, decide whether it has material expected benefit...` | 同次请求有两段近同义决策规则。以当前缺口和边际收益形成一个规则来源，派生数据保留。`020/021`与handoff的当前/下游边界也有相交。 |
| P1 共享规则职责混放 | `RESOLVER-011`、`EXECUTION-FINAL-012`等共享段落包含 `In assessment, mark ... contractCheck.status=invalid` | Resolver/Planner/Execution需要“推断和目录不升级为用户义务”，不需要Assessment输出字段教程。字段语义放Assessment一次；同阶段已有 `ASSESSMENT-010` 也表达它。 |
| P1 答复样式全阶段常驻 | 共享段落的技术溯源展示、单值一句话、表格、后续建议；Execution `025`再次说明 | 全阶段保留请求范围原则；具体最终呈现归交付阶段，评估只看用户明确要求。显式审计、详细分析仍须提供足够细节，不能简化为一律短答。 |
| P1 Resolver条件教程 | `RESOLVER-003/015/016/019/043–050`历史复用；`030–033`目录绑定；`035/057`能力目录；`060–062`记忆 | 基础builder无参且这些规则常驻。按Runtime提供的真实候选、允许控制协议和宿主记忆能力构造必要分支；无历史仍保留不伪造来源等核心边界。已有 `resolver.history` 条件追加，应与base重复主题统一。不能因用户句子完整或省略就直接决定是否需要历史。 |
| P1 图表教程 | `EXECUTION-FINAL-026`，1064字符，从 `Conversation Markdown supports inline charts...` 到类型、标签、序列上限及禁止其他表达 | 最终叶即携带完整教程，没有在此builder核对本任务实际图表需要或宿主渲染能力。图表语法归宿主呈现契约，按当前需求提供。1064是整段体量，不是已验证可删1064。保留图表和工作区产物能力。 |
| P1 工作集与协议说明 | 工作集第3段 `Optional _agentloopContext.updates...` 与共享协议 `This argument is optional...`；carry/retain及读取说明在多载体出现 | 当前已是可选，整份schema按请求提供一次，没有“每工具重复全schema”的证据。继续统一文字职责，schema管字段，Runtime数据管当前状态，失败时给诊断；不得重新要求普通动作重述目标/进度。 |
| P2 Planner可推导字段 | `PLANNER-016/018/019/021/023–026`；Resolver `028/029/031/033` | 固定枚举、互斥、字段清单归schema；已唯一确定的mode联动、来源绑定及证据映射由Runtime推导；真正目标、方法、输入和依赖选择仍由模型做。不能只短Prompt却留模型重复声明和多处事实。涉及接口时生产者、消费者同步迁移。 |
| P2 写入教程 | `boundedAuthoringContext`从“短内容一次调用”到overwrite/patch/append/未知效果；当前只按可见写入工具存在启用 | 数值budget和已提交回执是动态事实，不全是冗余。固定工具字段说明归工具契约，长篇或实际截断恢复才给完整续写指导；普通会话任务仍可需要写文件，不按最终surface裁掉能力。 |
| P2 工作产物旧教程 | `COND-09`含 `旧评估契约兼容`、`delivery_target`、`outputBindings`及声明形状；当前决策指令还说 `Legacy target selection remains compatible` | 与register_artifacts正常交付路径并列占用指导。先沿当前评估目标及下游消费者核对真实使用；触及该协议应整体迁移并删除旧路径，不新增兼容桥。本审查不宣称这些字段已经无消费者，也不直接删掉未知效果或历史事实。 |
| P2 收敛限制 | `COND-03/04/05`含 `Return 1-3 short sentences`，同组另有完整候选及用户交付要求 | 对文件交付摘要可合理，对用户要求完整长文的会话交付可能冲突。按当前交付契约而非统一句数收敛；失败修复仍按失败条件一次回传，不能叠加同义提示。尚无本轮真实模型失败复现。 |

## 必须保留的边界

用户原文、有效修订与带作用域的HIL权威、当前授权与撤权、来源身份/版本/范围、精确必需内容、未决冲突和未知效果、当前目标及正式交付验收均须保留。同字节可以共享编码，但不能把不同来源合并为一个事实，也不能把“曾呈现”当作已读取、已理解或已完成。

Assessment当前只判断交付与用户要求的匹配，不执行独立穷尽QA；显式要求的核验仍是交付要求。Recovery当前3052字符，没有必要为了各阶段长度一致继续砍短。Compaction基础System仅188字符，优先级低。

当前没有在这11个基础System的非空逐项文本中发现同请求完全相同的整项重复。这个检查不覆盖所有动态组合；System与Runtime之间的语义重复已经另列。不能用字符串去重替代职责和信息需要判断，也不能把139种唯一文本与320项之差当成节省量。

## 后续实施的收敛顺序与消费边界

1. 先修模型可见协议路径和架构措辞；接着统一同请求语言、HIL、Runtime责任、边际收益及handoff规则，保留每条独有条件。
2. 将共享规则拆成各阶段最小充分视图，从现有正式来源派生；不建立新ledger/catalog。历史、能力目录、记忆、图表、写入教程按当前真实需要和可用契约装配，不按领域关键词或最终交付surface粗裁。
3. 对模型重复填报的确定性字段制定整体接口迁移；控制schema、Runtime绑定、Admission和所有下游调用方同步处理，不能保留双协议或静默fallback。
4. 验证内核直接调用、Local Runtime/Desktop、Multi Runtime/代理、Data Agent及其他业务模块。具体应用上下文仅作为兼容消费路径，不作为内核优化目标。公共调用和自定义base尤其要验证单处规则被覆盖后仍充分。
5. 运行阶段/来源/精确性/撤权/未知效果回归及Chat/Responses最终发送体、稳定前缀/历史尾部权威、新旧宿主协商检查。按改动补消费方类型检查和构建；真实模型覆盖会话长文、会话同时使用工作区、文件交付、多输出、历史复用与刷新、时间纠正、恢复和撤权。比较首次正确决定、无效修正、最终交付、调用数、字符/Token及耗时。

在精简后的真实模型和业务交付验证之前，不把候选段落大小承诺为可删字符，更不承诺成功率、成本或缓存收益。此次审查没有以应用真实业务验收代替源码证据，也没有以离线发送体核对代替真实业务验收。

## 本次核对证据与限制

当前内核287个源码/配置文件已留hash快照，构建成功；仅审计编译副本追加导出私有builder/常量的instrumentation，产品源码未改。审查结束核对这287个文件未漂移。完整导出通过实际builder或其当前常量获得，输入为通用合成目标；两种OpenAI兼容适配器使用mock fetch编码，共22份高优先级发送体，没有向供应商发请求。

完整性校验覆盖11种组合的原文字符/hash、逐项字符/hash、分段内容包含关系、22份发送体hash与协议文件覆盖，以及导出中没有headers/apiKey字段。导出仅含源码提示、合成Runtime与公开工具契约，不采集实际私有Skill、连接凭据或用户业务正文。

这不是已部署实例抓包，不统计12月17日或其他自然日的实际请求量/运行效果，也不是所有条件的组合穷举。额外15组条件源码已单列审查；未把条件摘录当作已经在该fixture发送。历史/记忆/权限/Skill/工具目录的真实大小与组合、模型精简后决策质量、应用安装重启和最终业务交付仍未验证。
