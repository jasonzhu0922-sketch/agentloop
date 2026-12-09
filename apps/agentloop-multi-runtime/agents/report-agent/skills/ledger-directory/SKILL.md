---
name: ledger-directory
description: 查询当前指定期间可用账套和公司目录，必须读取固定接口，返回编码、名称、币种、共享中心及来源标记；不生成报告。目录中的 SECOND_INNER_CODE_GL/companyInnerCode 是管理合并维度，不能冒充报告接口的 COMPANY_CODE/companyCode；用户已有明确代码时不替换。
---

本 Skill 是报告应用共享的目录来源。它只负责通过固定 Connector 接口读取目录和保存中性来源证据，不负责报告业务计算、指标解释或文档生成。

<!-- report-agent:planning-contract:start -->
规划契约：本 Skill 是报告应用的共享 source provider，只查询按期间限定的账套或公司目录，不生成报告、不做指标计算。只有公司名称、地区或其他范围未解析时才把目录作为前置事实；已有明确代码时不重复查询。目录结果必须按原样绑定给后续报告 Skill，保留期间、source.ctool_id、记录数和 dataMode，不能按名称相似性猜代码。
<!-- report-agent:planning-contract:end -->

1. `directory/catalog` 动作使用账套目录接口，参数为 `{"period":"YYYYMM"}`；期间必须来自用户请求或已确认的报告期间，不能省略、猜测或使用固定默认月份。
2. `directory/company-catalog` 动作使用公司目录接口，参数为 `{"period":"YYYYMM"}`；不要把公司目录与账套目录混称，回执中的 `source.ctool_id` 是来源身份。
3. 两个 action 都通过本 Skill 声明的固定 Connector 执行。不要调用通用 SQL、通用分析工具、未声明的 HTTP 地址或其他报告 Skill 的脚本。
4. 目录返回的代码、名称和期间是来源事实。不能按名称相似性推断代码，不能把空目录改写成接口失败，也不能把模拟目录解释为真实企业目录。`SECOND_INNER_CODE_GL`/`companyInnerCode` 等管理合并维度字段不得冒充报告接口需要的 `COMPANY_CODE`/`companyCode`；用户已给出明确代码时不应用目录结果替换。
5. 将完整目录结果、`dataMode`、transport、Connector 调用回执、source/ctool 身份和记录数保留在当前 Run 的证据中。`dataMode=mock` 时，交付给用户的回答必须说明“模拟数据，仅供演示”。
6. 目录结果供后续报告 Skill 通过 Runtime Result 绑定使用。报告 Skill 已有账套编码时不重复调用本 Skill；只有名称、地区或未解析范围需要目录事实时才查询。Connector 失败时读取 `error_detail` 和 `connectorCalls[].error`，保留 operation、脱敏参数、requestId/traceId、上游原文及修正建议。

## 成果与证据要求

业务动作及参数以本包执行清单为准；具体执行能力与调用协议由当前 Runtime 提供。结构化业务请求保持原对象，不重复编码，不重建命令。正式文件须与本次交付目标关联，保留完整文件集及实际版本身份；已经生成的文件不因缺少关联而重复生成。复用当前版本已有的有效核验，内容变化后重新核验。只有来源证据、文件核验和最终语义评估均满足要求，才能声明完成；最终回复只包含用户可见结果和必要限制。

目录只提供完整来源事实，不创建报告文件目标；结果供后续报告流程承接。
