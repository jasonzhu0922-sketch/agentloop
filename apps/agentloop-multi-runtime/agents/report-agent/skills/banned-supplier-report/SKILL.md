---
name: banned-supplier-report
description: 生成供应商结算管理报告（禁入供应商），单公司默认三个 DOCX（主报告及两个独立附件），完整核对为零行时只用文字说明，不生成报告。统计洞察为 JSON。
---
## Runtime MCP 取数与结果承接

本 Skill 复用管理端注册、Agent 绑定和 Runtime 原生 MCP 工具链路；脚本不连接 MCP，不接收 MCP URL 或令牌。

1. 先调用 `prepare-inputs`，传入 `request` 对象。参数必须来自本次已确认请求；无输入的首次 prepare 只声明参数。
2. 按 prepare 回执的 `calls` 调用当前 Runtime 目录中同一已绑定 Report Data MCP 的对应工具（按来源和原始 `report_data_call` / `report_data_read` 能力匹配，不能硬编码管理端注册 key）。原样传入 `calls[].arguments`，不要自行改写底层参数。
3. 用 `materialize_result_json` 将本批正式 Result（含明确失败）保存到新的 `sources/*.json`。再次取数后，将上一轮完整输入的物化回执 Result 和本批物化回执 Result 一起物化成新索引。每次最多 32 项，可分层。不得只传最后一批、从预览重建数据或读取 Runtime 私有文件。
4. 将累计输入文件或索引的 `@workspace/...json` 路径作为 `input-file` 交回 prepare。按 `calls_required` 只补缺项，分块用 `report_data_read` 读齐并核对 SHA-256。不得重取已提交的调用。
5. 以最后一次 prepare 的正式回执决定下一步。`empty` 直接提交本次文字结论，停止生成。`ready` 才调用 `generate`，传入同一组完整 Results 的 `input-file`。若为 `ready_with_source_failures`，只按原工作流允许的部分失败规则处理，保留失败范围和 requestId，不把失败视为零行。

未授权、来源冲突或失败回执无法核对原请求时，报告具体缺口并停止。不得自动重试失败调用、绕过平台直连或使用模拟数据。



本 Skill 由 report-agent 宿主运行。原始业务文档保存在 references/upstream-skill.md，原始计算脚本保留。

<!-- report-agent:planning-contract:start -->
规划契约：本 Skill 处理禁入供应商结算管理，可生成正式 DOCX 交付包或统计洞察 JSON。请求需要起止 YYYYMM 期间，可指定一个已确认的报支公司代码，也可按期间通过 Runtime MCP 公司/账套目录服务发现范围；必须保留用户期间以及 MCP Result 中匹配的 `COMPANY_CODE`。只给公司名称、简称或地区时，先调用当前已配置且能力说明明确支持公司/账套目录查询的 MCP 服务，并把完整来源 Result 传给报告步骤。MCP 未配置、未授权、调用失败或不能唯一匹配 `COMPANY_CODE` 时停止生成，不得退回旧目录 Skill、report-data MCP、示例值或模型猜测。结算取数、汇总、完整性核对、排名和附件打包由本 Skill 的确定性入口完成，模型不得自行计算、改写数值或把统计 JSON 说成正式报告。目录是前置事实，不是正式交付物。`SECOND_INNER_CODE_GL`/`companyInnerCode` 等管理合并编码不得覆盖报告接口要求的 `COMPANY_CODE`。已给出明确公司代码和期间时，取数与报告生成属于同一个交付叶；不要先生成候选文件再在另一个叶重复核验。

本 Skill 的单公司 `kind=report` 默认交付三个彼此独立的最终 DOCX：主报告、附件 1“相关规定”和附件 2“禁入供应商报支拦截情况”。主报告内嵌附件只证明内容关系，不能替代附件文件的独立交付目标；除非用户明确要求“只要主报告”，同一报告交付族包含三个独立文件目标。`kind=insights` 只交付统计 JSON，不生成或声明这三个 DOCX 为最终产物。批量请求沿用批量交付契约，不能把批量中间文件、状态汇总或临时 ZIP 自动提升为单公司最终目标。
<!-- report-agent:planning-contract:end -->

主数据结果的 `matches[].accountCode` 对应报支账套代码 COMPANY_CODE。按地区或完整范围查询时使用清单，按同一版本取齐所有分页。

1. 已给出明确报支账套代码和期间时可直接生成；只给名称或地区时先调用 Runtime MCP 公司/账套目录服务获取期间目录，并使用其唯一匹配的 `COMPANY_CODE`，不得按名称相似性猜测编码。`SECOND_INNER_CODE_GL`/`companyInnerCode` 是管理合并维度时，不得替换报告接口要求的 `COMPANY_CODE`/`companyCode`。MCP 服务不可用或结果不能唯一匹配时停止生成并澄清。
2. 使用本 Skill 声明的报告生成动作，提交业务请求对象与新的报告输出路径，关联本次报告目标。
3. `generate` 参数为 `{"request":{"companies":["DEMO001"],"periodStart":"202610","periodEnd":"202610","kind":"report"},"input-file":"@workspace/sources/已核对的输入.json","output":"@workspace/reports/唯一文件名.docx"}`。
   请求结构 {"companies":["DEMO001"],"periodStart":"202610","periodEnd":"202610","kind":"report"}。DOCX 每次一个账套；多个账套分别执行并绑定各自目标，当前内核单次最多交付8个正式文件。统计 JSON 可包含最多20个账套。kind=insights 输出使用 .json，kind=code format=json，只交付统计 JSON 文件，不可声称已生成正式报告。预付报告每次限一个月份。
4. 报告脚本默认输出 DOCX，统计洞察输出 JSON。只有用户明确指定的格式才作为验收条件。生成后按下述 Runtime 成果用途契约绑定当前版本。单公司三个独立目标分别绑定 `reports/<base>.docx`、`reports/<base>-attachment1.docx`、`reports/<base>-attachment2.docx`，目标如 `banned_supplier_report_docx`、`banned_supplier_attachment1_docx`、`banned_supplier_attachment2_docx`，实际 ID 以当前计划为准。主报告内嵌附件、回执 artifacts 和网页 ZIP 不代替独立目标。 ZIP 是网页对已核验文件的下载打包，不是内核目标。
5. 有业务记录时，三个报告文件必须分别取得实际文件当前版本的有效核验回执；三个验收回执都满足后才能声称正式报告交付完成。status=empty 表示已完整核对且本次范围内为 0 条。以本次回执提交文字结论，列出主体、账套、期间、核对范围和零行事实，说明未生成正式报告。没有文件时不登记、不验收文件、不补造附件、不重复取数。空报告不生成 DOCX 或说明附件。统计洞察 JSON 仍按实际回执交付。partial/failed 如实报告，不宣称完成。dataMode=mock 时回答必须写“模拟数据，仅供演示”。保留 warnings（尤其 OLE 附件降级）。只能引用本次回执，禁止按 mtime 猜测历史输出。MCP 取数失败时优先读取回执中的 `error_detail` 与 `mcpCalls[].error`：区分参数/契约错误、HTTP/网络错误和上游 SQL/业务错误，保留 operation、脱敏参数、requestId/traceId、上游原文及 correctionHint；不得把失败伪装为空结果，也不要盲目重复相同参数。
6. 禁止执行原始 next_command 字符串、修改脚本/输入证据或自行创建业务数据。HTTP URL、鉴权和输出根由宿主配置。报告正文使用确定性业务函数；不得自行修改数值、阈值或模板规则。
7. 无网络接口时不会自动改用模拟数据；模式由宿主显式配置。

## 成果与证据要求

业务动作及参数以本包执行清单为准；具体执行能力与调用协议由当前 Runtime 提供。结构化业务请求保持原对象，不重复编码，不重建命令。正式文件须与本次交付目标关联，保留完整文件集及实际版本身份；已经生成的文件不因缺少关联而重复生成。复用当前版本已有的有效核验，内容变化后重新核验。所有结论均须有来源证据并通过语义评估。有文件时还须核验实际文件。最终回复只包含用户可见结果和必要限制。

有记录并要求完整报告包时，主报告和两个附件须分别关联本次目标并核验，不得用主报告内嵌附件或下载 ZIP 代替三个文件的独立交付。
