# 从 Run 83f79338 看工具可达性与动态展示

2026-12-18 · 前半部分保留改造前的现场和设计对照。最新状态见[实施与部署复核](#实施与部署复核)。依据[标准执行范式](standard-execution-paradigm-20261218.md)和[上下文与工具契约结构范式](context-and-tool-contract-paradigm-20261216.md)。

## 建议确立的约束

**Runtime 掌握完整的能力供给与授权边界，模型按当前决策获得最小充分的工具定义。每次正式结果提交后，当前必要动作必须可执行、有明确合法的准备或切换路径，或被明确报告为阻塞。** 预算、类别和相关度排序不能让必要动作无声消失。尚未确定的方法也要保留发现路径，不要求模型第一次规划就预知所有后续工具。

完整性针对可实现的业务动作。例如两种同等有效的读取方法可择一，发起查询和读取其分块有先后条件，不能任选其一。不要以授权工具总数、展示比例或命中历史调用数代替验证。

## 真实失败链路

Multi Runtime 内置 Report Agent，Run `83f79338-47be-4ae6-8ec4-1460ec96a899`，宝武 DeepSeek-V4-flash-GC。任务要求生成宝钢股份 2026 年 9 月预付账款超期提示报告，单份 DOCX。事件编号为归档 seq。

| 证据 | 已核实事实 | 判断边界 |
|---|---|---|
| #2、#29、#51、#53、#328、#540 | 初始范围较小。选 Skill 后和两次重规划均含 `authorized_tool_use`。22 次执行策略中 21 次全目录，含网页等工具。MCP 只有帐套查询 | Report Data 在发现快照就缺失，无法归因于本次动态裁剪。恢复中的固定方法 binding 与 PlanDraft 版本分开判断 |
| #107、#109、#112 | 得到账套候选 1001，通用 source_summary 满足，随后指向制作文件 | 账套只能帮助绑定主体。财务明细仍缺失，未进入最终语义验收 |
| #134、#138 | 准备程序退出成功，正式结果指明 calls_required，需 YFZK_RPT02、YFZK_RPT01，下一决策已提供两项需求 | 关键依赖已出现。该状态只代表已知道要取什么 |
| #159、#185、#209、#263 | 把账套 Result 物化，准备程序仍缺财务数据。两次同路径冲突均为 not_started，诊断建议的 overwrite 参数不在工具 schema 内 | 重新写文件无法填补业务来源。应保留原回执，按实际动作效果和可用参数诊断 |
| #314、#526、#652、#672 | 三次进入恢复，两次重规划。共八次返回 calls_required，零财务查询，零生成，最终 STEP_NOT_COMPLETED | 最后的 Assessment repair 字样不能解释最早的缺口。没有候选成品或语义验收 |

26 次模型请求，输入合计 1,029,432 Token。#134 之后 21 次、914,075 Token，占 88.8%。按 model.request.completed 的 usage.inputTokens 汇总，含缓存。这个比例只说明成本发生的位置，不能推算能节省同等 Token。完整交付仍需要取数、生成、核验。

管理配置已启用且绑定两个 MCP。用实际 Host 配置做初始化和 tools/list，8799 返回一个工具，8800 连接被拒。归档证明开跑时缺操作，当前探测证明检查时不可达，无法确认当时进程退出的原因。两项管理配置的 operationCapabilities 均为空。参见 [MCP 加载](../packages/agentloop/src/mcp/mcp-loader.ts#L155)、[Host 启动](../apps/agentloop-multi-runtime/src/runtime-host/main.ts#L216)、[集成绑定](../apps/agentloop-multi-runtime/src/runtime-host/service/router-integrations.ts#L51)。启动告警可与 Host ready 并存，ready 不能代表每个 Skill 就绪。

## 反事实对照

使用本地已编译内核、预付 Skill、同一单文件目标、内建工具和合成 MCP，调用 compilePlanDraft、admitPlan、executionToolScope。仅改变声明与供给，不执行财务查询。对照目录比真实 Host 小。固定方法与 at_dispatch 均用 v2 草案。

| 条件 | 实测 |
|---|---|
| 当前 Skill，财务 MCP 缺失 / 齐全 | 均准入全目录，分别 12 / 14 项。全量只能展开已存在的工具 |
| Skill 要求示例中的 report_data.read 和物化能力，服务缺失 / 操作已注册但没有映射 | 均为 PLAN_NOT_ADMITTED，unknown capability 无法区分两类根因 |
| 示例将 call、read 声明为同一能力，仅保留 read | 仍准入，无法发起取数。两者有条件依赖 |
| 两项都有，账套查询无映射 | 固定方法保留未声明工具，at_dispatch 排除账套查询。相同供给下可见性不同 |
| 分开声明账套、发起查询，另要求物化，at_dispatch | 仅有 read 时正确拒绝。完整时准入已解析 materialize_result_json，执行却以 source_kind_outside_current_work 排除。独立声明的分块操作也需要按回执触发 |
| 同一 Step 无文件输入，补入普通成功 MCP JSON 回执 / 再补已有物化文件回执 | workspaceInputs 分别为 0 / 1，物化工具分别不可见 / 可见。首份物化文件可能无法启动 |

最后一项用合成回执调用真实 workspaceInputs 和 executionToolScope。见[能力声明](../packages/agentloop/src/planning/capability-catalog.ts#L97)、[输入识别](../packages/agentloop/src/runtime/workspace-inputs.ts#L39)、[执行范围](../packages/agentloop/src/runtime/execution-tool-scope.ts#L57)。物化消费获授权 Result，产出工作区文件。用输出文件作为输入前提会产生循环。保留工作区回执校验，不能把任意 MCP JSON 当作已存在的文件。该风险由对照复现，原 Run #159 曾成功调用物化。

## 分层落地

| 正式拥有者 → 消费者 | 现有问题与目标 |
|---|---|
| 平台集成配置、发现回执 → Runtime | 区分未发现、映射缺失、权限不足、工作范围外与本轮未展示。保留发现失败原因并限定影响到依赖它的工作，不阻断无关任务。对模型仅提供允许披露的原因和可行选择 |
| RuntimeTool、Skill → 解析、规划、Admission | 按工具注册一次操作语义，派生授权内短目录。Skill 声明方法必需项与条件，复用同一映射。方法确定时核对可预知的硬依赖，有替代方法时交给模型选择。取消 runtime_tool_use 自动推导全目录的语义前，先迁移所有相关生产者和消费者 |
| 当前工作、授权、正式 Result → Execution | 优先核对已选方法必要操作与输入。已满足前提的必要能力在当轮必须有合法实现。候选方法再按相关性收敛。只有 Runtime 能确定的绑定继续走正式 Action 准入与 Result 提交。模型需决策的动作提供完整 schema，按实际发送体复核，调度时重验授权 |
| 未决方法 → 工作切换 | 在现有授权内提供相关能力短摘要，模型可选择另一方法。当前范围内重算展示，越出工作范围走既有 work.transition 的选 Skill 或重规划，新增权限须走授权流程。现有切换并不支持任意按名称取工具。不能让模型猜隐藏工具名，或拿旧目录调用已撤权操作 |
| 正式结果、效果回执 → 下一决策、Recovery、Assessment | 已授权且准入成功却漏投影，由 Runtime 在发送前修正或报内部契约错误。缺服务、缺声明、撤权各回对应拥有者。没有新增供给、可用替代路径或可修正决定时直接报告缺口。未知效果不重放。成功执行、来源充分、文件生成与验收分别核对 |

对于无法提前枚举的任务，允许在当前授权内按需发现其他方法。发现入口必须独立于被筛掉的具体 schema。只在存在真实选择时提供短目录或切换机会。若预算不足以提供一次有效决策，分阶段准备或明确指出容量缺口。不要再建工具目录、授权表或进度账本，也不要用扩大 grant、固定 top-K 或给每轮附加全目录来修正缺失。

## Report 适配顺序与验收

1. 恢复独立 Report Data MCP 并重新发现。当前 Host 需重载相关实例，检查原生 call 和 read 以及账套查询。只恢复服务能解除本次供给阻塞，尚未解决契约问题。
2. 在 Multi 的实际管理配置分开声明账套、发起取数和读取分块。逐一迁移四个 Report Skill 和[规划上下文](../apps/agentloop-multi-runtime/agents/report-agent/src/report-planning-context.ts#L68)。主体未确定才查账套，确需分块才补读，同一授权来源和版本。核心不识别报告名、报表代码或 stderr/stdout 文本。
3. Report 适配器校验受信 Skill 的结构化准备结果、操作白名单和参数，绑定已授权来源。以正式 Action 提交每个取数动作，只将匹配业务请求的完整 Result 交给物化。分块按范围和哈希核对，部分失败按 Skill 既有失败契约处理。不得直接执行任意输出中的工具名。Runtime 负责身份、授权、版本、范围和效果，业务充分性由 Report 契约与验收负责。参考[现有验证脚本](../apps/agentloop-multi-runtime/scripts/verify-report-data-mcp.ts#L96)中已具备的确定性衔接。
4. 内核统一初次执行、工作切换和恢复的必要能力覆盖核对，纠正 Result 输入与文件产出关系。先检查现有调用方、声明覆盖和缺失诊断，再同步移除[隐式全目录](../packages/agentloop/src/planning/admission.ts#L1251)。前述适配与内核核对需一起验证后才能切换。
5. 回归覆盖缺服务、无映射、只剩 read、同 Step 首次物化、分块、撤权、替代方法、未知效果与恢复，核对 Chat 和 Responses 最终工具集合。再用相同模型、新 Run 检查账套和期间、两项业务来源、无重复取数、单 DOCX 内容及正式交付。比较首次有效决策、错误修正、总请求、时长、总 Token 和缓存覆盖率。

改造前的本地 verify-report-data-mcp 脚本通过，使用模拟 MCP 和真实 Runtime 工具、物化及沙箱。五组相关测试 14 通过、2 失败、1 跳过。Chat 和 Responses 规划测试均在文件生产工具准入失败，夹具缺少能力声明，需按当前契约补齐后继续验证。未改生产配置、重启服务、重放失败 Run 或完成真实业务验收。

## 实施与部署复核

2026-12-18，本地 Multi Runtime 已重建和重启。原 Run 的失败记录保留，未重放。

### 从声明到下一次决策

| 阶段 | 变更与边界 |
|---|---|
| 发现与规划 | Host 分开报告服务不可达、操作没有映射、映射的操作未发现。管理配置 revision 11 → 12，仅更新两个服务的操作映射。账套、发起查询和分块读取分别对应 `company_accounts.lookup`、`report_data.call`、`report_data.read`。服务地址、凭据与授权未变。 |
| 方法准入 | Skill 在同一份 workflow 中声明必需和可选能力。`runtime_tool_use` 不再隐式引入 `authorized_tool_use`。显式全目录仍有原有语义。预付、禁入和企业查询要求发起查询和 Result 物化，分块按需使用。两个财务 Skill 可选账套。HR 的本地字典和已有 Markdown 渲染不依赖远程查询。 |
| 范围与执行 | 当前工作优先保留准入解析的操作，可选项受供给、来源和现授权约束。物化读取 `runtime_result`，不再要求预先存在输出文件。调用时仍须验证 Result 和写入路径。路径冲突不再建议无效的 overwrite 参数。 |
| 正式结果与下一决策 | [Report 适配器](../apps/agentloop-multi-runtime/agents/report-agent/src/report-continuation.mjs)仅处理受信包的指定准备动作，校验结构化请求，将原参数绑定至单一获准的 MCP 来源。缺操作、来源歧义或非法请求显式阻塞。已提交的后继建议优先于通用制作提示。超过 16 项或 16,000 字符的合法批次只提示 pending，完整请求保存在正式结果，不发送截断动作。建议不会自行执行，模型选择后仍走 Action 准入和 Result 提交。 |
| 评估 | 同一候选被拒后，评估自身改变派生进展，曾触发重复模型请求。复用签名排除这份派生进展，保留正式证据、决策、待处理问题与用户权威。回归同时核对一次调用和原拒绝结论复用。 |

### 部署与验证

- 最终启动包为 `local-latest-20261218072657750-32110`。重启前核实无运行中或排队任务。两次重载时，旧 general-01 都因历史已失败 Run `96af0695` 遗留的开放 HIL 和未消费 checkpoint 无法正常退出。再次核对空闲及进程身份后强制终止该旧进程，未清理历史状态。该记录的后续清理见下文。
- Router、Web 和四个 Host 的 HTTP 检查均为 200。report-06、report-07 各加载两个 MCP，零跳过。使用实际绑定复核 8799 的账套操作及 8800 的查询和分块操作。两个 General Host 均报告同一 `baowu-ask` 的 6 项操作未映射，首次部署时未修改该服务，后续处理见下文。
- 用已构建内核、部署包哈希核对过的预付 Skill、真实 MCP 目录及本地构造的 v2 单报告任务对照。动态选择保留 9/16 项，固定方法保留 7/16 项。两者均保留账套、发起查询、分块读取和物化，排除网页搜索。移除查询或清空映射均拒绝准入，仅移除可选账套操作仍可准入。数字为本地投影计数，不能用来推算供应商 Token 降幅。
- [隔离链路验证](../apps/agentloop-multi-runtime/scripts/verify-report-data-mcp.ts)使用打包后的命名动作、沙箱、原生 MCP 和正式 Action/Result，业务上游为模拟。预付查询 2 次生成 1 份，禁入查询 4 次生成 3 份，企业查询 3 次，HR 返回 1 行并生成 HTML。撤权后上游调用为零。
- 内核全套 2,656 通过、8 跳过、0 失败。Multi 定向 35 通过、1 跳过。Local 模型设置 17 通过。内核与 Multi 构建、Desktop 和 Local Runtime 类型检查通过。

本次覆盖已声明方法的可达性、依赖缺失和正式回执承接。未增加任意隐藏工具名展开入口，未实现自动串行取数与物化。未安装到 data-agent，未用真实财务数据或宝武 DeepSeek 新 Run 复验业务交付，真实首次决策、耗时、Token 与缓存收益尚无对照数据。

### 后续清理与宝武问数映射

2026-12-18，按用户指示核对 `96af0695`。该失败任务独占一个会话，无子任务、附件、未决动作或 Router 派单。通过 RunRepository 删除该会话，按相同 Run 和派单标识清理孤立记录。重启后核对 Run、HIL、checkpoint、恢复、执行器和派单记录均为零，保留标准删除标记。general-01 正常退出，本次未强制停止进程。

本地集成配置 revision 12 → 13，仅更新 `baowu-ask` 的 operationCapabilities。六个操作沿用同名能力 ID。`nl2sql.ask` 发起查询，`get_capabilities`、`get_run`、`get_result`、`get_file` 分别负责授权目录、进度、分页和附件，`cancel_run` 单独归入运行控制。按单独选择 ask 的动态范围投影，前五项可见，取消操作不随查询带出。若显式选择整个来源，仍适用既有来源范围规则。映射不改变工具效果判定，实测规划视图将六项均按 external_write 处理，未将任何操作手动降级为只读。

等待在途任务结束并核实空闲后重启。Router、Web、四个 Host 均返回 200，每个 Host 加载两个 MCP，零跳过，无未映射告警。验证仅使用真实工具发现、配置回读与本地范围投影，未发起业务查询或取消。
