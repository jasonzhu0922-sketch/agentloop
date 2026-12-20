# 轻量 Plan 与局部决策解耦：实施及验收记录（2026-12-14）

## 结果

运行时现已支持把可修复的局部时间格式错误保留为带原文、提案和字段诊断的 pending obligation，使最小 Plan 首轮准入；不把未确认时间解释为无约束。正式时间采用仍由授权控制、冻结 Runtime 时钟、Canonical CAS 和 SQL 时间覆盖门负责。独立定位的错误传播也已修复：AgentLoop 向下一次模型动作传递有界字段诊断。

data-agent 沿已选的语义定义时间角色和唯一正式期间格式派生 `time_bindings`，并在 context ID 冻结前写入上下文。歧义、缺失角色或未证实精度保持未决，不添加业务关键词规则、默认字段或额外模型参数。准备结果现在把 `time_binding_derivation.unresolved` 明确投影进 `sql_basis`；system 只保留稳定职责约束：程序唯一可推导的绑定由服务器恢复，模型只处理有依据的业务选择及明确缺口。

改动没有增加用户填写步骤、工具调用或必填字段。新的真实回执同时包含程序填充的时间绑定和需模型处理的定义缺口。第一轮修复后的独立 Runs 都只需一次 resolver，时间经一次正式采用。

## 首要验收：Plan 首轮准入率与复杂度

这项改动的首要成败标准是局部时间格式不完整时仍能保留待决证据并让 Plan 首轮准入，而非提前要求 resolver 重填完整时间对象。基线 Run `c9413cf9` 使用相同问题和 DeepSeek-V4-flash-GC：一次 Run 内 3 次 resolver 请求、3 次 shape rejection、消耗 51,749 输入与 425 输出 token，最终 `planning.intent.failed`，没有 Plan（1/1 未准入）。候选 5 个独立 Run 均为一次 resolver 请求、0 次 resolver rejection、Plan 准入（5/5）；其中最终内核 SHA `f8b1…f289` 覆盖 4/4。失败/取消 Run 也计入 Plan 分母；样本 1 的取消发生在 Plan 已准入之后。

所有 5 个准入 Plan 都是现有 deterministic Planner 直接生成的单个 leaf step，无额外 Planner 模型请求或 Plan 修订。候选首轮 resolver 平均约 18,160 输入、194 输出 token，平均约 7.0 秒；从 Run 启动到 `plan.admitted` 平均约 7.7 秒。相对单个失败基线，Plan 前模型请求从 3 降到 1，resolver 输入 token 约减少 65%，输出 token 约减少 54%，模型请求耗时约减少 76%。完整逐样本数据和计算边界见 `verification/plan-local-decisions-20261214/live/plan-admission-analysis.json`。

这直接验证了当前样本上的 Plan 首轮准入率提升和最小 Plan 复杂度；单个基线 Run 与五个候选 Run 只能作为描述性证据，不能当作稳定总体估计。后文端到端查询是下游消费边界验证，不能替代或改写 Plan 这一首要指标。

## 真实模型及业务核账

使用同一 DeepSeek-V4-flash-GC、场景 demo、语义目录修订 `539d956dae70c8b68bf222a1b121ae430afadfcf25c3f9c37a2615c81a6d0764` 及原问题 `今年营收、销售额、合同金额分别是多少?`。完整原始事件、Runtime producer Result、输出和用量保存在 `live/run-*/`；逐样本总结在 `live/final-run-summary.json`。

- 样本 1（内核 fc2d）：Plan 首轮准入，但待决时间诊断和控制调用路径仍不完整。经用户同意通过正常 UI 停止；30 个完成模型请求、1,641,581 输入 token、14,514 输出 token，没有 SQL。保留为失败/取消成本。
- 样本 2（内核 f8b）：Plan 准入且时间采用成功；暴露时间绑定重复填写和时间变体 ID 误用，最后发生模型流空闲超时并失败。拒绝的 SQL 未执行。
- 样本 3（内核 f8b，确定性绑定路径加入前）：最终 Run 状态虽为 completed，但只返回销售额和合同金额，营收缺失；由于语义候选选择失误，不能算业务成功。程序没有为通用候选伪造时间角色。
- 样本 4（最终内核与应用源码）：完整返回三项，耗时约 133 秒、14 个完成模型请求；4 次 SQL/执行路由尝试被拒后成功。独立重放为按日分组汇总同一已授权 Gateway、同一正式 context 与语义契约，270 行日汇总在 2026 自然年内逐项等于模型总额；Runtime 时间范围检查 verified。
- 样本 5（独立复验）：完整返回相同三项，耗时约 143 秒、15 个完成模型请求；两次 SQL/路由尝试被拒后成功。完整执行回执标明 SQL 查询完整、数据集 3 行、来源范围与时间扫描验证 complete/verified。复验模型答案为营收 21,787,485.28 元，销售额 20,924,346.68 元，合同金额 179,051,586.70 元；按已授权只读 Gateway 对相同准备上下文独立按日汇总 270 行，三个金额全部匹配。

两次成功 Run 口径来自实际选中定义：营收为已确认 demo 定义中的会计科目 6001 贷方发生额并按 `entry_date` 归期；销售额是已完成订单 `quantity × unit_price` 并按 `sale_date` 归期；合同金额是签约销售合同明细 `quantity × unit_price` 并按 `signed_date` 归期。SQL、参数、目录 revision、来源身份、dataset hash、查询观察和数值对账均留档。前两项“营收”和“销售额”定义状态并不相同：营收已确认，销售额和合同金额在目录中为 provisional。本验收证明当前场景中 query contract 和读数吻合，不把 provisional 定义升级成全局业务确认。

最终两个成功样本平均约 14.5 个完成模型请求、138 秒。样本 3 与样本 4/5跨越了确定性绑定修复，因此只能作为实际过程证据，不能宣称严格同条件性能对照。样本 1–3 的取消、模型超时、缺失指标和资源成本均留在分母。我们可以确认两次当前版本真实业务问数与数值核对通过；样本少且存在失败恢复开销，尚不足以宣称普遍效率收益。

## 实施、兼容及验证状态

- 内核候选 SHA-256：`f8b1b70f5554e0edd32a3c41b259fbf507d1d27f3ccb8229298d2fe4f331f289`；从冻结安装包源码重建的 534 个基线成员均逐字节相同，候选只含选定通用改动。权威清单：`audited-candidate-manifest.json`。消费者 dirty tree 保留。
- 候选安装文件与 538 个 package members 核验零差异；data-agent、Local Runtime、Desktop、Cloud 源码类型检查及既有 context、Prompt Proxy 和设置重开兼容回归记录在同目录各日志及 `consumer-validation.json`。目标应用源码记录在 `live/data-agent-implementation-manifest.json` 和逐文件快照；仓库先前已有用户改动，`app-integration.patch` 仅是早期局部补丁，不代表其完整基线差异。
- data-agent 网关回归 574 项，551 pass、16 skipped；Prompt/Run 应用回归 12/12；候选 MCP 消费者回归 51/51；新内核局部诊断/待决测试 22/22。内核聚焦回归 152 项中 14 项失败，完全复现在精确安装基线（基线同样 35 项中 14 项失败），为既存 Plan draft 失败。
- 原始行为和真实运行使用 Runtime 的 `history-prefix-v1`。内核历史协议和下游旧 Run 兼容已通过已有定向回归；本轮没有执行服务升级前 Run 的重启后恢复业务流程，因此不把那一项宣称为线上实测。
- 8810 在用户授权下正常安装、确认 Redis 无活动 Run 后重启；加载证明在 `live/startup-loaded-kernel-25922.json`：进程实际载入上述内核包，Runtime ID 为 `data-agent-local-8810`。真实模型 Runs 和核账均通过本机运行时完成。当前服务仍以 `DATA_AGENT_FIRST_PASS_PLANNING=1` 进程级试验开关运行。持久化默认设置没有改变；没有发布到其他环境。
- 工具输出仍受既有协议、字段长度、只读授权、来源版本、时间 coverage 和 Result Assessment 约束；新增诊断仅为有界字段路径与定义身份，无数据正文或私有推理。返回给模型的 `time_binding_derivation` 只采用当前 context 的正式输入，不能跨 Run 当作授权。

## 当前状态

实现、候选包、应用安装、8810 加载、两次完整真实模型问数和独立数值核账均完成。已完成的范围限于当前本机 demo 授权数据和这组经营问题。没有提交、推送或外部发布，没有更改数据库语义定义或持久化默认开关。历史失败样本保留，不宣称无重试、稳定收益或更广泛业务验收。
