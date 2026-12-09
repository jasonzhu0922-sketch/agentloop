---
name: banned-supplier-report
description: 生成禁入供应商结算管理提示报告或统计洞察；公司代码必须由用户明确提供或经指定期间的 Runtime MCP 公司/账套目录 Result 确认，禁止按名称猜测；业务明细由本 Skill 声明的固定 Connector 接口获取。
---

本 Skill 由 report-agent 宿主运行。原始业务文档保存在 references/upstream-skill.md，原始计算脚本保留。

<!-- report-agent:planning-contract:start -->
规划契约：本 Skill 处理禁入供应商结算管理，可生成正式 DOCX 交付包或统计洞察 JSON。请求需要起止 YYYYMM 期间，可指定一个已确认的报支公司代码，也可按期间通过 Runtime MCP 公司/账套目录服务发现范围；必须保留用户期间以及 MCP Result 中匹配的 `COMPANY_CODE`。只给公司名称、简称或地区时，先调用当前已配置且能力说明明确支持公司/账套目录查询的 MCP 服务，并把完整来源 Result 传给报告步骤。MCP 未配置、未授权、调用失败或不能唯一匹配 `COMPANY_CODE` 时停止生成，不得退回旧目录 Skill、固定 Connector、示例值或模型猜测。结算取数、汇总、完整性核对、排名和附件打包由本 Skill 的确定性入口完成，模型不得自行计算、改写数值或把统计 JSON 说成正式报告。目录是前置事实，不是正式交付物。`SECOND_INNER_CODE_GL`/`companyInnerCode` 等管理合并编码不得覆盖报告接口要求的 `COMPANY_CODE`。已给出明确公司代码和期间时，取数与报告生成属于同一个交付叶；不要先生成候选文件再在另一个叶重复核验。

本 Skill 的单公司 `kind=report` 默认交付三个彼此独立的最终 DOCX：主报告、附件 1“相关规定”和附件 2“禁入供应商报支拦截情况”。主报告内嵌附件只证明内容关系，不能替代附件文件的独立交付目标；除非用户明确要求“只要主报告”，规划必须为三个文件分别建立稳定的 `targetId`/`artifactTarget`。`kind=insights` 只交付统计 JSON，不生成或声明这三个 DOCX 为最终产物。批量请求沿用批量交付契约，不能把批量中间文件、状态汇总或临时 ZIP 自动提升为单公司最终目标。
<!-- report-agent:planning-contract:end -->

1. 已给出明确报支账套代码和期间时可直接生成；只给名称或地区时先调用 Runtime MCP 公司/账套目录服务获取期间目录，并使用其唯一匹配的 `COMPANY_CODE`，不得按名称相似性猜测编码。`SECOND_INNER_CODE_GL`/`companyInnerCode` 是管理合并维度时，不得替换报告接口要求的 `COMPANY_CODE`/`companyCode`。MCP 服务不可用或结果不能唯一匹配时停止生成并澄清。
2. 使用本 Skill 声明的报告生成动作，提交业务请求对象与新的报告输出路径，关联本次报告目标。
3. `generate` 参数为 `{"request":{"companies":["DEMO001"],"periodStart":"202610","periodEnd":"202610","kind":"report"},"output":"@workspace/reports/唯一文件名.docx"}`。
   请求结构 {"companies":["DEMO001"],"periodStart":"202610","periodEnd":"202610","kind":"report"}。DOCX 每次一个账套；多个账套分别执行并绑定各自目标，当前内核单次最多交付8个正式文件。统计 JSON 可包含最多20个账套。kind=insights 输出使用 .json，kind=code format=json，只交付统计 JSON 文件，不可声称已生成正式报告。预付报告每次限一个月份。
4. 报告目标 kind=document format=docx；统计目标 kind=code format=json。生成后按下述 Runtime 成果用途契约绑定当前版本。单公司三个独立目标分别绑定 `reports/<base>.docx`、`reports/<base>-attachment1.docx`、`reports/<base>-attachment2.docx`，目标如 `banned_supplier_report_docx`、`banned_supplier_attachment1_docx`、`banned_supplier_attachment2_docx`，实际 ID 以当前计划为准。主报告内嵌附件、回执 artifacts 和网页 ZIP 不代替独立目标。 ZIP 是网页对已核验文件的下载打包，不是内核目标。
5. 有业务记录时，三个报告文件必须分别取得实际文件当前版本的有效核验回执；三个验收回执都满足后才能声称正式报告交付完成。status=empty 表示接口已成功核对但业务记录为 0，不是执行失败；此时宿主会生成明确标注“本期无业务记录、不是正式业务报告”的说明 DOCX 以完成文件目标，回答必须仍说明没有正式报告。partial/failed 如实报告，不宣称完成。dataMode=mock 时回答必须写“模拟数据，仅供演示”。保留 warnings（尤其 OLE 附件降级）。只能引用本次回执，禁止按 mtime 猜测历史输出。连接器失败时优先读取回执中的 `error_detail` 与 `connectorCalls[].error`：区分参数/契约错误、HTTP/网络错误和上游 SQL/业务错误，保留 operation、脱敏参数、requestId/traceId、上游原文及 correctionHint；不得把失败伪装为空结果，也不要盲目重复相同参数。
6. 禁止执行原始 next_command 字符串、修改脚本/输入证据或自行创建业务数据。HTTP URL、鉴权和输出根由宿主配置。报告正文使用确定性业务函数；不得自行修改数值、阈值或模板规则。
7. 无网络接口时不会自动改用模拟数据；模式由宿主显式配置。

## 成果与证据要求

业务动作及参数以本包执行清单为准；具体执行能力与调用协议由当前 Runtime 提供。结构化业务请求保持原对象，不重复编码，不重建命令。正式文件须与本次交付目标关联，保留完整文件集及实际版本身份；已经生成的文件不因缺少关联而重复生成。复用当前版本已有的有效核验，内容变化后重新核验。只有来源证据、文件核验和最终语义评估均满足要求，才能声明完成；最终回复只包含用户可见结果和必要限制。

主报告和两个附件须分别关联本次目标并核验，不得用主报告内嵌附件或下载 ZIP 代替三个文件的独立交付。
