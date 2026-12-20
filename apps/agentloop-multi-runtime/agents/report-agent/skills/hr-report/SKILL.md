---
name: hr-report
description: 读取并分析人力资源法人汇总报表，默认将员工人数、人员结构、员工画像、占比、组织比较和月度变化分析生成自包含 HTML 人力资源报告；可把用户明确提供的业务背景转成带事实依据、明确标注为推断的解读章节。仅原始数据、目录或组织匹配请求不生成 HTML。数据只来自受控 Eplat 查询，只有回执明确 dataMode=mock 时才标记模拟数据。
---
## Runtime MCP 取数与结果承接

本 Skill 复用管理端注册、Agent 绑定和 Runtime 原生 MCP 工具链路；脚本不连接 MCP，不接收 MCP URL 或令牌。

1. 先调用 `prepare-latest-period`、`prepare-resolve-organizations` 或 `prepare-query-report`；query-report 的 `request-json` 继续传领域对象。参数必须来自本次已确认请求；prepare 只声明领域参数，不证明已经取数。
2. 按 prepare 回执的 `calls` 调用当前 Runtime 目录中同一已绑定 Report Data MCP 的对应工具（按来源和原始 `report_data_call` / `report_data_read` 能力匹配，不能硬编码管理端注册 key）。原样传入 `calls[].arguments`，不要自行改写底层参数。
3. 用 `materialize_result_json` 将本批正式 Result（含明确失败）保存到新的 `sources/*.json`。再次取数后，将上一轮完整输入的物化回执 Result 和本批物化回执 Result 一起物化成新索引。每次最多 32 项，可分层。不得只传最后一批、从预览重建数据或读取 Runtime 私有文件。
4. 将累计输入文件或索引的 `@workspace/...json` 路径作为 `input-file` 交回 prepare。按 `calls_required` 只补缺项，分块用 `report_data_read` 读齐并核对 SHA-256。不得重取已提交的调用。
5. 调用对应的 `latest-period`、`resolve-organizations` 或 `query-report` 动作，并显式传入 `input-file`，输入保持同一组正式 Results。仅在 `ready` 时正常生成。若为 `ready_with_source_failures`，只按原工作流允许的部分失败规则处理，保留失败范围和 requestId，不把失败视为零行。

未授权、来源冲突或失败回执无法核对原请求时，报告具体缺口并停止。不得自动重试失败调用、绕过平台直连或使用模拟数据。



# 人力资源报告

<!-- report-agent:planning-contract:start -->
本 Skill 同时拥有 HR 汇总报表的取数、分析和 HTML 渲染职责。HR 工作流只能选择并加载一个 Skill：`hr-report`；`hr-report-data`、`hr-report-analysis`、`hr-report-html` 只是本包 `agentloop.executors.json` 中的执行器 ID，不是可选择、可加载或可委派的 Skill。凡用户请求员工人数、人员结构、员工画像、占比、排名、跨月变化或其他 HR 分析，默认终端产物都是自包含 HTML 报告：在同一交付叶中先取数，再原样承接 query-report 的正式 Result，随后对 materialized bundle 运行 `analyze-report`，用户要求业务背景时由模型撰写绑定分析事实的解读 JSON，经机器解析成功后运行 `render-report-with-interpretation`；无业务背景时运行 `render-report`。两种动作生成后都必须选择新的 `.html` 当前版本并绑定终端目标；即使用户没有重复写“HTML”“文件”或“报告”，对话文字也不能替代这个 HTML 产物。只有用户明确只要原始记录、组织匹配、可用月份或指标目录时，才不渲染 HTML。禁止通用 SQL、猜测组织代码、手工或用临时脚本重建中间回执、从 stdout 预览拼接分析输入，或把取数概况当作分析结论。
<!-- report-agent:planning-contract:end -->

本 Skill 面向人力资源月度汇总报告。Runtime 通过平台选择的 `report-data` MCP 只读取数，`hr_report_data.py` 消费其正式 Result 并保留来源回执，`analyze_hr_report.py` 负责人数、占比、排名与变化的确定性计算，模型负责结合用户业务背景形成有依据的解释和建议，`render_hr_report.py` 负责合并展示。上游 API 和凭据只保存在 MCP 服务部署侧；没有平台绑定时取数明确失败。数据只服从 MCP 源回执的 `dataMode`：只有 `mock` 才写“模拟数据，仅供演示”；`live` 不添加模拟标记；模式缺失时保留实际来源说明，不擅自归类。

## 适用范围

- 员工人数、性别、学历、技能等级、职称、岗位类型、青年员工和党员指标。
- 单月员工画像、完整维度分布、同组织跨月变化，以及保持全公司和总部口径分开的组织比较。
- 用户明确要求原始行、可用月份、组织匹配或指标目录时，只交付数据 action 的结果，不主动扩展成分析。
- 所有分析请求默认使用 `analyze-report` 的结构化 JSON 作为 `render-report` 输入并生成 HTML；用户已经提供 Markdown 时，可以用 `render-report` 做安全的展示转换，但 Markdown 不得成为新的数值事实来源。

源表是组织级月度汇总，不含员工明细。因此不支持个人级画像、部门明细、民族、群众/团员、细分年龄段、工龄、绩效、离职、薪资或入转调离原因。

## 执行流程

1. 未指定月份时运行 `latest-period`，使用数据源实际返回的最新月份，不按系统日期猜测。
2. 用户点名公司时运行 `resolve-organizations --query`，把用户原始表述和范围限定原样传入。只接受组织映射文件中的完整名称或别名；返回 `ambiguous` 或 `no_match` 时停止查询并请求明确范围。
3. 运行 `query-report --request-json`。请求只能包含月份范围、指标目录中的精确名称，以及组织选择回执或 `full_company`/`headquarters`/`both` 范围。点名组织时将 resolver 返回的完整 `selection` 对象原样作为 `organizationSelection` 传递，保留 `schema`、`codes` 和 `selectionToken`，此时不能再传 `companyScope`。

   业务取数动作以本包执行清单为准，领域参数 `request-json` 直接接收对象，例如 `{"request-json":{"months":{"start":"202509","end":"202509"},"metrics":["在岗员工人数"],"companyScope":"full_company"}}`。Runtime 按声明序列化一次；不要把对象再次编码为字符串或传工作区文件路径。实际月份、指标与组织选择以用户及 resolver 回执为准。
4. 需要分析时，将当前 `query-report` 的正式 Result 无损承接为新的工作区 JSON 证据文件，保留来源身份与完整 Runtime 包装；随后把这个文件直接作为 `analyze-report --input-file @workspace/...json` 的输入。若用户要求结合明确业务背景解读，必须把用户原话（例如“主营财务共享服务、数据资产服务、人事管理服务”）完整作为 `--business-context` 传给同一个分析入口；脚本只保留背景原文并生成 `factCatalog`，不根据固定业务词或占比阈值生成套话。随后按 [业务解读契约](references/business-interpretation.md) 撰写解释，每个用户指定的业务方向都必须有统计依据、业务含义、建议和判断边界。解读 JSON 必须先成功保存，再通过结构化解析确认合法并取得完整文件 SHA-256；只有后置校验成功才进入 `validated` 状态。普通文本预览不能代替 JSON 解析。文件每次重写都会使旧校验失效，必须重新校验。禁止手工或用临时脚本从预览重建取数回执，也不剥离 Runtime 包装。
5. 每次完成 HR 分析后都必须运行 HTML 渲染动作，输出路径必须是当前 workspace 内不存在的新 `.html` 文件，并按下述 Runtime 成果用途契约绑定该路径的当前版本。无业务背景时运行 CLI action `render-report`；用户要求业务解读时，只有解读文件处于上述 `validated` 状态，才可调用同名 CLI action `render-report-with-interpretation`，并同时传入 `--interpretation-file` 与 `--validated-interpretation-sha256 <结构化校验回执的完整文件 sha256>`。渲染器会把该 SHA-256 与当前文件内容再次核对；不一致时拒绝渲染。禁止在写入或结构化校验之前先试跑渲染，也禁止把随后成功的写入/校验倒推为先前渲染调用当时已经满足前置条件。若渲染报告文件不存在或不可读，先按持久化事件序号核对渲染调用、写入与校验的先后关系；如果文件是在失败调用之后才生成，正确修复是用当前有效 SHA 重新渲染，不得臆测为路径别名故障。若 JSON 解析失败，按错误行列修正解读文件并重新执行结构化校验；不要把文本回读当作成功，不要改用相对路径、包装脚本、源码探查或 patch 绕过正式入口。回执不符、businessContext 改写或 factIds 不存在时也只修正解读文件。只有明确的目录、组织匹配、可用月份或原始行请求可以跳过渲染。渲染器生成自包含 HTML，不引用外部 CSS、脚本或网络资源。
6. 交付时说明实际月份、组织口径、指标覆盖、原始人数、确定性计算和限制。HTML 只展示分析结果，不新增、改写或补齐业务事实。

7. 最终回答服从本次渲染回执的 `dataMode` 和 `interpretationTopics`。只有 `mock` 才标记模拟数据；只有实际渲染的主题覆盖用户要求且包含实质解释时，才能声称已结合业务背景解读。章节存在、文件存在和静态 HTML 验收均不能单独证明分析质量。

分析结束后，同样将分析动作的正式 Result 无损承接为新的 JSON 证据文件，把整个 bundle 直接交给 `render-report --input-file`。渲染器支持 `agentloop.commandComputation/v1` 以及其 Runtime bundle，无需提取 `facts.analysis`、读取 `.agentloop/tool-results` 或编写中间 Python。

分析数值只在 `facts.analysis` 保留一份；回执的 `deliveryFacts` 是来源、数量与 `analysisPath` 索引，不是另一份分析。不要因为回执中没有重复的数值而重新取数、重算、复制 JSON 或创建旁路脚本。仅业务解读需要 `factCatalog`；引用其中已有事实，组合占比只能使用脚本已计算的目录项，不能口算。

需要补读事实时，先看 [结果定位](references/result-navigation.md)，使用当前回执已给出的指针。业务解读优先读取正式分析 Result 的 `/computationReceipt/facts/analysis/interpretationIndex`：先取得列定义与组织字典，再按返回的窗口和续读位置取得所需行；紧凑索引不保证一次返回全部事实。已读同版本事实直接复用，不为定位字段反复读取完整目录或编写探查脚本。`stdout` 是字符串，不能把 `/stdout/facts/...` 当作对象路径。渲染仍传整个 bundle。

跨月和组织比较先把每条论述对应到实际事实的组织、月份、指标和分母，再选择 `factIds`；不能凭编号相邻或先前记忆补引用。比例变化同时核对分子与分母，“始终”“逐月”“持续”等描述需要覆盖相应全期间。具体解释方法见 [分析方法](references/analysis-methodology.md)。最终回复从同一组事实提炼，保持与 HTML 的月份、范围和数值一致。

最终回复给出报告路径、实际期间与组织口径、必要核心结论及限制。HTML 已展示的结构表和图不在回复中重复整段输出。

撰写业务解读前必须读取 `references/business-interpretation.md`。只从用户背景可知主营方向，不能自行断定具体流程或组织形态。`技术岗位`、学历、职称和性别比例都不能证明人员实际在做什么、能力是否充足或哪种业务作业模式“相匹配”；技能等级维度合计较小也不能证明其覆盖哪些业务岗位。先描述引用事实，再把业务要求写成待业务方确认的假设，并提出核验方法。青年与党员是独立边际比例，没有交叉数据时不能声称同一批人、骨干交集或下属单位分布均衡。每节不超过必要篇幅，事实表自动提供数值，不在解释中复述整表。

分析业务动作及输入以本包执行清单为准。参数示例：

```json
{"input-file":"@workspace/hr-requests/hr-data-202509.json","business-context":"主营财务共享服务、数据资产服务、人事管理服务"}
```

上例调用 `hr-report-analysis/analyze-report-with-context`；无业务背景时调用 `analyze-report`，只提交 `input-file`。Runtime 自动捕获声明为 evidenceInput 的源文件，无需模型填写 computationInputs。

HTML 渲染调用 `hr-report-html/render-report`，参数为 `{"input-file":"@workspace/hr-requests/hr-analysis.json","output":"@workspace/hr-report.html"}`。带解读时调用 `render-report-with-interpretation`，额外提交 `interpretation-file` 和 `validated-interpretation-sha256`；先成功完成结构化解析，SHA-256 必须来自该次完整文件校验。文件每次重写都会使旧校验失效，禁止在写入或结构化校验之前先试跑渲染。

## 成果与证据要求

业务动作及参数以本包执行清单为准；具体执行能力与调用协议由当前 Runtime 提供。结构化业务请求保持原对象，不重复编码，不重建命令。正式文件须与本次交付目标关联，保留完整文件集及实际版本身份；已经生成的文件不因缺少关联而重复生成。复用当前版本已有的有效核验，内容变化后重新核验。只有来源证据、文件核验和最终语义评估均满足要求，才能声明完成；最终回复只包含用户可见结果和必要限制。

## 业务口径

- 四位组织代码是含下属单位的全公司口径；对应的六位 `XXXX00` 是仅总部口径，二者有包含关系，不能相加。
- 没有互斥组织范围证据时，不计算跨组织总人数，也不把全公司和总部合并成集团总人数。
- 性别、学历、技能等级、职称和岗位类型只有在同一组织、同一月份取得该维度全部子项时，才计算维度内分布占比；维度合计不自动等于在岗员工人数。
- 青年率和党员率分别为 `35岁以下职工人数 / 在岗员工人数`、`中共党员人数 / 在岗员工人数`，必须同组织、同月份且分母大于零。
- 月度变化只表示汇总人数的首末差异，不能解释入职、离职、调动或原因。
- 重复粒度、无效行、结果截断和空结果必须保留为限制；不为缺失指标补零或补造画像。

## 配置与安全

Runtime 原生 MCP 工具调用平台绑定的 `report-data` 服务，数据脚本只消费物化后的正式 Result。HR Eplat 地址、凭据、固定 SQL 和分页均由 MCP 服务处理。Skill 不携带 API 连接配置，也不发送 SQL。

指标、字段粒度和组织口径见 [数据语义](references/data-semantics.md)；需要选择分析方式时读取 [分析方法](references/analysis-methodology.md)；组织名称与代码以 MCP 的组织匹配回执为准。

合并前两个外部 Skill 的原始说明保存在 [合并来源说明](references/upstream-skill.md)，仅用于追溯，不是当前宿主的执行入口。HTML 版式参考企业信息查询 Skill 的自包含报告模式，但不复制其企业字段或业务口径。
