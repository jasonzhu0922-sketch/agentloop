# 预付账款超期提示函最小测试集

## 使用方式

- 手工用例按本文件的输入、预期和判定标准执行。
- 本地自动化参考用 `pytest <参考文件>` 执行；这些测试位于仓库级 `skills/tests/`，作为迁移源，不属于已发布包。
- 结果只接受脚本输出的 `OUTPUT_FILE:<path>` 且文件实际存在。

## 用例

| 编号 | 类型 | 输入/操作 | 预期 | 判定标准 | 本地参考 |
|---|---|---|---|---|---|
| PREPAY-R-01 | 路由正例 | “上海区域2026年8月预付款超期情况” | 命中本技能，识别期间 `202608`、地区 `上海`，先取数再生成批量 ZIP | 路由结论正确；不把请求交给相邻报告技能 | 手工路由 |
| PREPAY-R-02 | 路由反例 | “查询某供应商合同付款条件” | 不生成本报告，说明超出报告生成范围 | 不调用报告入口，不编造数据 | 手工路由 |
| PREPAY-R-03 | 相邻边界 | “生成禁入供应商结算管理提示” | 路由到 `banned-supplier-report`，不执行预付取数 | 技能选择唯一且理由可追溯 | 手工路由 |
| PREPAY-R-04 | 互斥冲突 | 未声明 `conflicts_with` | 不适用；同时出现两个报告意图时先澄清业务目标 | 无自动裁决，澄清后只进入一个技能 | 手工路由 |
| PREPAY-S-01 | 脚本 smoke | 固定 JSON/CSV 账套输入 + 公司简称 + 期间 | 完成 JSON 规范化、去重聚合、确定性渲染和 DOCX 导出 | 无占位符残留；正文笔数、金额、超期天数与 `aggregated.json` 一致 | `skills/tests/test_prepay_json_inputs.py`, `skills/tests/test_prepay_aggregate.py`, `skills/tests/test_prepay_render.py` |
| PREPAY-C-01 | Report Data MCP mock | mock RPT02/RPT01 的成功、空结果和分页返回 | 有数据时生成 manifest，完整零行返回 empty，结构异常时失败 | 不回退直连，缺账套或缺明细时不产出半量报告 | `skills/tests/test_prepay_mcp_client_fetch.py` |
| PREPAY-A-01 | 产物检查 | 执行单账套或地区批量 | 单账套得到 DOCX；批量得到 ZIP、`summary.csv` 和 `rankings.md` | 文件名、必载文件、正文格式和交付路径满足 Output Contract | `skills/tests/test_prepay_docx_layout.py` |
| PREPAY-F-01 | 失败或空结果 | 明细为空、账套缺失或输入文件缺失 | 账套已核对且明细完整返回零行时，文字说明主体、期间及未生成报告并结束。缺账套或输入不全时保留缺口 | 不生成报告、说明文档或 ZIP，不补造数据或重复取数 | `skills/tests/test_prepay_mcp_client_fetch.py`, `skills/tests/test_prepay_json_inputs.py` |

## 迁移计划

1. 将 Report Data MCP mock、聚合、渲染、期间解析、地区路由、DOCX 布局和批量排名测试收拢到本技能 `tests/`；先修正过期断言和 `_api`、`csv_utils` 旧接口引用。
2. 为路由正例、反例和相邻边界建立共享路由评测数据。
3. 在发布流水线中固定 pytest 命令和产物断言，并保留每次判定结果。
