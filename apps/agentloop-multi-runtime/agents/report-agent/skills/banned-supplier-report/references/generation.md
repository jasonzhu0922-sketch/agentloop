# 生成参数

- 期间：`YYYYMM`，起始不晚于截止；优先执行取数结果里的 `next_command`。
- 单报告：`--data1/--data1-json`、`--data2/--data2-json`、`--data4/--data4-json`、`--data5/--data5-json`；`--company-name` 可解析唯一公司。
- 公司取数参数：`--company-code` 对应 `companyCode`；简称可用 `--company-name` 自动解析唯一公司。
- 批量：`--accounts-csv/--accounts-json` 或 `--input-manifest`；必须取齐每家公司数据。
- 取数：任一数据参数即为离线；`--reuse-existing` 复用完整输入并补拉缺失页。
- Connector 瞬态异常默认重试 3 次；空结果视为业务结果，不重试。
- 报告只交付 `OUTPUT_FILE:<zip>`；OLE 失败时降级为三份独立 DOCX。
