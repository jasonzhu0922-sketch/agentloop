---
name: banned-supplier-report
description: 处理禁入供应商季度结算取数、统计洞察与报告交付；覆盖拦截金额、付款、驳回、复核表完整性和Top排名，输出季度性JSON、DOCX或ZIP。Generated from skill.yaml
contract:
  triggers:
    - 禁入供应商结算管理提示
    - 禁入供应商结算
    - 禁入供应商报告
    - 禁入供应商情况
    - 禁入供应商拦截金额
    - 禁入供应商Top排名
    - 禁入供应商统计
    - 禁入供应商提示函
  completion:
    deliverable_extensions:
      - docx
      - zip
---

# 禁入供应商结算管理提示

## 规则

- 仅处理 `banned_supplier_settlement`；业务事实和产物由代码生成。
- 正常流程里，先基于 Agent 自动获取的服务器时间确定期间，再执行取数脚本，最后原样执行 `next_command`；不浏览源码或重复验证。
- 用户已提供完整起止月时直接使用用户输入；否则用服务器时间推导，无时间信息时用**当前时间的上个月**。
- 严禁随意阅读文件：不要浏览源码、脚本、参考文档、模板、中间 JSON/CSV/DOCX/ZIP 或 Skill 包内其他文件；只在当前命令失败且必须排障时，读取与错误直接相关的一个文件/片段，排障优先看 `references/runtime_modes.md`。
- 严禁直接读取 `assets/abbr.xlsx` 或其源码解析逻辑 `scripts/abbr.py`；公司简称一律通过参数 `--company-name` 交给脚本解析。唯一命中后自动解析公司代码，多个命中时按脚本提示请用户补充公司代码。

## 请求路由

按以下顺序判定，命中后进入对应完整流程：

| 判定条件 | 流程 |
| --- | --- |
| 识别到唯一公司代码、全称或简称 | 单家报告；统计措辞、`--insights-only` 都不会改变该路由 |
| 未指定公司，且明确要求生成报告、提示包或 ZIP | 批量报告；不追问公司清单 |
| 多个公司代码或逗号分隔公司清单 | 批量报告 |
| 未指定公司，且直接询问数量、金额、付款、驳回、复核表或 Top 排名 | 批量提问，仅生成和回答洞察 |

## 批量提问完整流程

**触发**：未指定公司，请求禁入供应商统计、金额、付款、驳回、复核表或 Top 排名。

1. 确定期间：完整起止月直接使用；否则按服务器时间推导，无时间信息用上月。
2. 不传公司参数，执行批量取数并附加 `--insights-only`：
   `python banned-supplier-report/scripts/fetch_connector_inputs.py --period-start <YYYYMM> --period-end <YYYYMM> --workers 32 --insights-only`
3. 原样执行取数结果中的 `next_command`，生成批量洞察 JSON。
4. 读取生成时间最新的 `insights_batch_<期间>.json`，严格按字段回答。
5. 有数据时只交付关键结论，并在结尾问：`是否需要生成对应的报告？（是/否）`。
6. 用户回答“是/需要”后，把最新 `next_command` 中的 `--insights-only` 移除并执行；生成完成后交付批量报告 ZIP。
7. 业务结果为空时回答：`**结论：该期间对应报表无数据**`，不生成报告，也不再询问。

## 批量报告完整流程

**触发**：未指定公司但明确要求报告、提示包或 ZIP；或提供多个公司代码/逗号分隔公司清单。

1. 确定期间：完整起止月直接使用；否则按服务器时间推导，无时间信息用上月。
2. 执行批量取数，不要附加 `--insights-only`：
   - 未指定公司：`python banned-supplier-report/scripts/fetch_connector_inputs.py --period-start <YYYYMM> --period-end <YYYYMM> --workers 32`
   - 指定多个公司：在上述命令中增加 `--company-code <CODE1>,<CODE2>`
3. 原样执行取数结果中的 `next_command`，生成批量报告和交付 ZIP。
4. 读取本次生成的批量洞察 JSON，原样引用其中的 `conclusion` 字段作为简要结论。
5. 最终交付 `OUTPUT_FILE:<批量报告ZIP路径>`；已交付报告后不再询问是否需要报告。
6. 若汇总显示失败公司，同时提示 `summary.csv` / `status.jsonl` 可查看失败诊断，但不要随意打开中间文件。
7. 全部业务结果为空时回答：`**结论：该期间对应报表无数据**`，不交付报告 ZIP。

## 单家报告完整流程

**触发**：识别到唯一公司代码、全称或简称。即使提问带数量、金额、付款、驳回、复核表或 Top 排名，也走本流程。

1. 确定期间：完整起止月直接使用；否则按服务器时间推导，无时间信息用上月。
2. 公司简称必须通过 `--company-name` 交给取数脚本解析；唯一命中后自动解析公司代码。多个命中时请用户补充公司代码。
3. 执行单公司取数，不要附加 `--insights-only`：
   `python banned-supplier-report/scripts/fetch_connector_inputs.py --company-name <简称> --period-start <YYYYMM> --period-end <YYYYMM>`
   明确代码时使用：`python banned-supplier-report/scripts/fetch_connector_inputs.py --company-code <COMPANY_CODE> --period-start <YYYYMM> --period-end <YYYYMM>`
4. 原样执行取数结果中的 `next_command`，生成单家报告和交付 ZIP。ZIP 内部 DOCX 文件名使用 UTF-8（ZIP EFS 标志，bit 11）写入。
5. 读取该报告工作目录下的 insight JSON，原样引用其中的 `conclusion` 字段作为简要结论。
6. 最终交付 `OUTPUT_FILE:<单家报告ZIP路径>`，不再询问是否需要报告。
7. 业务结果为空时回答：`**结论：该期间对应报表无数据**`，不交付报告 ZIP。

## 洞察与交付

- 追问先读工作目录下的 insight JSON，不从 DOCX/ZIP 推算。
- `--insights-only` 可能形成多轮提问；每轮追问必须按最新一次产物结果回答，重新读取生成时间最新的 insight JSON，不得沿用上一轮会话中的旧统计结论。现有产物无法覆盖最新提问口径时，先重新生成洞察。
- 单报告：`禁入供应商结算洞察_<期间>.json`；批量：`insights_batch_<期间>.json`。
- 口径以 JSON 内 `definitions` 为准；超出字段时明确说明无法回答。
- 简要结论唯一来源是 insight JSON 的 `conclusion` 字段；交付报告时原样照抄，不得改写、拆分、增删或补充推断。旧洞察文件缺少该字段时先重新生成洞察，再照抄；不得自行计算或改写。
- insight JSON 已有专用统计字段时必须原样采用（如 `vendor_count`、`bill_count`、`data_missing_bill_count`），不得重算；当且仅当字段缺失时可基于 `bills`、`vendor_summary` 或 `company_summary` 推测。回答时无需透露具体字段名称。
- 分析提问只交付 JSON 和关键结论；报告请求必须交付 `OUTPUT_FILE:<zip>`。
- 只要查询到数据且最终未交付报告（没有 `OUTPUT_FILE:`），结果最后必须问：`是否需要生成对应的报告？（是/否）`；已交付报告则不再追问。
- Connector 调用成功但业务结果为空时，突出回答：`**结论：该期间对应报表无数据**`；不得表述为“查询失败”或“接口异常”，也不必再询问是否需要生成报告。

## 文档

- `references/runtime_modes.md`：运行排障。
- `references/generation.md`：离线参数。
