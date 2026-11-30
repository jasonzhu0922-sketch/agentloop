# 内核表格检查与计算协议优化（2026-11-28）

## 目标与边界

检查只描述数据结构、字段类型、记录数与有界样本；计算只执行显式选择范围内的确定性运算。两者共享来源、版本和数组选择协议，不包含应用、业务指标、单位、领域解释或特定消费方规则。

此前的 computer_summarize_table_artifact 与 computer_aggregate_table_artifact 不再注册，分别由 computer_inspect_table、computer_compute_table 承担清晰区分的职责。不提供静默旧参数转换。历史结果仍可通过原 Runtime Result 身份读取；旧任务再次调用旧名需迁移/重新规划。

## 协议

- source={path,sha256?}；计算必须有 sha256。路径沿用现有授权根和工作区边界。
- tables=[{pointer,valuePointer?,itemOffset?,itemCount?}]；计算必须显式给出。多个选择只按调用者的显式选择组合。重叠范围、未知参数、缺失字段、版本变化会被拒绝。
- 检查可发现根对象数组、中性 agentloop.tableData/v1，或通过既有 visibleTableExtraction/v1 的结构适配器找到记录数组。任意嵌套 JSON 对象数组可用精确 pointer 指定，包裹行使用 valuePointer。
- TableSourceRef、TableSelection、TableDataDocument 类型从内核导出。任意 JSON 不被强制转换为新 envelope；普通 complete/columns 等字段不成为控制信号。
- 检查不再返回 sum、mean、min、max 或文本分布；字段名称、类型和样本保持结构事实。大字段/样本显式省略，不截断精确 key 后假装完整。
- 计算支持 count/sum/average/min/max，各操作可分组，过滤为显式标量相等；不加 JOIN、表达式、领域口径、自动单位处理。
- count 无 field 计行，有 field 计非 NULL/非缺失；数值运算仅处理有限数并报告缺失/NULL/非数值数量，不做强制转换或六位小数舍入。全 NULL 的数值结果为 NULL，空输入 count 为 0。组中的缺失、NULL、空字符串、false 分别保留。
- 计算在工作区保存带内容摘要的完整结果 resultArtifact；不再用文件 resultRef 遮蔽 Runtime resultRef。

## 覆盖与证据

coverage.input 描述明确选择的存储数组和已声明的输入不完整；coverage.processing 描述结构检查/记录处理；coverage.returned 描述本次内联目录或查询值。它们不证明源系统全量、不证明业务口径、不证明模型已经消费。

计算完成和返回不全可以并存。maxGroups 只约束内联输出；完整分组保留在物化结果中。分页警告不再混入持久化计算语义。每个不完整计算输出提供可复制的 computer_read_file nextRead；检查目录分页也固定 source.sha256。

工具只声明实际观察到的 source_summary/schema_summary/record_counts/table_coverage，不重新声称“提取发生过”，也不自动变成产物交付或验收。

删除了 RunService 中按目标/回答文本识别“全表”并只接受旧 summary schema 的特殊评估路径。能力和证据遵守现有 admitted producer/receipt 契约。检查属于 workspace_structured_artifact_read；计算属于独立 workspace_table_computation，副作用正确描述为保存内部结果的 workspace_write。

上下文投影保留有界的结构/计算值、范围、版本与续读，不重复整个 evidenceReceipt 的源与事实。历史回执解释保持可读。工作产物观测仅记录本工具实际读取/写入的文件身份，不宣称 delivery 或 acceptance。

## 验证与限制

- 新增 15 项中性协议/执行链路测试：多表显式选择、通用嵌套数组、包装行、JSON 转义、精确 key、NULL/缺失/零、空表、分组运算、分页、源/文件版本、跨范围字段、历史证据回执、投影及普通 runAgentLoop 执行链路。
- 16 个相关测试文件共 245 项通过；computer-tools 专项 17 项通过；Local Runtime 能力测试 1 项通过。
- build:kernel、内核与 Local Runtime TypeScript 检查通过；git diff --check 通过。
- 更广检查仍有 2 个本轮前已复现的 computer-tools 失败（append missing 诊断和 visible directory fixture）；另外 agent-loop/Provider/Skill 集成 207 项中 202 通过，5 个失败与前轮基线相同。没有通过修改无关逻辑来清除这些失败。
- 这两个工具的定义+Schema 固定估算约从 529 增至 686 token：新增显式选表、版本和中性协议需要参数空间。本轮主要收清契约并缩减重复结果/指导，不宣称固定 schema 下降，也未验证真实 Run 总 token 或模型参数错误率。
- 未运行真实供应商模型任务，未发布、推送或更新已安装 Desktop。未修改 data-agent 仓库。

