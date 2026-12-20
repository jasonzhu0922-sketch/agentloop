---
name: enterprise-info-query
description: 查询企业统一服务平台的工商、信用、上游股东、对外投资及公开财务信息，默认交付自包含 HTML 报告，并生成结构化 JSON 作为报告处理与核验的辅助结果；信用来源无记录时仍生成带未披露说明的报告。除模糊搜索外必须使用完整企业名称；股权穿透只表示上游股东穿透。
---
## Runtime MCP 取数与结果承接

本 Skill 复用管理端注册、Agent 绑定和 Runtime 原生 MCP 工具链路；脚本不连接 MCP，不接收 MCP URL 或令牌。

1. 先调用 `prepare-inputs`，传入 `request` 对象。参数必须来自本次已确认请求；prepare 只声明领域参数，不证明已经取数。
2. 按 prepare 回执的 `calls` 调用当前 Runtime 目录中同一已绑定 Report Data MCP 的对应工具（按来源和原始 `report_data_call` / `report_data_read` 能力匹配，不能硬编码管理端注册 key）。原样传入 `calls[].arguments`，不要自行改写底层参数。
3. 用 `materialize_result_json` 将本批正式 Result（含明确失败）保存到新的 `sources/*.json`。再次取数后，将上一轮完整输入的物化回执 Result 和本批物化回执 Result 一起物化成新索引。每次最多 32 项，可分层。不得只传最后一批、从预览重建数据或读取 Runtime 私有文件。
4. 将累计输入文件或索引的 `@workspace/...json` 路径作为 `input-file` 交回 prepare。按 `calls_required` 只补缺项，分块用 `report_data_read` 读齐并核对 SHA-256。不得重取已提交的调用。
5. 调用原有 `search` / `query` 动作，并显式传入 `input-file`，输入保持同一组正式 Results。仅在 `ready` 时正常生成。若为 `ready_with_source_failures`，只按原工作流允许的部分失败规则处理，保留失败范围和 requestId，不把失败视为零行。

未授权、来源冲突或失败回执无法核对原请求时，报告具体缺口并停止。不得自动重试失败调用、绕过平台直连或使用模拟数据。



本 Skill 由 report-agent 宿主运行。压缩包中的原始说明保存在 `references/upstream-skill.md`，作为来源资料，不改变当前宿主的执行合同。

<!-- report-agent:planning-contract:start -->
规划契约：本 Skill 处理企业主数据查询，不修改企业记录，也不替代内部经营财务报表。`search` 只返回候选企业 JSON；报告请求只交付 HTML，JSON 为辅助结果；其余模式均要求用户提供完整企业名称，并在同一报告流程中通过平台选择的 `report-data` MCP 取数、确定性渲染 HTML 和写出 JSON。这个交付叶同时承担来源提供者和报告生成者职责；对于 `source_grounded` 任务，叶的 `requiredCapabilities` 必须包含运行时为本 Skill 生成的 `skill_source_provider.api.<selectedSkillId>`，其 `evidenceContract.requiredKinds` 必须保留 `source_summary`，并在存在空结果、部分失败或未披露字段时保留 `explicit_caveats`。即使 Recovery/repair 叶改为消费已提交 Result，也必须显式保留这些来源证据契约并通过 `inputResultRefs` 绑定 Result；不能用只写文件/验收的能力替代来源能力，也不能把“报告尚未完成”的文字当作交付物。`detail` 同时查询企业详情和两个信用来源；`credit` 同时查询信用评分和信用评级。信用来源返回“查无结果/无结果”属于可交付的未披露事实：继续生成 HTML/JSON，回执状态保持 success，报告中明确写出未获取原因，不得报错、重试或请求 HIL；网络、鉴权、协议和其他真实上游错误仍须如实失败。`equity-graph` 只使用 `stockReport.stock_holder_one..stock_holder_ten` 生成上游股东图；`investments` 只查询对外投资，最多保留100条；`financial` 查询资产负债表和主要财务指标；`balance-sheet` 只查询资产负债表；`annual-report` 只查询工商年报，不能把年报称作财务数据。字段缺失保持为空或未披露，不按零值推断，真实来源失败不能伪装为空结果。
<!-- report-agent:planning-contract:end -->

1. 通过本 Skill 声明的企业搜索或查询动作调用固定入口；不要重建命令、执行原始 `next_command` 或访问未声明地址。
2. 请求结构为 `{"enterpriseName":"完整企业名称或搜索词","mode":"search|detail|credit|equity-graph|investments|financial|annual-report|balance-sheet","matchType":"","region":"","offset":0}`。模糊或不完整名称先用 `search`，把候选和标识交给用户确认；不能按相似度猜测完整企业。
3. 先用 prepare-inputs 确定来源操作与精确参数，再由 Runtime 原生 MCP 工具取数并 materialize；脚本按 mode 消费完整正式 Result，不连接 MCP，模型不得改写底层参数或手工重建来源。
4. 用户请求报告时，正式交付物是自包含 HTML 报告。查询动作同时写出的同名 JSON 是供报告处理、核验和追溯使用的辅助结果。只有用户明确要求结构化 JSON 或候选列表作为交付物时，才把相应 JSON 作为正式交付物：

   `query` 参数示例：`{"request":{"enterpriseName":"完整企业名称","mode":"detail"},"output":"@workspace/reports/企业报告.html","result":"@workspace/reports/企业报告.json"}`。`search` 提交 `request` 和 JSON `output`，在报告流程中用于确认企业主体。

   HTML 由随 Skill 打包的模板、样式和字段映射确定性生成，不能由模型改写业务数值。报告请求以 HTML 作为最终交付；JSON 可用于核对来源回执和报告内容，不替代 HTML。
5. 需要完整企业名称的模式缺少名称或收到通配符时应先搜索；不要把信用、投资、年报、资产负债表或上游股东图合并成用户未请求的范围。
6. 生产数据由平台选择的 `report-data` MCP 提供。Skill 不接收 EUSC 地址或凭据；查询结果、来源操作、记录数、调用回执和限制说明以本次命令 JSON 为准，不得使用历史文件的修改时间推断结果。回执中的 `dataMode` 是数据真实性的唯一标记：只有 `mock` 才能称为“模拟数据，仅供演示”，`live` 不能写成模拟数据。测试 fixture 的 mock 模式不属于产品数据路径。
7. `creditScore`/`entCreditRating` 的“查无结果”会在报告和回执中保留未披露说明，但不阻断报告交付；`financial`/`annual-report` 的单个来源失败会在回执中保留 `source_errors`，此时状态为 partial，不能宣称完整报告已交付。MCP/网络/鉴权失败保留脱敏参数、requestId/traceId 和修正提示，不回退到模拟数据。
8. `equity-graph` 的图只表达上游股东穿透，不包含下游企业或对外投资；`investments` 是独立查询。缺失字段显示为未披露，不补造数据。
9. 输出路径必须是当前工作区内的新 `.html`/`.json` 文件。Skill 包只读；需要辅助处理时在当前 Run workspace 创建文件。


## 成果与证据要求

业务动作及参数以本包执行清单为准。结构化业务请求保持原对象，不重复编码，不重建命令。保留查询来源、原始回执和辅助 JSON 供报告核验与追溯；已生成的有效文件应复用，内容变化后重新核验。报告内容必须与本次查询结果一致，最终回复只包含用户可见结果和必要限制。

报告请求默认交付 HTML 报告。查询生成的 JSON 是辅助结果，不作为独立交付物；用户明确要求 JSON 时才单独交付。搜索候选 JSON 仅在用户要求候选列表或原始结构化结果时交付。
