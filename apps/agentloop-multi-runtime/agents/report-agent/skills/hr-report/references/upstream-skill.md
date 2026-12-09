# 合并来源说明

本文件保存合并前两个外部 Skill 的原始说明，作为来源资料，不是当前宿主的执行入口。当前有效入口是上级目录的 `SKILL.md`、`agentloop.skill.json` 和 `agentloop.executors.json`；其中与外部子 Skill 委派、独立安装或其他宿主相关的指令不自动获得当前任务授权。

## hr-report-analysis 原始说明

---
name: hr-report-analysis
description: 基于人事法人汇总报表回答员工人数、员工画像、人员结构与分布问题，分析性别、学历、职称、技能等级、岗位类型、青年员工与党员占比，以及组织比较和月度变化。负责明确口径、选择分析方法、形成数值结论和报告内容，委派 hr-report-data 读取原始数据；纯原始记录、组织匹配、月份或指标目录读取使用 hr-report-data。
---

# 人事报表分析

本 Skill 是法人汇总人事指标数值结论的业务所有者。它确定月份、指标、组织范围和比较方法；`hr-report-data` 只负责组织精确匹配和原始行读取；本包的分析器只从持久化原始回执计算可复核事实。

## 使用边界

用户需要人数答案、员工画像、结构分布、占比、比较、变化或人事分析报告时，由本 Skill 主导，先确定回答方法，再委派取数。用户只要原始行、组织匹配、可用月份或指标定义时，使用 `hr-report-data`。

对话回答和文件报告使用同一套业务口径。需要生成文件时，将已核验的分析事实交给相应格式的制作能力；本 Skill 继续负责数值与结论，不把原始取数结果当成最终报告。

## 工作方式

1. 先明确问题需要的最小指标。分布问题应取得对应维度的完整子项；青年或党员占比还应同时取得同组织同月份的 `在岗员工人数`。
2. 加载并委派 `hr-report-data`。未指定月份时调用 `latest-period`，使用数据源实际最新月份。点名公司时将用户原始的组织表述和范围限定交给 `resolve-organizations`，原样使用其 selection，不自行增加总部限定或改写组织代码。
3. 调用 `query-report` 获取原始行，精确指标名称以子 Skill 的目录为准。不提交 SQL，不猜测组织代码，也不把总部和全公司人数相加。
4. 将工具返回的完整取数回执文件路径传给 `analyze-report --input-file`。通过 `computer_run_command` 取数时，该路径来自 `stdoutRef.path`，不是预览文本。只有分析器的 `derived_aggregation` 回执或等价、哈希绑定的可复核计算才能支撑占比、变化和排名结论。
5. 根据实际覆盖交付：单月单指标报告事实；完整分类集合可报告结构占比；多月同组织同指标可报告首末变化；组织排名必须保持 `full_company` 和 `headquarters` 两种口径分开。

跨步骤接收取数结果时，先读取正式依赖 Result，再使用其中保留的原始回执文件引用。概况和行数不代替原始输入；缺少可读取引用时补齐这项交接，不把“已取得原始数据”当成分析完成。

## 口径约束

- 全公司四位代码包含下属单位，总部 `XXXX00` 只含总部，二者重叠。
- 没有互斥组织范围证据时，不计算跨组织总人数。
- 分类占比只在同组织、同月份、同一完整维度内计算。
- 青年率和党员率只在同组织、同月份存在对应子集指标与在岗员工人数，且分母大于零时计算。
- 月度变化不等于人员流入流出，汇总表不能解释个人变化原因。
- 本数据集不支持群众/团员、民族、细分年龄段、工龄、绩效、离职、薪资或个人级画像。

## 交付

使用简洁 Markdown 说明结论、月份、组织口径、实际指标、关键数值和限制。区分原始人数、确定性计算和业务解释；不要展示接口凭据、SQL 原文、内部路径或回执 ID。

按用户实际请求交付人数、所需维度的分布或计算结果及相应解释。派生计算未完成时如实说明具体缺口；仅有取数完成声明、记录数或方法介绍，不构成已完成的画像分析。

需要选择分析方法或解释边界时读取 [分析方法](references/analysis-methodology.md)。字段与组织语义由 `hr-report-data` 的 [数据语义](../hr-report-data/references/data-semantics.md) 负责。



## hr-report-data 原始说明

---
name: hr-report-data
description: 读取部署配置的 Eplat 人事法人汇总报表原始行。用于 hr-report-analysis 的取数委派，或用户明确索取原始记录、组织匹配、可用月份或指标定义；不生成分析结论。
---

# 人事报表数据

本 Skill 是人事法人汇总报表的只读取数边界。它把受控月份、指标和组织选择编译为固定表 `BSTAMSHR00.V_FAWHZHSS0401` 的只读 DB2 查询，并通过 Eplat 返回原始行。它不执行模型提供的 SQL，也不计算分布占比、变化、排名或管理结论。

部署从 Runtime 私有配置文件读取 `HR_REPORT_EPLAT_URL`、`HR_REPORT_EPLAT_CLIENT_ID`、`HR_REPORT_EPLAT_CLIENT_SECRET` 和 `HR_REPORT_EPLAT_MODEL_ID`。凭据不属于 Skill 包、命令参数或模型上下文。

## 使用边界

需要人数结论、结构分布、占比、排名、跨月变化或组织比较时，先加载 `hr-report-analysis`，由它确定口径并委派本 Skill。只有用户明确要求原始行、可用月份、组织匹配或指标定义时，才能直接交付本 Skill 的结果。

支持的八类、23 个固定 `REPORT_ITEM_DES` 值见 [数据语义](references/data-semantics.md)，精确名称可由 `describe-catalog` 返回。指标覆盖说明可读取什么，不扩大本 Skill 的取数职责。政治面貌中的群众/团员、民族、年龄段、工龄、司龄、绩效、离职、个人级画像、部门明细和薪资不在本表支持范围内。

## 受控流程

1. 未指定月份时先调用 `latest-period`，不要按系统日期假设数据库已有数据。
2. 用户点名公司时调用 `resolve-organizations --query`，保留用户原始的组织表述和范围限定，不自行添加“总部”等限定词。组织名称只按 `org-hierarchy.json` 中完整 `baseName`、`hqName` 或 `alias` 匹配；不得猜测代码。返回 `ambiguous` 或 `no_match` 时不要查询。
3. 调用 `query-report --request-json`。请求只允许月份范围、指标目录中的精确名称、可选组织选择回执，或无点名组织时的 `full_company` / `headquarters` / `both` 范围。
4. 点名组织的查询必须原样携带 resolver 返回的 `codes` 和 `selectionToken`。无令牌、代码变化或令牌不匹配都会被拒绝。
5. 保留工具返回的完整查询回执文件引用，交给 `hr-report-analysis/analyze-report`。通过 `computer_run_command` 执行时使用 `stdoutRef.path` 指向的完整原始文件；`stdout` 可能只是预览。不要猜测路径，也不要手工复制部分行作为分析输入。

通过 `computer_run_command` 执行包脚本时，`command` 是可执行程序，`args` 仅包含其参数，二者必须分开。例如：`{"command":"python3","args":["scripts/hr_report_data.py","query-report","--request-json","<request-json>"],"cwd":"@skills/hr-report-data"}`。不要把 `python3` 放进 `args`，也不要省略 `command`；参数校验被拒绝表示脚本没有运行，须修正结构后再调用。

`full_company` 表示四位公司代码，包含下属单位的汇总口径；`headquarters` 表示对应 `XXXX00` 总部口径；`both` 会同时返回两者，二者存在范围重叠，不能相加。

## 完成边界

`query-report` 返回的每行粒度为 `NY + ORG_CODE + REPORT_ITEM_DES`，字段仅有 `month`、`organization_code`、`organization_name`、`metric`、`amount`。空结果、截断和接口限制必须如实保留。原始行不是结构占比、趋势或管理判断。

向主 Skill 或后续步骤交接时，在步骤结果中保留原始查询 Result 的引用、完整回执文件路径及其哈希、月份、组织范围、指标覆盖、行数和限制。只写“已取得多少条数据”的概况不能供下游分析。取数完成后仍由 `hr-report-analysis` 负责计算和业务交付；不要用取数概况代替用户要求的分析结果。

## 按需参考

- 需要指标值、数据粒度和组织口径时，读取 [数据语义](references/data-semantics.md)。
- 需要理解源 Skill 的组织映射时，读取 [组织层级映射](references/org-hierarchy.json)。
