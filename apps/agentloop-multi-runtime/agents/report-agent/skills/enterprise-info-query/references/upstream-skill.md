---
name: enterprise-info-query
description: "Query enterprise data via Baocloud EUSC enterprise-info connector. Supports fuzzy enterprise search; enterprise detail HTML report with credit section; credit query via creditScore and entCreditRating; upstream shareholder equity penetration HTML graph via stockReport; outbound investment HTML report via investments; financial data HTML report via zCFZBList and zYCWZBList. Annual-report is separate and not financial. Exact full enterprise name is required for all modes except fuzzy search. 股权穿透仅指上游股东穿透；对外投资请用 investments 模式."
version: 0.1.7
tags:
  - enterprise
  - business-registration
  - company-info
  - equity-graph
  - 企业查询
  - 工商信息
  - 企业信息
  - 股权穿透
  - 股权结构图
  - 信用评级
risk: medium
connector_id.ctool_id:
  - enterprise-info.search
  - enterprise-info.detail
  - enterprise-info.creditScore
  - enterprise-info.entCreditRating
  - enterprise-info.stockReport
  - enterprise-info.investments
  - enterprise-info.reportListByName
  - enterprise-info.zCFZBList
  - enterprise-info.zYCWZBList
contract:
  triggers:
    - enterprise
    - company
    - 企业信息
    - 企业查询
    - 查询.*企业
    - 公司信息
    - 工商信息
    - 企业搜索
    - 营业执照
    - 企业信用
    - 企业详情
    - 股东信息
    - 对外投资
    - 股权穿透
    - 股权结构图
    - 股权图谱
    - 法人信息
    - 法定代表人
    - 企业联系方式
    - 分支机构
    - 经营范围
    - 注册资本
    - 统一社会信用代码
    - 信用评分
    - 信用评级
    - 评级信息
    - 工商年报
    - 企业年报
    - A股资产负债表
    - 资产负债表
    - 主要财务数据
    - 财报
    - 财务报表
  weak_triggers:
    - 查询
    - 搜索
    - 查一下
    - 查公司
    - 查企业
    - 公司
    - 企业
  input:
    - "Enterprise name (企业名称). Use fuzzy search for partial or ambiguous names."
    - "Optional mode: 'search', 'detail', 'credit', 'equity-graph', 'investments', 'financial', 'annual-report', or 'balance-sheet'. Exact full name required for detail/credit/equity-graph/investments/financial/annual-report/balance-sheet."
  output:
    - "For search: candidate enterprises with name and key identifiers."
    - "For detail: enterprise detail JSON plus fixed-style HTML report rendered from scripts/enterprise_report_body_template.html and scripts/enterprise_report_style.css. Report includes credit section."
    - "For credit: combined creditScore and entCreditRating JSON plus fixed-style HTML credit report."
    - "For equity-graph: upstream shareholder penetration HTML from stockReport.stock_holder_one..stock_holder_ten only. No downstream or outbound investment graph."
    - "For investments: outbound investment JSON plus fixed-style HTML report; returns up to 100 rows."
    - "For financial: zCFZBList balance sheet plus zYCWZBList financial indicators JSON and fixed-style HTML report; annual-report is separate and not financial"
  clarification:
    - "If the user provides an ambiguous or partial company name, run search first, present candidates, then ask which exact full enterprise name to use."
    - "For detail, credit, equity-graph, investments, financial, annual-report, and balance-sheet, require exact full enterprise name; if missing or ambiguous, search first."
---

# Enterprise Information Query

## Scope

Use this skill for seven enterprise-info abilities:

0. **模糊查询**：partial/ambiguous enterprise name search. All other modes require exact full enterprise name; use this first when name is uncertain.
1. **查企业信息**：call `enterprise-info.detail`; write fixed-style HTML report. Detail report includes credit section.
2. **查信用相关**：call both `enterprise-info.creditScore` and `enterprise-info.entCreditRating`; write fixed-style HTML credit report.
3. **查股权穿透图**：call `enterprise-info.stockReport`; write upstream shareholder penetration HTML. 股权穿透仅指股东/上游；对外投资请用 investments 模式。
4. **查对外投资**：call `enterprise-info.investments`; write fixed-style HTML report. Limit to 100 rows. This is separate from detail and is not included by default.
5. **查财务数据**：call `enterprise-info.zCFZBList` and `enterprise-info.zYCWZBList`; write fixed-style HTML report with A股资产负债表 and 财务指标 sections.
6. **查工商年报**：call `enterprise-info.reportListByName`; write standalone 工商年报 HTML. This is not part of financial scope.

Do not use this skill for:

- Creating or modifying enterprise records.
- General web search unrelated to enterprise registration/credit/shareholder data.

## Entry Commands

Use `skill.execute`; do not call external APIs directly. Connector handles auth and upstream calls.

Fallback: if `skill.execute` fails. Use `connector.invoke` with this mode's enterprise-info ctool instead. All enterprise-info ctools use `busiName` as the enterprise-name argument.

Fallback output: after `connector.invoke`, still produce an HTML artifact when the mode normally writes one. You may read CSS/templates/field-map JSON files under this skill's `scripts/` directory to match the script report style. If the environment provides a `frontend-design` skill, you may use it to build the HTML, but it is optional.

### 0. Fuzzy Search

Use when name is partial/ambiguous, or user asks to search/find enterprises.

```text
tool: skill.execute
skill_id: enterprise-info-query
path: scripts/query_enterprise.py
args:
  --mode
  search
  --busiName
  "宝武共享"
```

Present candidates. Ask user to pick exact full enterprise name before detail/credit/equity-graph/investments/financial/annual-report.

Optional filters:

- `--match-type`
- `--region`
- `--offset`

### 1. Enterprise Detail

Use only with exact full enterprise name.

```text
tool: skill.execute
skill_id: enterprise-info-query
path: scripts/query_enterprise.py
args:
  --mode
  detail
  --busiName
  "宝武共享服务有限公司"
```

Detail mode:

- Calls `enterprise-info.detail`.
- Also calls `enterprise-info.creditScore` and `enterprise-info.entCreditRating`.
- Writes `html_report_output` fixed-style HTML with registration/detail and credit sections.

Runtime report resources, keep packaged together:

- `scripts/query_enterprise.py`
- `scripts/enterprise_runtime.py`
- `scripts/enterprise_credit.py`
- `scripts/enterprise_investments.py`
- `scripts/enterprise_financial.py`
- `scripts/annual_reportListByName_field_map.json`
- `scripts/financial_zCFZBList_field_map.json`
- `scripts/zYCWZBList_field_map.json`
- `scripts/enterprise_report.py`
- `scripts/enterprise_report_body_template.html`
- `scripts/enterprise_report_style.css`
- `scripts/credit_rating_enum_map.json`
- `scripts/credit_score_level_map.json`

### 2. Credit Query

Use only with exact full enterprise name. Credit is one entry: always call both score and rating.

```text
tool: skill.execute
skill_id: enterprise-info-query
path: scripts/query_enterprise.py
args:
  --mode
  credit
  --busiName
  "宝武共享服务有限公司"
```

Credit mode:

- Calls `enterprise-info.creditScore`.
- Calls `enterprise-info.entCreditRating`.
- Returns `credit_score` and `credit_rating`.
- Writes `html_report_output` fixed-style HTML credit report.

If either connector returns no result or error, report honestly. Do not infer missing values.

### 3. Equity Penetration Graph

Use only with exact full enterprise name when user asks for 股权穿透、股权结构图、股权图谱、shareholder graph.

```text
tool: skill.execute
skill_id: enterprise-info-query
path: scripts/query_enterprise.py
args:
  --mode
  equity-graph
  --busiName
  "宝武共享服务有限公司"
```

Equity-graph mode:

- Calls only `enterprise-info.stockReport`.
- Reads `stock_holder_one` through `stock_holder_ten`.
- Writes `equity_graph_output` / `upstream_graph_output` HTML.
- 股权穿透 = upstream shareholders only.
- Does not include downstream, outbound investment, investments, or relationInfoByName data.

Optional:

- `--graph-output`: output HTML path.

### 4. Outbound Investments

Use only with exact full enterprise name when user asks for 对外投资.

```text
tool: skill.execute
skill_id: enterprise-info-query
path: scripts/query_enterprise.py
args:
  --mode
  investments
  --busiName
  "宝信软件"
```

Investments mode:

- Calls only `enterprise-info.investments`.
- Paginates with `offset`: `0`, `1`, `2`, `3`, `4` (`offset=0` first 20 rows, `offset=1` second 20 rows).
- Stops when fetched rows reach `count`, page returns no rows, or 100 rows are collected.
- Writes `html_report_output` fixed-style HTML report.
- This is standalone; `detail` does not fetch or include outbound investments.

### 5. Financial Data

Use only with exact full enterprise name when user asks for A股资产负债表、资产负债表、主要财务数据、financial data.

Routing:

- 笼统财务情况/财报/财务了解/主要财务数据：use `--mode financial`; returns 资产负债表 and 财务指标.
- 指定资产负债表/A股资产负债表/balance sheet：use `--mode balance-sheet`; returns only zCFZBList / 资产负债表 HTML.

```text
tool: skill.execute
skill_id: enterprise-info-query
path: scripts/query_enterprise.py
args:
  --mode
  financial
  --busiName
  "联想控股股份有限公司"
```

Financial modes:

- `financial` calls `enterprise-info.zCFZBList` and `enterprise-info.zYCWZBList`; writes combined 资产负债表 + 主要财务指标 `html_report_output`.
- `balance-sheet` calls only `enterprise-info.zCFZBList`; writes 资产负债表-only `html_report_output`.
- Keeps source payloads separate in JSON under `balance_sheet` and `zycw_report`.
- A股资产负债表 HTML uses financial statement layout: rows are line items, columns are recent returned periods, grouped by 资产、负债、所有者权益.
- 主要财务指标里百分比字段统一展示为两位小数百分号格式。
- Balance sheet table displays up to latest 6 returned periods, approximately recent 3 years when annual + interim reports are returned.
- Balance sheet table includes every meaningful returned field in each returned financial group; fields missing for all displayed periods are hidden.
- Shows `-` as undisclosed/missing; does not treat it as zero.
- Does not normalize `亿` / `万`, infer missing values, or make audit conclusions.

### 6. Annual Report

Use only with exact full enterprise name when user asks for 工商年报、企业年报、年度报告。This mode is separate from financial scope.

- `annual-report` calls only `enterprise-info.reportListByName`; writes 工商年报-only `html_report_output`.
- `annual-report` keeps source payload under `annual_report`.

## Script Arguments

- `--mode` required: `search`, `detail`, `credit`, `equity-graph`, `investments`, `financial`, `annual-report`, or `balance-sheet`.
- `--busiName` required: enterprise name. Exact full name required except `search`.
- `--match-type` optional: search/detail filter.
- `--region` optional: search/detail filter.
- `--offset` optional: search/detail offset.
- `--graph-output` optional: equity graph HTML path.
- `--output` optional: write result JSON path.

## Output Rules

- Search: list candidates with key identifiers; ask user to confirm exact full name.
- Detail: summarize enterprise basics, contact, shareholders, branches/personnel; provide `html_report_output`; include credit results if present.
- Credit: present both `credit_score` and `credit_rating`; provide `html_report_output`.
- Equity graph: provide upstream HTML path and explain that graph covers shareholders only, not downstream/outbound investment.
- Investments: present `total_count`, `fetched_count`, and `html_report_output`; if `truncated` is true, state that only first 100 rows are shown.
- Financial: present `balance_sheet.total_count`, `zycw_report.total_count`, latest balance-sheet period/date, latest financial-indicator period/date, and `html_report_output`; state any `ctool_errors` honestly.
- All data must come from `skill.execute` output. Never fabricate, estimate, or fill missing enterprise data.
