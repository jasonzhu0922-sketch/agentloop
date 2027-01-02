# 生成参数

- 声明入口为 report/prepare-inputs 和 report/generate；请求对象包含已确认的 companies、periodStart、periodEnd 和 kind。期间为 YYYYMM，起始不晚于截止。
- prepare-inputs 从当前请求和已有正式 Result 生成原生 MCP 调用参数：先取得 JR_RPT01/JR_RPT02，再根据原始 BILL_NO 生成附件请求。S_BZ_OC_996 使用 billNo；S_BZ_OC_995 使用 billNos。不要手工改写领域字段。
- 取数与读回由 Runtime 当前目录中已注册、已绑定的 MCP 工具执行，脚本只消费 materialize_result_json 保存的 Results。input-file 接收单个正式 bundle 或各批物化回执组成、带子文件 SHA-256 的索引 bundle；ready 后才运行 generate。
- 单账套正式交付是主 DOCX 和两个附件，分别绑定并验收；网页 ZIP 是下载打包，不是生成完成证据。
- 空结果、失败、部分成功与成功遵守主 SKILL.md，来源缺失不能当作空结果；不启用凭据环境变量、脚本直连或自动重取。
- 原始生成库的 CSV/JSON 参数用于确定性内部适配，不是绕过 Runtime 来源绑定的产品入口。
