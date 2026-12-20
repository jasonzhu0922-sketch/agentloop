# 阶段上下文精简：S1–S5 实施与验证

记录批次：20261218。依据：[实施方案](context-minimal-view-optimization-plan-20261217.md)、[S0 清单与历史基线](context-minimal-view-s0-results-20261217.md)。

**S1–S5 源码及当前消费者迁移已实施，冻结候选的本批代表场景验收通过。** 用户已确认原料采购期间按完整自然日、截至前一天计算；独立新 Run 正式完成，原失败保持失败。未安装候选、未重启或部署服务；保留已有未提交工作，没有创建提交、切换分支或重放历史 Run。此结论不等同于全量下游或生产验收。

## 1. 当前 → 目标及正式来源

| 阶段/主题 | 已实施的目标结构 | 正式来源及失效边界 |
| --- | --- | --- |
| S1 能力归属 | `RuntimeTool.capabilities` 声明操作实现；内置能力语义来自 `CAPABILITY_DEFINITIONS`；反向解析由实际已允许操作派生 | 注册操作拥有实现，能力目录拥有语义；未加载、未允许或撤权的操作不能成为候选 |
| S1 外部集成 | MCP 使用 `operationCapabilities[{toolName, capabilities}]`；Connector 从 operation 投影；source 仅保留来源身份 | 原始 discovery 操作名与来源身份保留；原生业务 schema 字段不改写；旧服务级能力字段明确拒绝 |
| S2 Execution 工具面 | 正式当前工作与已准入方法先选范围，再与 grant、激活及直接调用限制相交；请求和 dispatch 共用物化结果 | 每轮重新投影。固定方法、绑定文件的纯文件工作已应用；复合任务、未决获取和未知语义保留合法候选 |
| S3 Resolver | 工具短目录从操作 description 派生，只保留判断适用性需要的元数据；库存范围与可用状态保留，删除 source/operation 两层能力说明的重复 | 不发送调用 schema 或正文证据；已配置不等于已授权。必需方法只可来自当前用户、接受的 HIL 或选定先前目标的已核验要求 |
| S3 当前目标 | Resolver 输出完整当前目标与有效约束；Runtime 不再用旧目标覆盖、或把旧约束文本追加回当前解释 | 原始用户输入、更正顺序及 HIL 保留。未变的正式方法、来源和时间绑定单独继承，不按城市、日期等业务关键词替换 |
| S3 Execution | 保留当前工作、交付要求和关键精确输入；删除下游步骤完整契约的重复载体 | 当前标准、来源/版本/范围、必需读取及交付许可保持；后续阶段仅提供必要交接摘要 |
| S3 Recovery | 从同一 Plan/Action 派生进展和效果视图；不再直塞完整 previousPlan/actions，不携带旧叶标准作为新义务 | 结果身份、历史来源约束、失败及未知效果保持；Action 不按年龄或最近 80 条裁切；恢复读取不重放生产者 |
| S3 Assessment/Planner | 验收只接收相关要求、候选、证据与必要描述库存；普通执行验收不再常驻能力/Skill 全目录。独立 Planner 保留能力摘要与控制契约 | Assessment 的证据 reader 独立受控，未开放执行工具全集。普通工作没有新增前置规划轮次 |
| S4 模型契约 | 删除 `catalogSummary` 平行摘要；用途和边界在 description，command/read/write/patch/Result 的参数规则进入字段 schema | Resolver 短目录与完整调用定义同源；HIL、Result selector、Skill 选择和候选交付保留真实选择。MCP 原生业务字段不改 |
| S4 确定性绑定 | Recovery 动作 ID/revision 由当前可信调用绑定，模型不再提交；原生 Skill 所需操作 capability 由正式 Skill 要求绑定 | 新 `requiredToolCapabilities` 是依赖要求，不定义实现或授予权限；撤掉实现后 Admission 失败，不退回整个 Run 目录 |
| S5 精确共享 | 复用 `stage-context-sharing`、`encodeSelectedContext` 和 ContextAssembler 类型化合并根；当前 criterion 直接可见，evaluationContract 的相同副本使用同根引用 | 仅字节相等且整体编码更小时共享；保留各来源身份、版本、scope/selection、权限和 lineage；不新增正文释放或默认布局切换 |

实现入口包括 [execution-tool-scope.ts](../packages/agentloop/src/runtime/execution-tool-scope.ts)、[tool-catalog-view.ts](../packages/agentloop/src/tools/tool-catalog-view.ts)、[execution-context-policy.ts](../packages/agentloop/src/runtime/execution-context-policy.ts)、[user-authority.ts](../packages/agentloop/src/runtime/user-authority.ts)、[recovery-planning.ts](../packages/agentloop/src/runtime/recovery-planning.ts) 与 [RuntimeActionRepository](../packages/agentloop/src/runtime/runtime-action-repository.ts)。

## 2. 迁移和真实消费路径

- 已删除 `CAPABILITY_TOOL_BINDINGS`、`planningCapabilitiesFromToolNames`、source 级归属、按外部工具名字猜能力及 `ToolSourceCapability` 旧导出。当前操作使用 `ToolCapability`；文件生产通过注册声明和证据种类判断。
- 已同步 Kernel、Planner/Admission、Recovery、Connector、Local 配置、Multi API/UI、快照及示例。旧 MCP 配置普通读取明确报告需要迁移；唯一显式迁移负责转换，不保留双读/双写。
- 已实际迁移文件 MCP 配置、平台加密配置 revision 10→11（4 个服务）和两个 Local SQLite 库的 3 条 policy；凭据保存状态保持，有私有备份及 CAS/事务验证。只改配置，不删除 Run 事实或重放其效果。
- 文件配置高德源为 `amap-maps`，实际 discovery 为 15 个操作，后续路线使用这个来源。平台高德单独探测未取得可用证明，**文件源成功不能证明平台连接当前可用**。
- Data Agent 将 data-analysis 的脚本接口替换为原生 MCP 时，现在声明其 `semantic_retrieval` 操作依赖。Runtime 从真实注册解析，因此恢复图选择该 Skill 时也能得到相应原生操作，不要求模型再报一遍工具名字。变更为 [data-agent/src/agent.ts](/Users/zhujun/coding/data-agent/src/agent.ts)，没有改 SQL 业务字段、指标、期间、语义库或已有业务数据。
- 自然日补验进一步修正 Data Agent 的执行前拒绝回执：[data_access.py](/Users/zhujun/coding/data-agent/skills/data-analysis/scripts/data_access.py) 为绑定、参数和策略拒绝保留 `execution_state=not_started`；[原生 MCP 服务](/Users/zhujun/coding/data-agent/src/mcp/semantic-retrieval/service.ts) 将已证明的执行前状态投影到既有 Runtime executionReceipt，准备阶段拒绝同样保持该边界。缺失回执仍未知；未改变 replaySafe、grant、模型 schema、业务 SQL 规则或全局期间默认值。激活时应同时带上这些消费方变更，单独安装内核包不包含它们。
- `SkillDeclaration.workflow.requiredToolCapabilities`、Skill metadata、声明读写及前端表单 schema 同步；默认无依赖的已有声明保持其原义。该字段与操作归属不同，不是另一张 capability→tool 实现表。

相关一次性迁移入口为 Kernel 和 Local 的 `scripts/migrate-*-operation-capabilities.mjs`；绑定清单见 [operation-bindings.json](../verification/context-minimal-view-s1-20261217/operation-bindings.json)。运行实例没有统一升级；源码/持久化迁移与已运行进程不是同一个事实，候选激活时必须同时切换相关消费者，不能用旧 UI 重新保存新形状。

## 3. 实模发现并修复的问题

1. 固定方法筛选隐藏了动态 Skill action。已按可信 `executionDelegate` 保留其已准入后端；不按 action 名字猜能力。
2. Resolver 把合并归为 `create_artifact` 时，地图工具未被排除。已按正式输入、文件交付面和独立证据需求处理；复合任务及用户指定来源仍保留。无可选可见目录时，Resolver schema 不再提供 `bound_visible_sources` 非法选项。
3. 路线答案虽变成武汉/乌鲁木齐，正式 `effectiveGoal` 却被 Runtime 改回杭州，并累积冲突的旧终点。已去掉文本目标/约束的隐式覆盖和追加；复验正式状态、源调用与答案一致。
4. 原生 Skill 的恢复步骤缺少后端依赖，工具不可用。已在正式 Skill 要求中声明并绑定操作 capability，缺失实现明确失败；没有回退到脚本或全目录。
5. 未知效果实模曾实际执行同一 unsafe 操作两次。现由 **Action 持久化准入**检查同一底层操作的既有未知效果，跨新 tool-call ID、Step、Plan、接口别名及仓库重开均不能恢复重放许可。正式 replayPolicy 为 safe 的观察仍可用于核对；read/pure 标签不能覆盖 unsafe 策略。中间复验虽阻止后端重放，模型仍尝试两次；进一步将未知效果检查移到候选验收入口，避免“缺少成功方法回执”的反馈诱发重试。最终实模只调用、执行 1 次，效果保留 `unknown`，答复明确失败及未知状态，Run 未被标为完成。

构建恢复回归的旧 fixture 同样把可修复构建失败写成无效果边界的异常；现改为已退出且工作区效果完整观测的失败回执。保留 10 轮停滞、单次正式 Gap/Recovery 和替代构建交付断言；真正的后效果响应丢失另由持久化 Action 回归及实模验证，未放宽未知效果规则。

自然日首个补验 Run `7569d837-6e27-49a7-a116-ffe19d16ebf2` 的正式期间已正确，但 SQL 在字段校验阶段被拒绝后缺少执行前回执，被记成未知，随后修正受阻。已在生产者边界补齐事实，并由 Native MCP→Action 回归验证拒绝可修正、响应丢失仍未知且阻止重放。该失败保留；第二个独立新 Run `915ce6e6-f8c9-48db-a155-e3660e154592` 正式完成。

上述失败日志和隔离库保留在本任务验证目录的私有区；未把失败的样本改成完成，也没有重放原历史 Run。

## 4. 验证结果

### 源码、候选和消费方

| 验证 | 结果 |
| --- | --- |
| 单元套件 | 632 通过，0 失败 |
| 内核套件 | 1315 通过，2 跳过，0 失败 |
| 最终编译候选的 Local/Multi/Connector 消费回归 | 36 通过；包含 MCP 迁移/重开、模型配置重开、Chat/Responses 代理实际发送体及 XLSX 附件链路 |
| 最终候选的 Data Agent 消费回归 | 20 通过；问数入口、恢复适配、能力准入及布局 |
| 自然日补验后的 Data Agent MCP 消费回归 | 57 通过；Native MCP/Action 失败边界、完整结果导航、生命周期及供应商发送；核心消费 20 项重跑通过 |
| Data Agent Gateway | 34 通过；覆盖真实参数绑定器及策略在业务连接打开前拒绝；类型检查通过 |
| 类型/构建 | Kernel 构建；Local、Desktop、Multi、Connector、Data Agent 类型检查通过。Multi 用同版本隔离工作区，未用旧 dist 掩盖私有类型冲突 |
| 结构 | 同源归属、未知语义保守保留、撤权相交、受控读取、直接精确 criterion、同根引用、失败责任及未知效果持久化回归通过 |

日志、[源码指纹](../verification/context-minimal-view-s1-s5-20261218/source-hashes.json)、[候选校验](../verification/context-minimal-view-s1-s5-20261218/candidate-package.json)均已归档。候选为 [zhujun-agentloop-0.1.0-context-minimal-015bf02c952a.tgz](../verification/context-minimal-view-s1-s5-20261218/zhujun-agentloop-0.1.0-context-minimal-015bf02c952a.tgz)，12,516,167 字节，569 个归档文件逐一与构建核对；这是共享未提交工作区构建，包含此前及并行改动，不是仅含 S1–S5 的隔离提交。最终编译候选的关键契约回归另有 67 项通过；这不是已安装/已重启证明。

自然日补验沿用上述冻结候选。期间共享工作区的 7 个内核文件已偏离该构建指纹；没有覆盖或重打包含这些后续改动的包。新增 Data Agent 消费方与 Skill 的指纹、期间决定和隔离配置见 [calendar-receipt-experiment.json](../verification/context-minimal-view-s1-s5-20261218/calendar-receipt-experiment.json)，构建与当前源码差异另列于补验 manifest；新结论只针对已验证的冻结组合。测试 loader 同时将 Data Agent 的直接内部 dist 导入指向该候选，避免混用旧安装。

### 真实模型与独立交付核对

| 场景 | 结果及边界 |
| --- | --- |
| 原始两 PDF | 两组均正式完成、下载并交付；14＋6＝20 页。页序、内容流、尺寸一致；独立 `pdftoppm` 对全部页面渲染，逐页像素与原件顺序一致且有可见内容 |
| 上海→杭州→武汉→乌鲁木齐 | 3 个新 Run 在同一隔离会话完成。正式当前目标和约束不带旧终点，真实高德参数/回执及答案里程、时长一致；15 次模型调用，包含 1 次 Resolver 关系修正 |
| Data Agent demo 销售额 | 正式完成；结果 30,222,658.56 元，完整查询数据、2025 年上海本地期间和两张来源身份与答案一致。demo 是测试业务数据，不宣称企业生产验收 |
| Data Agent group 实际问题 | 正式完成；2025-01-02 乐从有效厂家产品价格观测 733 条。核对实际完整数据集、正式期间、两个真实来源及正式交付；12 次调用，包含查询修正，非一次 SQL 即成功 |
| Skill 生命周期 | 当前精确 alpha 标记交付；关闭并重开服务/库、更新包后 beta 标记交付，版本 hash 不同。移除包后明确 `CAPABILITY_UNAVAILABLE`，未调用执行工具 |
| 未知效果 | 私有测试效果先写入后模拟响应丢失，最终实模只调用、执行 1 次，保留未知 Action；答复明确失败及未知状态。持久化准入回归另覆盖阻止跨 Plan/别名/重开的重放。该 Run 失败是预期安全边界，不计为业务成功 |
| 原始原料采购失败样本 | **未通过**。21 次模型调用后 failed / `STEP_NOT_COMPLETED`；无分类金额结果。原始时刻区间与 DATE 粒度不匹配，未放宽期间校验，也未安装/发布试验 |
| 用户确认自然日后的原料采购补验 | **正式完成并独立核对通过**。2025-12-15 至 2026-12-14，5 类原料总金额 6,684,200.88 元；分类/金额逐项匹配完整数据、正式期间、4 个来源及交付。12 次模型调用，含 SQL 字段和准备字段修正，非首次 SQL 成功 |

独立结果见 [delivery-verification.json](../verification/context-minimal-view-s1-s5-20261218/delivery-verification.json)。原料样本冻结原 Run 参考时刻 `2026-12-15T14:16:36.318Z`（上海 22:16:36）；原失败采用精确时刻区间，保留原状态。用户于 2026-12-18 明确选择完整自然日、截至前一天，故新 Run 采用上海本地 `[2025-12-15, 2026-12-15)`，即 UTC `[2025-12-14T16:00:00.000Z, 2026-12-14T16:00:00.000Z)`。独立核对正式 scope、DATE 编码、SQL 参数、源文件 SHA、完整 5 行和最终答复。金额采用数据库已确认的原料采购金额定义：仅已收货订单，SUM(quantity × unit_price)，单位人民币元；三条 many_one 关联保持明细粒度。demo 是合成业务数据，不是企业生产验收。

| 原料类别 | 采购金额（元） |
| --- | ---: |
| 电子元件 | 1,651,417.16 |
| 线缆 | 1,503,688.72 |
| 包装材料 | 1,307,905.20 |
| 塑胶材料 | 1,175,394.04 |
| 金属材料 | 1,045,795.76 |

## 5. 请求组成、成本与观测边界

PDF 使用相同输入文件、当前模型配置与 15 个真实地图操作。全目录是测试进程的筛选消融，不是产品新增开关；其余采用当前实现。样本间模型选择仍有差异，不能据一次对照推断普遍收益。

| PDF 指标 | 全目录消融 | 收敛版本 |
| --- | ---: | ---: |
| 完成请求 | 9 | 8 |
| Execution 工具数 | 35→36 | 20→21 |
| Execution 首次实际编码 tools 字符 | 36,937 | 30,706 |
| 总输入 Token（含缓存） | 232,822 | 184,644 |
| 未缓存输入 Token | 189,814 | 119,108 |
| 输出 Token | 2,341 | 1,814 |
| 独立 20 页交付核对 | 通过 | 通过 |

此样本总输入减少 20.7%；全目录组多一次失败命令修正，故总差额包含工具面、模型路线及修正差异。Resolver schema 的字段说明在两个采样进程间有小幅完善，也不把这组数据称为完全冻结版本的因果对照。路线修正后正式状态正确，但调用由先前问题样本的 14 次变成 15 次；没有声称所有场景更快或更省。

所选 9 组场景共 134 个完成请求，134 个有最终 SDK 编码核对及本地阶段字段测量，包含原失败、自然日首个失败和最后成功，详见 [actual-composition.json](../verification/context-minimal-view-s1-s5-20261218/actual-composition.json)。原料成功样本为 12 次调用、61,939 ms、输入 603,293 / 输出 3,202 / 未缓存输入 307,229 Token；与原失败的业务期间及消费方回执不同，不能据此作同条件成本收益推断。这些数据区分 schema、Runtime、历史及实际 wire 组成；字段装配测量是非加和子项，不证明业务相关性或供应商完整接收每个来源范围。真实 PDF 走 Chat；Responses 的角色、内容、工具和代理边界由 SDK/HTTP 回归验证，没有把模拟供应商响应写成真实 Responses 业务验收。

真实 route 进程观测 CPU 为 user 1,609,794 / system 116,703 微秒，覆盖该隔离进程的三个 Run，未测远端服务 CPU。PDF 本地库为全目录 1,511,424 / 收敛 1,404,928 字节，Workspace 为 5,150,924 / 5,115,295 字节；它们含该样本的正式记录及产物，不是独立正文释放收益。其余样本记录库/Workspace 字节已归档；没有据年龄、未引用或缓存删除正文。费用账单、全部场景的装配 CPU 对照和远端存储开销仍未验证。

## 6. 当前交付门槛

源码改造、候选构建、当前消费者迁移和上述回归完成；PDF、路线、普通问数、用户确认自然日的原料补验及 Skill/未知效果边界均有实模和独立核对证据。本批代表场景门槛为 **`REPRESENTATIVE_BUSINESS_VERIFICATION_PASSED`**。原失败 Run 不改为完成，未取得全量下游或生产验收，也没有依据这一批样本宣称普遍成本收益。

正式部署还需统一激活已迁移的相关消费者，并分别记录安装、重启及部署后关键用户流程。本批未执行安装或服务重启。Desktop 真实 UI、平台高德当前连接、部署后已有 Run 重开以及全量下游应用仍未取得本批业务验证；共享工作区后续内核改动也不在本次冻结候选验收范围内。
