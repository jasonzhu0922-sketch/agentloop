# 工具契约标准化与上下文去重实施记录

日期：2026-12-16。状态：源码修改与局部验证完成，未提交、安装或发布；当前共享工作区仍有回归失败和构建阻塞，未宣称应用整体验收。

## 改动范围

- RuntimeTool 的 name/description/inputSchema 复用 ModelToolDefinition 类型；原生工具共享 objectJsonSchema 构造，替换七处重复本地构造器。未改变对象结构、strict、toolChoice、默认值或 MCP 业务 schema。
- computer_find_files、computer_search_text、convert_artifact、HIL、规划输入、execution insight 和历史工具调整说明归属：顶层表达用途，字段承载单位、范围、协议与限制。三个字符串 enum 补充冗余 type=string，不改变合法值。
- 历史搜索的相同 selectionInstruction 从每个命中项移到一次顶层可选注释；身份、selector、suggestedRead 与来源绑定保持。解析器仅在有历史时添加历史指导，取消无历史请求的重复规则。
- 原有工具名称、输入输出数据语义、来源与授权拥有者保留；没有迁移成另一套 canonical ID，没有新增正文释放或默认布局变化。尚未完成所有工具的逐项精简，尤其命令、补丁、写入说明仍较长。
- computer-tools 和 human-loop 的回归断言改为验证负责该信息的字段 schema，而非要求相同教程固定出现在顶层 description。

## 测量

[完整核对数据](../verification/tool-context-standardization-20261216/checks-final.json)；[隔离差异](../verification/tool-context-standardization-20261216/source-changes.patch)；[快照与当前文件哈希](../verification/tool-context-standardization-20261216/final-manifest.json)。差异排除了 run-service/tool-registry 中并行进行的 work-transition 修改；当前文件哈希描述的是共享工作区，不能当作独立候选包身份。

| 范围 | 改前字符 | 改后字符 | 变化 |
| --- | ---: | ---: | ---: |
| 合成 39 个工具实例顶层说明 | 23,188 | 18,838 | −4,350 |
| 同清单参数 schema | 26,682 | 29,065 | +2,383 |
| 同清单完整定义 | 52,873 | 50,906 | −1,967（约 3.7%） |

清单包含不同阶段同名控制和可选 GUI/Web，不是实际每轮开放工具数量，未包含真实外部 MCP schema。对比忽略 schema description 注释及字符串 enum 的冗余 type 后，合法结构一致；属性名和 literal/default 等原始数据继续保留。

实际 SDK HTTP 发送前捕获覆盖 Chat Completions/Responses × 三种布局 × 有无历史，共 12 对解析请求。无历史净减 1,638 字符；有历史净减 1,865（legacy）或 1,863（两种 prefix 布局）。角色序列与非说明 schema 哈希保持，Runtime 布局字段未泄漏。它不是上游响应验证，也未覆盖所有执行/评估请求。

## 验证与限制

- 本次最终上下文投影、呈现与两类 Prefix Cache 回归：**67/67 通过**。
- 最终工具/HIL 等回归：**166/174 通过，8 项失败**。改前快照与原测试在相同当前环境下为 **164/174，10 项失败**；最终失败名称均在改前失败集合中。保留授权、append 缺失目标、可见目录及 HIL/Recovery 等未解决失败，不能把“未新增失败名称”等同于通过。改前转换测试受快照路径/命令环境影响，不把后版本通过解释成修复了转换行为。
- 较早阶段上下文相关组 164/164、条件协议组 98/98 通过；这些是相应日志记录时的源码状态，不代表此后共享工作区的完整回归。
- 真实模型合成任务采用 planDraft/v2、result-context-v1：改前完成交付，8 次调用；最终改后完成交付，9 次调用。两者第一次 computer_search_text 均正确使用前后各 2 行。最终改后有一次无关的 recurringTime 解析修正，不能声称首次决策、速度或总成本改善。实模记录早于最新并行 work-transition 修改。
- 中间 live-after 的旧检查器错误地只接受对象根，把合法单项数组标为失败；保留原始报告，另行记录检查器允许两种合法结构。最终 live-after-final 已使用修正检查器并通过，不能删去中间原始失败记录。
- 最终隔离候选构建尝试被当前工作区 `run-service.ts` 的 `applyWorkTransition` 方法缺失阻塞（TS2339，完整日志保留）。这是并行 work-transition 路径，不在本次差异中；未为比较工作修改它。此次未完成当前候选的 Desktop、Local Runtime、Multi Runtime、Data Agent 消费类型检查、安装重启或应用业务验收，仍有兼容性验证缺口。

收益仅限上述字符统计、契约和合成任务证据；下一步优先级见[Pi/Hermes 比较](pi-hermes-tool-context-comparison-20261216.md)，不以新增工具数量替代上下文精简。
