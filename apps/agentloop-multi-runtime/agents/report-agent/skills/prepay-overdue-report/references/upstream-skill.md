---
name: prepay-overdue-report
description: 生成预付账款超期提示函；支持单账套和地区批量取数、离线聚合，多个账套按账套分别交付 DOCX，输出超期金额笔数、风险提示、DOCX 函件和批量汇总排名交付包。Generated from skill.yaml
---

# 预付账款超期提示函

## 适用范围

仅处理 `prepay_overdue` 报告。业务事实只能来自代码聚合；LLM 仅用于自然语言参数解析兜底。

## 快速决策

1. 正常流程只有两步：先执行取数脚本，再离线执行 `main.py`；不重复取数、不额外验证、不做流程性浏览。
2. 取数通过 `scripts/fetch_connector_inputs.py` 的 Connector SDK 完成。
3. 用户给出的公司简称直接放入 `--company-name`；脚本内置映射会自动解析公司代码，不要读取 `abbr.py`、`name_abbr.xlsx` 或简称相关文档。
4. 提供任一本地数据参数后强制离线；文件缺失时回到 connector 取数，不得回退脚本联网。
5. 当且仅当用户未给出完整年月时，先用 Runtime 上下文或 `time_service.get_current_datetime` 确认当前日期，再转换成 `YYYYMM`。调用格式：`{"arguments":{},"connector_id":"time_service","ctool_id":"get_current_datetime"}`。如果用户没有给出任何时间信息，则查询当前日期的前一个月。
6. 读取必须按需且最小化：只在参数不足、当前命令失败或批量结论缺少 Top 风险时，读取与该问题直接相关的一个文件/片段；禁止预扫描、通读、枚举技能文件、脚本或浏览全部参考文档。
7. 使用 managed Python 3.11+；只以脚本 `stdout` 的 `OUTPUT_FILE:<path>` 作为发布依据。DOCX 附表回退旧实现时设置 `PREPAY_DOCX_MODE=legacy`。
8. `stdout` 出现 `AGENT_DELIVERY_MODE: opaque-zip` 时，批量 ZIP 是不透明交付物：只交付 `OUTPUT_FILE:<zip>` 指向的本体，禁止解压、列举、预览、读取、重打包或抽取内部 DOCX。ZIP 内部清单和文件名已由脚本校验。
9. 需要读取或交付 `assets/` 下的 ZIP、DOCX、XLSX 等资产时，必须先显式请求 `assets` 类型的 `skill.resource.list`；默认清单会排除资产（`assets_excluded:true`）。确认返回 `assets_excluded:false` 且目标路径存在后，再复制交付资产本体。

## 常用入口

```bash
# 单账套：Connector SDK 单次取数
python prepay-overdue-report/scripts/fetch_connector_inputs.py \
  --company-code 8194 --period 202606

# 单账套：公司简称直接作为参数，自动解析代码
python prepay-overdue-report/scripts/fetch_connector_inputs.py \
  --company-name "八钢集团" --period 202606

# 单账套 JSON 输入；入口内部自动转成 data.csv/account.csv
python prepay-overdue-report/scripts/main.py --company-code 8194 \
  --period 202606 \
  --data-json prepay_overdue/8194_202606/data.json \
  --account-json prepay_overdue/8194_202606/account.json

# 地区批量：自动调用 RPT02 并逐公司调用 RPT01
python prepay-overdue-report/scripts/fetch_connector_inputs.py \
  --period 202606 --region 上海

# 地区批量 JSON manifest
python prepay-overdue-report/scripts/main.py --period 202606 \
  --input-manifest prepay_overdue/batch_202606/manifest_202606.json \
  --base-dir prepay_overdue/batch_202606
```

## 数据与生成

- RPT01 是供应商、合同、金额、日期和币种等业务事实的唯一来源。
- RPT02 是公司名、共享中心、账套和本位币的主数据来源。
- JSON 生成通过入口适配层先转成 CSV；单账套可用 `--data-json/--account-json`，批量可用 `--input-manifest`。
- 地区批量一次性传入公司清单取 RPT01；结果按公司保存完整 JSON，并由取数脚本汇总校验 manifest 后交给 `main.py`。已有 `build_manifest.py` 仍可用于手动整理 connector JSON。
- 批量生成阶段默认 16 并发，并行执行聚合、渲染和 DOCX 导出；成功后运行目录仅保留批量 ZIP 和 `rankings.md`。
- 批量 ZIP 内部 DOCX 文件名使用 UTF-8（ZIP EFS 标志，bit 11）写入；Runtime/Agent 只交付 ZIP 本体，不得解压后单独交付内部 DOCX。
- 拆分、聚合和生成只能由固定脚本执行；不要人工拆分 JSON 或 CSV。
- 单账套后续仍是 `data.csv` + `account.csv`；批量后续仍是 `accounts.csv` + 每账套 `data.csv`。
- 离线参数、参数解析和交付规则以本文件与脚本 stdout 为准。

## 最终回答

- 单账套成功时只交付 `OUTPUT_FILE:<DOCX 路径>`；不总结笔数、金额、超期或风险，不读取 `aggregated.json`、`data.csv` 或报告正文提炼结论。
- 批量成功时只给交付文件路径和关键结论：笔数、金额、Top 风险（如最长超期、最高金额、需重点关注账套/供应商）。
- 批量结论缺少 Top 风险时，优先以脚本 stdout 中的汇总与排名结论为准；多轮追问可读取 `rankings.md`。
- 性能追问以 `summary.csv` 的 `aggregate_s/render_s/export_s` 和 stdout 的 `[阶段计时]` 为准。
- 只要最终未交付报告（没有 `OUTPUT_FILE:`），结果最后必须问：`是否需要生成对应的报告？（是/否）`；已交付报告则不再追问。
- Connector 调用成功但业务结果为空时，突出回答：`**结论：该期间对应报表无数据**`；不得表述为“查询失败”或“接口异常”。
- 不谈论取数、生成、校验等执行过程，不复述命令、中间文件或脚本步骤。
- 任何模式下，最终回答都不复述命令、工具调用、中间文件处理或脚本执行步骤。

