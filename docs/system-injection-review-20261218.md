# System 注入逐项排查

2026-12-18。已导出本批隔离实模真正传给 fetch 的 system/developer 内容，并保留类型化分段原文。没有记录请求头、凭据、URL 或普通用户/工具历史。

**优化对象是 AgentLoop 通用内核；问数只是当前消费样本，不是内核定制目标。** 核心候选是公共规则的重复、目录与教程的条件装配、模型接口与 Runtime 内部字段的职责边界。Data Agent 自有指令的重叠另归应用，不计入内核精简收益。前一轮正文改写虽使 PDF 首轮 Runtime 少 1,475 字符（4.6%），但同条件类别问数基线 13 次调用完成、候选 31 次调用失败；已撤回该正文改动，未安装、重启或部署。不能用 PDF 字符下降替代跨消费方验收。

用户已澄清既有设计：最终在会话回答，不影响工作区交付能力。因此本报告撤销“会话目标与 workspace/document 画像不同就属于错误”的判断。最终展示面、可用工作区能力、当前动作和强制交付义务分别核对；不按 conversation 关闭文件、脚本、中间结果或工作区产物能力。

## 原文与测量边界

- [Execution System 契约逐项原文：C01–C26](../verification/context-body-pi-20261218/private/system-audit/execution-contract-items.md)
- [应用基础指令逐项原文：B01–B20](../verification/context-body-pi-20261218/private/system-audit/application-base-items.md)
- [首轮执行：实际发送的 System 全文](../verification/context-body-pi-20261218/private/system-audit/first-execution-wire.md)
- [首轮执行：类型化来源分段全文](../verification/context-body-pi-20261218/private/system-audit/first-execution-sections.md)
- [Skill 加载后的实际发送](../verification/context-body-pi-20261218/private/system-audit/after-skill-wire.md)、[执行峰值的实际发送](../verification/context-body-pi-20261218/private/system-audit/peak-execution-wire.md)、[Resolver 实际发送](../verification/context-body-pi-20261218/private/system-audit/resolver-wire.md)
- [机器可核对的分项数据](../verification/context-body-pi-20261218/system-injection-audit.json)

原文来自已撤回候选的隔离请求，不是已部署实例检查。候选仅 `execution-context-policy.js` 与冻结基线不同；固定 System 的生产者 `run-service.ts`、`runtime-clock.ts`、`dynamic-prompt.ts`、`user-authority.ts` 和 Data Agent `agent.ts` 均与已核验来源指纹一致。因此下面的固定 System 问题也存在于当前这些生产者中。Runtime 尾部另含冻结内核的旧决策注释协议；共享工作区已将其改成可选，不把旧快照误算成当前新发现或本轮收益。

字符口径为 JavaScript 字符串长度（UTF-16 code units）。工具 schema 不包含在本表。

| 注入来源 | 首轮字符 | System 正文占比 | 用途与审查结论 |
| --- | ---: | ---: | --- |
| system.internalInformation | 648 | 3.8% | 内部信息边界；应保留一个稳定拥有者 |
| system.base | 3,160 | 18.5% | Data Agent 应用扩展，共 20 条；其重叠是消费方发现，不是通用内核减字预算 |
| system.contract | 9,506 | 55.6% | 通用执行契约，共 26 条；含重复义务、答案风格和完整图表教程 |
| system.profile | 497 | 2.9% | 指导画像；与最终展示目标不同不能单独证明错误或新增文件义务 |
| system.runtimeTime | 2,274 | 13.3% | 时钟、已采用区间及长说明；含内部 Recovery 字段路径 |
| system.semanticRetrievalMcp | 1,017 | 5.9% | Data Agent 原生 MCP 扩展；与应用 B05/B13/B15 等的重叠另归消费方 |
| System 合计（含分隔符） | **17,110** | 100% | 不能把上述全部当成可删字符 |

实际高优先级消息还包含 Runtime 状态与 Skill：首轮共 **64,565** 字符；Skill 加载后 **77,158**，失败试验执行峰值 **127,767**。这是该失败试验的增长，不是正常任务的通用峰值。首轮 Runtime 逻辑正文为 43,710 字符；外层 JSON 编码后该 payload 为 46,732，包裹/转义额外 **3,022** 字符。没有重复发送整份 promptSections；差额来自已知传输编码，不能把它误判成正文重复。改变这种布局需要独立版本与两协议核对。

## 优先处理的结构问题

| 问题 | 直接证据 | 负责层与建议 | 不可直接删去的内容 |
| --- | --- | --- | --- |
| 会话展示与工作区能力并存：撤销原错误判断 | 正式 deliverable 为 `surface=conversation, kind=none, action=none`；指导 profile 为 workspace/document。这两者不能直接视为冲突 | `stepRequiresFileOutput` 独立依据正式 artifactTargets/evidenceContract 判定强制文件义务，不以 profile 标签判定。优化应核对是否错误增加义务，不能强制两个字段相等或关闭工作区能力 | 最终展示面、合法中间文件、脚本、可选产物和工作区交付能力 |
| 常驻全局 Skill 目录 | runtime.state 中 work-transition 追加了 10 个 Skill，JSON 共 **5,139** 字符；普通 SQL 当前只绑定 data-analysis，runtime.profile 又有该 Skill 的详细目录 | 审查工作切换/规划的能力选择边界；普通执行先保留绑定方法，真正进入工作切换时才提供所需候选。不可简单删掉合法备选方法 | 方法选择有歧义时的合法候选、撤权与当前能力可用性 |
| 可写能力触发完整容量/续写教程 | runtime_bounded_authoring 共 **1,260** 字符；代码在可见 boundedContentTools 非空时注入，不是由 profile 的 document 标签触发 | 内核按真实可见工具、参数容量、已提交写入与截断恢复状态区分常驻短规则和具体续写说明；不能仅因最终在会话回答就移除写入指导或能力 | 模型真实输出/参数容量、合法写入选择、已提交事实和未知效果后的安全恢复 |
| 每轮携带完整图表语法 | C23 共 **1,064** 字符，包含 JSON 样例、48 labels/6 series 等限制；本轮尚在查库 | 图表/最终呈现契约由渲染能力拥有，按实际呈现决定提供；不要在每轮取数时重复整份教程 | 支持的真实格式、精确值、缺失值及渲染限制 |
| 多处重复规定用户要求与最终答复范围 | 内核 C06–C13、C22 内部有交叠；Data Agent 的 B10–B12/B18–B20 是独立应用扩展 | 内核用户权威规则一处维护；应用保留实际业务差异；宿主声明呈现能力。不能用通用投影规则解析或删改应用领域指令 | 原用户原文、纠正、HIL、明确的详细交付要求与应用扩展 |
| 多处重复结果复用和“不再重查” | B09/B12/B17、宿主 MCP 指导、toolSelectionPolicy、工作集、Result reader 协议分别解释 | 按职责拆开：一处解释来源/范围；Runtime 给精确绑定与读取缺口；schema 给参数/selector；失败时给修复诊断 | 版本、范围、完整性、未知效果、当前 reader 权限 |
| 时间指导把内部包装路径教给模型 | 原文要求 `planRevision.temporalScopeRevision`；当前模型 schema 为 `submit_recovery_replan.temporalScopeRevision`，与 plan 并列 | 同步 Runtime 时间说明和 Recovery 模型契约；执行阶段只应知道当前正式区间及不能静默改期 | 时间修订能力仍存在，不能称整项协议已退役；不得放宽期间校验 |
| System/Runtime 重复元策略 | C14 与 C26 都解释 Runtime 拥有权；C17/C18 重复未来阶段边界；C19 与 Runtime marginalBenefitDecision 重复 | 留一份稳定语义规则，动态区只给当前事实和具体缺口 | 未来工作授权边界与真实未满足标准 |

这些是整段的观测尺寸，不是可直接相加的节省预算；候选目录、容量说明和呈现协议各有必要边界，必须先明确替代消费路径。

## 标准化优化的归属与验证

| 层次 | 本轮识别的内容 | 内核优化边界 |
| --- | --- | --- |
| 通用内核 | system.contract、阶段视图、正式结果/权限/交付规则、工作切换候选、工具参数容量指导 | 规则在拥有者维护一次，按正式阶段/当前工作/能力需求投影；不识别指标、表名、SQL 或问数流程来决定删减 |
| 应用扩展 | 本样本 system.base 与 system.semanticRetrievalMcp | 应用负责业务与接口选择；通用内核保留扩展点和来源，不解析正文猜测哪些应用规则可删除 |
| Skill | 当前精确正文、绑定方法与工作流要求 | 按正式选择和生命周期提供，更新/撤权立即生效；不把必要正文换成短目录 |
| 宿主呈现 | 图表语法、可显示格式、会话和工作区入口 | 从宿主声明能力派生；最终会话显示与工作区产物支持可以并存，内核不能统一假定所有宿主支持同一图表渲染器 |
| 模型适配器 | system/developer 角色、布局、JSON 包裹与转义 | 按传输协议核对；不判断业务相关性或权限，不静默切换布局 |

回归必须覆盖：纯会话回答、会话回答同时创建/复用工作区文件、必需文件交付、普通检索和工具调用、Skill 加载/切换/撤权、失败修正和未知效果、跨 Step/Run 结果承接，以及 Local/Desktop/Multi 与多个下游消费者。问数失败是跨消费方验收中的反例，不成为新增问数专用提示、工具映射或通用内核业务分支的依据。

## system.contract：逐条判断

“合并/条件提供”均为后续目标，尚未实施。编号对应上面的完整原文。

| 项目 | 字符 | 内容 | 判断 |
| --- | ---: | --- | --- |
| C01 | 44 | 当前已准入工作 | 保留，当前边界必须直接可见 |
| C02 | 303 | 原文、纠正与 HIL 权威 | 保留唯一规则；避免其他层重新解释 |
| C03 | 558 | 精确选择、后续更正与范围 | 保留，与 C15 合并时不能丢掉新决策要求 |
| C04 | 355 | 问题前提不是外部事实或新授权 | 保留，不与业务证据混淆 |
| C05 | 320 | Resolver/Plan 不能覆盖用户原文 | 保留原则；与 C09/C13 减少重复案例 |
| C06 | 297 | 不扩展用户交付范围 | 与 C10/C12/C22 统一为一份答复范围规则 |
| C07 | 348 | 能力目录不等于用户需求 | 保留一次；目录消费者按阶段收敛 |
| C08 | 643 | complete/all 不表示全部相邻场景 | 收敛为目标范围原则；保留用户明确要求全目录的情况 |
| C09 | 478 | 不把推断当要求，并提示 Assessment 字段 | 用户要求原则合并；Assessment 字段指导移到 Assessment |
| C10 | 413 | 内部取证与用户交付区分 | 与 C06/C11/C12 合并，保留重要限制 |
| C11 | 407 | 技术追踪留在正式记录，审计请求例外 | 与应用 B18 及 C22 合并，必须保留用户请求审计时的例外 |
| C12 | 436 | 不输出无关候选/附加背景 | 与 C06/C10 合并 |
| C13 | 368 | 已准入工作不扩大用户要求 | 与 C01/C05/C06 合并，不新增义务 |
| C14 | 99 | Runtime 拥有权限、持久化、验收和完成 | 与 C26 保留一处 |
| C15 | 282 | HIL 精确选择不可改写，变化须新决策 | 合入 C02/C03；不可只删掉独有的新决策约束 |
| C16 | 209 | 默认中文，代码/API 保持原样 | 应用语言约束，保留单一拥有者 |
| C17 | 221 | 模型步/计划步连续性与未来阶段 | 保留 Frame 的用途，合并 C18 的边界 |
| C18 | 156 | 不越界执行未来工作 | 与 C17 合并 |
| C19 | 327 | 下一动作必须推进未满足标准 | 留一处；Runtime 动态区给实际缺口，不重复该段教程 |
| C20 | 403 | 来源支持范围、推断与额外核验 | 与来源使用契约合并；相关工作才给具体获取指导 |
| C21 | 105 | 无工具回复只是候选 | 保留候选/正式提交区别；可与 C25/完成契约统一 |
| C22 | 1,066 | 最终答复内容、风格、来源与限制 | 约束重复较多，集中到最终呈现职责；不删真实交付标准 |
| C23 | 1,064 | 图表语法、示例、限制 | 按实际图表/呈现需要提供 |
| C24 | 321 | 直接满足每个交付目标，而非贴来源材料 | 保留目标义务，与 C22 减少重复解释 |
| C25 | 89 | 只用暴露工具，工具成功不等于完成 | 与当前工具面/候选契约统一；权限仍由 Runtime 检查 |
| C26 | 130 | Profile 不授予权限，Runtime 拥有完成等 | 与 C14 合并，保留 profile 非权威含义 |

## system.base：逐条判断

| 项目 | 字符 | 内容 | 判断 |
| --- | ---: | --- | --- |
| B01 | 195 | Data Agent 身份、必需 Skill、场景绑定 | 保留应用身份与场景边界；确定的 scenario_id 由 Runtime 绑定 |
| B02 | 154 | 先检查当前 Skill，有缺口才 load_skill | 与 B03/B05 及生命周期规则集中维护 |
| B03 | 108 | 已加载才可应用，不重复加载 | 同上，精确当前正文和撤权效果保留 |
| B04 | 108 | 普通校验可修正，安全/授权缺口停止 | 应由真实失败分类及诊断提供，保留总边界 |
| B05 | 102 | MCP 不替代 Skill | 与 B02/B03、B13 和宿主 MCP 追加项合并 |
| B06 | 111 | 先核对 domain context 的 basis | 保留版本/作用域核对；不重复领域契约全文 |
| B07 | 180 | nextDecision 优先级及可偏离条件 | 与 Runtime 当前决定唯一表达；不能把建议当授权 |
| B08 | 114 | 已选定义、分支结果、开放问题 | 类型化字段承担事实；说明保留一次 |
| B09 | 132 | 精确内容复用、缺口读回、不重放 | 与 C20、B12/B17 和 Result 契约合并 |
| B10 | 113 | 工具轮次不写分析，必要进度简短 | 保留应用表达约定；不影响必要业务参数 |
| B11 | 79 | 简短表达不允许截断 SQL/证据 | 与 B10 相邻保留，一份足够 |
| B12 | 183 | 成功结果对照用户事实、何时继续查 | 与 B09/B17 和单一结果使用规则合并 |
| B13 | 515 | MCP 操作流程、实体、结果、SQL、禁止自建连接 | 与 system.semanticRetrievalMcp 重叠；用途/参数规则归 schema，绑定归 Runtime，来源边界保留 |
| B14 | 62 | 复用上下文，只有业务歧义才确认 | 与 B12/B16 合并 |
| B15 | 398 | 旧 refs 不可当当前 refs，失败按诊断恢复 | 来源/版本/范围规则保留；失败修复细节由对应诊断给出 |
| B16 | 110 | 诊断优先，不盲目刷新，不把技术问题交给用户 | 与 B04/B14 统一，依据真实错误分类而非常驻教程 |
| B17 | 265 | 绑定结果优先，范围不符再补，文件多维验收 | 应用可与通用 Result 契约减少重复；按实际文件创建/复用/交付需要提供规则，不以最终展示面关闭工作区能力 |
| B18 | 43 | 用户看答案，SQL/回执留 Run | 与 C11 合并，保留用户明确审计请求例外 |
| B19 | 129 | 普通指标回答最新可比一期、不擅增分析 | 这是业务期间/回答默认，不作为普通文字冗余直接删除；应核对正式应用语义来源 |
| B20 | 40 | 已知编码与唯一匹配继续，不支持则报告 | 避免重复决策；确定性匹配与可用性归 Runtime/服务 |

## 与 Pi/Hermes 对照后采用的方向

Pi 的固定版本 [buildRules](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/system-prompt.ts#L101) 按所选工具加入规则并用 Set 去重；[Skill 目录](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/skills.ts#L364) 不预先塞全部正文。Hermes 的 [_tool_guidance_block](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/agent/system_prompt.py#L289) 根据实际工具给指导，[_guidance_parts](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/agent/system_prompt.py#L585) 按工具、配置与模型条件装配。三份源码 Git blob 重新核验通过，未执行上游代码；最新 GitHub HEAD 读取失败。

应借鉴的是**职责唯一、条件装配、短目录**。不采用按年龄释放正文、不把引用当精确证据、不移除当前用户要求和未知效果，也不因 Pi 工具少就合并或放开我们的受控能力。

后续实施针对通用内核：先确认指导画像、当前能力与交付义务的独立职责，并同步模型字段路径；再按阶段与声明能力收敛全局 Skill 目录、写作容量和宿主呈现指导，最后合并公共重复规则。每次只变一项拥有者与其消费者，比较实际高优先级字数、首次动作、修正、调用数和同一业务交付；先用当前完整源码作为新基线，覆盖会话回答同时使用工作区、文件交付、检索/工具执行、Skill 切换、恢复及不同应用。不得增加问数专用内核分支，也不能把冻结旧内核或 Data Agent 应用缺口混作通用优化效果。
