# 最小测试集

按输入/预期执行；单报告和批量都以 `OUTPUT_FILE:<zip>` 存在为通过。自动化测试在仓库级 `skills/tests/`。

| 编号 | 场景 | 预期 |
|---|---|---|
| R-01 | 公司代码 + 期间 | 路由单报告；无公司代码路由批量 |
| R-02 | 修改禁入名单 | 超范围，不生成 |
| R-03 | 预付超期提示 | 路由 prepay 技能 |
| S-01 | 固定输入 | JSON 物化、聚合、渲染、附件和 OLE 成功 |
| C-01 | Connector 成功/空/异常 | 正常落盘；空结果不重试，异常失败 |
| A-01 | 产物检查 | ZIP 含正文和两个附件，OLE 完整 |
| F-01 | 空输入或缺数据 | 明确说明本期无数据，不交付正式报告或部分 ZIP；报告型 Runtime 请求保留可验收的无数据说明 DOCX |

本地参考：`test_banned_supplier_batch.py`、`test_banned_supplier_rules.py`、`test_banned_supplier_export.py`、`test_banned_supplier_attachment2.py`、`test_banned_supplier_ole.py`、`test_banned_supplier_connector_fetch.py`。
