# 执行中按需规划与 Skill 选择：第二阶段实施记录

本阶段承接 [总体方案](plan-admission-execution-design-20261216.md) 和 [首阶段记录](goal-execution-implementation-results-20261216.md)。已完成可选策略下的受控工作切换及相关源码验证，尚未完成真实问数、MCP 和模型业务验收。

## 已实现的职责边界

执行模型新增 `request_work_transition`，只有两个选择：`select_skills` 提交必要的 Skill ID；`replan` 说明需要调整依赖或交接的原因。模型无需复制 Canonical revision、授权、整个 Plan 或执行契约。普通工具、SQL 和参数选择继续留在当前 Step。

Skill 选择由 Runtime 确定性编译，不调用规划模型。只有明确请求依赖图调整时才进入现有 planDraft/v2 ModelPlanner。新 Run 的 goal 策略固定可选 `workTransitions: v1`；没有该标记的历史 Run 不新增控制工具。原有策略、v1 草案读取恢复和默认配置继续保留。

Admission 仍检查目标、依赖、可用方法、来源和应用验收。当前 Round 的 final/provisional 范围来自持久 Plan，预检和最终准入使用相同范围；切换不改变当前轮次完成的含义。新叶使用新身份，已完成事实按原定义保留；切换自身不提交 StepResult、不完成目标，也不跳过独立 Assessment。

提交复用现有 Action、Plan revision、Canonical repository、Result handoff ledger 和工作产物交接记录。模型请求冻结状态基准，提交前重新核对 Run/Plan/Step、待处理用户输入、当前宿主策略、Skill 身份与包版本。出现未知外部效果时阻止结构切换；陈旧基准终止旧决策，不在旧上下文中继续执行。

已取得的成功结果按真实 Result ID、原生产者和 payload hash 交接，并核验当前叶可读性及原操作结果；不重放生产工具，不把目录或历史成功当成新授权。跨轮正式输入继续走原绑定。连续切换保留已经授权的来源 lineage。失败观察保留失败状态和计数，不取得成功输入授权；新步骤必须重新加载 Skill。

无新观察且工作图相同的重规划会被拒绝；仅归一化生成身份，不猜测不同图的语义等价性。既有持久规划调用预算、Step 执行预算、工具调用使用量和输出缩减状态继续有效。

## 消费方兼容

| 消费方／契约 | 实际处理 |
| --- | --- |
| 公共类型 | `TaskSpec`、`Planner`、执行结果与 Canonical 协议增加可选字段；原 `StepExecutionBinding/v1` 保留 |
| ModelPlanner | 按需请求可见已核验 Result 目录；目录不授予输入权限；当前轮次范围由宿主传入 |
| ToolExecutionPlugin | 提取共用执行策略检查，控制请求在准备和提交时都经过同一宿主策略；使用当前 Step 的真实 grant |
| Multi Runtime | 部署工厂仅在按需请求时选择 ModelPlanner；保留实时授权和 Skill 刷新；自定义 Planner 必须显式声明支持 |
| Data Agent | applicationPlanner 的场景、分析规则、Query Memory 准备及业务验收继续生效；新入口不经过固定初始工作生成器；旧安装内核仍保留默认路径 |
| Local／Desktop | 公共类型消费检查通过；未安装或重启，未验证完整 UI 操作流程 |
| Prompt／供应商协议 | 控制 schema 稳定，动态目录走原 Runtime augmentation；Chat Completions／Responses × 两种前缀布局检查实际编码请求体 |

为保证流式混合控制与业务动作批次在校验前没有效果，提供该控制工具的请求暂缓提前派发，待完整响应校验后执行。这可能影响工具首执行延迟；真实 Provider 的延迟与成本尚未测量。

## 实际验证

- 最终相关内核回归 **139/139**，包括 **18 项**新增切换及 HTTP 编码测试；新增测试包含 Skill、连续切换、依赖图、无进展重规划、宿主和 Skill 撤权、未知效果、陈旧状态、提交回滚、依赖重连、当前轮次预检及启动前 carry 恢复。
- Host／Local 配置／代理回归 **27/27**。使用真实部署工厂配夹具模型检查原直接路径和按需 v2 路径。
- Data Agent 候选消费回归 **12 通过、1 跳过、0 失败**；跳过项专用于旧内核拒绝显式选项的行为。
- 内核构建、Multi、Local、Desktop、Data Agent 候选声明及已安装旧内核的类型检查通过。
- SQLite 实际关闭并重开后，连续两次切换的当前叶仍可读取原查询 Result；生产者、Result 身份及唯一查询 Action 保留。
- 流式混合控制／写入批次没有业务效果，也没有遗留提前提交的 native call checkpoint。注入 Canonical 提交失败后，Plan 修订、控制 Action 和 Result handoff 一同回滚。
- 既有 v1 规划重试在 v2 宿主中恢复的测试、原来源绑定及前缀测试包含在最终回归中。

另有扩展套件失败，已对照本阶段冻结的改动前源码：恢复套件双方均为 **10/15**，相同 5 项失败；验收契约套件双方均为 **15/16**，相同 1 项失败。未将这些既有失败标为通过。具体名称和日志见验证目录。

这些测试使用夹具模型和本地持久化。HTTP 双协议检查拦截实际适配器发送体，没有调用真实 Provider；应用适配器通过也不等于业务答案验收通过。

## 证据与未验证范围

证据目录为 `verification/goal-work-transitions-20261216/`，含 `before/`、`after/`、`source-manifest.json`、`changes.patch`、`checks.json` 及各项日志。快照建立在共享的已有脏工作区上，不能当作只包含本次变更的干净发行包；本阶段没有重新打包发布。首阶段候选包不包含本阶段新增实现。

剩余边界：

1. 真实问数的语义准备→查询→答案核账、真实 MCP 上游、同模型成对对照及首次成功率／请求数／耗时／token 尚未验证。
2. 已验证 SQLite 耐久读回及新步骤启动前 carry 重建；尚未覆盖强杀进程后完整续跑、Redis 事件日志或分布式宿主的全部崩溃位置。
3. 撤权、陈旧基准、未知效果、失败回滚已有定向回归，不能宣称全部旧配置、混合版本和故障矩阵已验收。
4. Desktop 完整 UI、Report／PPT 等产物业务及真实安装部署尚未验证。未改变默认策略、未启用正文释放、未提交、推送或重标历史失败 Run。

下一步是按总体方案的问数与通用 MCP 矩阵，在隔离环境中使用真实模型和实际数据做成对验证；只有取得业务证据后再决定扩大使用范围。

后续真实验证已执行，范围与未通过项见 [真实问数与 MCP 成对验证](goal-execution-live-paired-results-20261216.md)。本记录前文保留第二阶段源码交付时的状态。
