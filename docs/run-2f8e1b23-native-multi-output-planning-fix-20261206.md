# Run 2f8e1b23：原生文件转换的多输出规划误拒绝

日期：2026-12-06。

## 结论

请求“把合并好的文件平均拆成三份”在规划准入阶段失败。首个错误边界位于内核 `assertInitialOutcomePlanShape`：它把“一次原生文件转换由一个主构建步骤负责”误约束成计划只能标记为 `single_leaf` 或 `recovery_patch`。三个输出对应 `multi_deliverable`，即使实际只有一个步骤也被拒绝。

该 Run 已选中 PDF Skill，允许执行工作区命令，不能归因为 Skill 未绑定或危险工具被过滤。

## 原始证据

Run：`2f8e1b23-cf52-449b-9911-ecd3bc38a7f3`；模型：`qwen3.8-flash`。
输入是前一轮生成的 `merged-pdf/合并文档.pdf`，共 4 页，三个规范目标是 `split-part-1`、`split-part-2`、`split-part-3`。

| 事件序号 | 计划形状 | 实际步骤 | 判断 |
| --- | --- | --- | --- |
| 71 | multi_deliverable | PDF producer + 无目标的交付说明尾步骤 | 两步越过原生转换所有权边界，拒绝合理 |
| 87 | multi_deliverable | 一个 PDF producer，绑定 PDF Skill 和全部三个目标 | 原内核仅因 shape 标签误拒绝 |
| 148 | multi_deliverable | 一个 PDF producer，绑定全部三个目标 | 自动恢复后再次发生相同误拒绝 |
| 165 | multi_deliverable | PDF producer + 页数检查 fact_acquisition | 不必要拆步，仍应拒绝 |

原错误提示只要求一个主构建步骤，没有明确指出已满足一步要求的提议仍被 shape 限制拒绝，后续重试因而没有可靠的修正方向。

原始事件、规范状态、规划恢复上下文与冻结重放脚本保存在本地 `outputs/run-2f8e1b23-planning-20261206/`；其中包含私有上下文，不作为公开提交材料。

## 修复

- 原生转换仍必须由一个步骤负责来源检查、原生格式操作、全部输出、校验及交付说明。
- 在当前目标范围的工作区预期文件数大于一时，接受单步骤的 `multi_deliverable`。文件数依据结构化目标的 `expectedCount`，兼容多个目标与一个目标预期多个文件。
- 保留既有 `single_leaf`、`recovery_patch` 与恢复步骤角色；准入继续限制非恢复计划的 repair 角色。
- 规划工具 schema 同步表达单步骤、无依赖、允许的 shape 与角色；静态指令明确输出文件数不等于步骤数。
- 边界错误提供实际 shape、步骤数、允许形状及规范目标 ID，要求保留全部输出并删除无关尾步骤。
- 原生 Skill 绑定、目标覆盖、产物证据与最终交付要求继续生效。没有硬编码 PDF 页数或生成三个文件的执行逻辑。

## 影响范围与兼容性

修改集中于内核 `ModelPlanner` 的规划指令、工具 schema、边界判断及修复提示。Multi Runtime 的 `createAgentRuntime` 默认构造此 Planner；`RunService` 默认规划路径，以及通过 Local Runtime 使用它的 Desktop 和下游应用，均会消费此行为。

未变更公共 API、导出类型、工具名称、持久化 schema、事件协议或产物交付协议。现有单文件与恢复形状保持支持；旧 Run 数据无需迁移。仅原生转换任务的规划 schema 变得更贴近既有准入边界，目标覆盖仍由正式准入校验。

静态规划提示与工具 schema 变更会使对应供应商前缀失效一次；没有改变 Prompt 布局默认值、角色或动态分段策略。已运行两种前缀布局、实际代理发送与本地设置重开回归；没有据此声称真实供应商缓存收益。

## 验证结果

- `npm run build:kernel`：通过。
- 内核相关测试：85/85 通过，包括原生 Skill 选择、上传及前轮文件转换、多目标及 grouped expectedCount、旧 single_leaf/recovery_patch、漏目标拒绝、来源约束、产物准入、stable/history prefix 契约。
- 消费路径测试：28/28 通过，包括 Multi Runtime 工作区工具与文件交付、Prompt 代理、Local Runtime 模型设置及重开。首次受限运行因回环 HTTP 监听被沙箱拒绝，经允许本地监听后通过。
- Multi Runtime、Local Runtime、Desktop 类型检查：通过。
- 冻结原始提议重放：按 seq71、seq87 原样输入实际 Planner 与正式 Admission；第一个两步骤提议被拒绝，第二个单步骤三输出提议被接受，PDF Skill 与三个原始目标均保留。
- 应用执行回归：通过真实 `createAgentRuntime` 创建四行文件，再从同一会话前轮文件生成三份连续的 2/1/1 行文件。读取文件验证内容无遗漏且顺序不变，三个输出均进入产物目录，并出现 `terminal.delivery_committed`。模型响应固定在本地，不调用外部服务。

## 验证边界

上述执行回归验证通用文件转换与三目标交付链路，不是原 PDF 的真实 Qwen 端到端验收。Data Agent、Report Agent、HR Agent 未在本次安装或运行新内核，不能宣称这些应用整体兼容已验收。

当前服务未重启，原失败 Run 未被改写或重新执行。已构建的内核需由后续服务启动加载。

真实 Qwen 重放被自动审批拒绝，理由是会向外部模型发送原 Run 的私有历史与工作集，而诊断请求尚未明确授权该数据发送。没有绕过此限制；如需真实重放，应先取得用户对该数据发送的明确许可。
