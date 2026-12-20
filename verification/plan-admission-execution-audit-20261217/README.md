# Plan／Admission／Execution 职责与全量失败审计

**最新：39 → 0 项失败。** 最终完整回归 2575 项、2567 通过、0 失败、0 取消、8 跳过。38 项原子失败逐项迁移／修正，1 项父级汇总合并；本轮仅修改测试、夹具与审计，未放宽生产规则或开启 auto-approve。见 [第六轮结果](category6-convergence-results.md)、[39 项逐项复核](category6-item-review.md) 和 [结构化账本](category6-batch-triage.json)。零失败不替代真实模型及下游业务验收，原覆盖债务继续保留。

**最新：95 → 39 项失败。** 最终全量 2571 项、2524 通过、39 失败、0 取消、8 跳过，新增失败为 0。54 项按当前契约重写，2 项退役局部修订重复场景移除；本轮未改生产策略。见 [第五轮结果](category5-convergence-results.md) 和 [最新逐项账本](category5-batch-triage.json)。原基线与覆盖债务继续保留，未宣称整体业务验收。

**最新：118 → 95 项失败，取消归零。** 完整复跑 2573 项、2470 通过、95 失败、0 取消、8 跳过。Recovery／Steer／Run input 迁到当前协议；unsafe 效果检查通过，通用来源方法识别继续补齐。见 [第四轮结果](category4-convergence-results.md) 和 [最新逐项账本](category4-batch-triage.json)。下文各轮保留为历史基线。

**最新：151 → 118 项失败。** 完整复跑为 2570 项、2443 通过、118 失败、1 取消、8 跳过。修复一处 Admission 把领域来源分类误当成来源身份的通用缺陷，并重写五类夹具；新增失败为 0。见 [第三轮结果](category3-convergence-results.md) 和 [最新逐项账本](category3-batch-triage.json)。下游候选检查与未验证边界单独记录，未宣称整体业务验收。

**最新：222 → 151 项失败。** 完整复跑为 2573 项、2413 通过、151 失败、1 取消、8 跳过（test-concurrency=8）。第二轮逐项处置、计数与边界见 [第二轮结果](category2-convergence-results.md) 和 [当前失败清单](category2-batch-triage.json)。后文各轮数量保留为历史基线；仍未宣称整体架构／业务验收完成。

**最新分类收敛：310 → 222 项失败。** 最后全量为 2592 项、2361 通过、222 失败、1 取消、8 跳过。处理了七类，共关闭原清单 89 个失败入口，新增 1 个全量进程退出码失败（隔离重跑通过，未改断言）。计数、逐项处置及覆盖债务见 [本轮结果](category-convergence-results.md) 和 [分类对照清单](category-batch-triage.json)。后文 310／359 项仍作为历史基线保留。

当前补充结论见 [测试价值与协议审定](test-value-review.md)：按行为价值和协议匹配分别决定保留、重写、局部修正或删除。下文 359 项是原始基线，分类数量不代表可删除数量。最新完整结构化复跑为 2601 项、2282 通过、310 失败、1 取消、8 跳过（307 个原子失败及 3 个父级聚合失败）；详见 [当前逐项清单](current-final-triage.json)。五个首批归档文件仍存在有效行为的重建覆盖债务，不能宣称已整体验收。文末早一轮 343 项记录仅保留过程口径，以本段及测试价值审定为准。

审计日期：2026-12-17。源码复跑：`post-prefix-final-kernel-full.log`，结构化逐项事件：`current-failures.jsonl`。

## 职责重构判定

**主干职责已按目标划分；架构验收尚未完成。** 目前能确认的是关键调用链存在且定向回归通过，不能说 359 项失败都属于重构，也不能说重构整体完成。

| 阶段 | 当前正式责任 | 审视结果 |
|---|---|---|
| Plan | 默认 `GoalExecutionPlanner` 从 CanonicalRunState 建立当前工作；需要真的改变依赖图时，模型使用 `agentloop.planDraft/v2`。恢复也重建 v2 图，并由 Runtime 编译 durable Step 身份。 | 方向符合设计。初始 Planner 是否出现仍由 `plannerFactory` 扩展点控制；应用必须确认它返回当前工作 Planner，而不是隐式恢复 Plan-first。Data Agent 已有当前工作包装器。v1/v3 和局部修订测试尚未全部迁移。 |
| Admission | `admitPlan` 校验目标、输入、依赖、来源、能力、工具和授权；工具调用前还由当前 grant、Registry prepare 与策略边界复核；发布时由确定性合同和 Result 提交器再次约束。 | 职责基本正确，但同一 Run 会在首图、改图、工具调用和结果发布多个实际边界执行相应检查，尚未完成全量契约／消费方验收。`strict-v1` 与 `progressive-v1` 仍作为计划成熟度和探索授权的内部语义保留；不能把它们简单当成已退役的 Plan-first 入口。 |
| Execution | Runtime 在当前授权下调用工具、绑定真实 Action／Result 回执，保存未知效果，并推进已准入工作图。当前图足够时局部选方法；改依赖图才调用 Planner。 | 与职责重划一致。真实 MCP 仍暴露一次失败收敛样本：最终答案正确，但重复查询和重复读回仍发生；这证明执行收敛未验收。 |
| Assessment | `ModelStepAssessor` 走结果上下文和选定 Result 集；模型只判断是否匹配用户要求，不检查执行过程或 Skill QA。身份、来源、发布和目标状态由 Runtime 确定性处理。 | 模型 Assessor 的职责已收窄。但 RunService 和 Multi Runtime 默认 `assessmentMode` 是 `auto_approve`，这种策略会绕过结果集模型评估。若新产品验收要求每个交付都经过结果集评估，默认策略尚未和目标对齐。当前部分失败是测试仅注入 assessor，却没有选择 model 策略。 |

还有两项架构收尾。其一，RunService 仍是大型组合根，虽然 Planner、Admission、Assessment 有独立模块，跨阶段编排仍集中在一个长生命周期服务中；这影响边界可读性，但单凭文件长度不能视作业务行为错误。其二，内部状态名称仍使用 `progressivePlanning`／`progressive-v1`，构造器旧入口虽明确拒绝、消费方采用 `executionLimits`，内部命名仍容易让新旧入口被误认作双轨。先完成失败迁移，再决定是否做纯命名收敛，避免把语义变化和符号重命名混为一轮。

前缀缓存约束已保留并通过 136 项定向回归；不把缓存表现当作 Plan／Admission／Execution 验收。

## 359 项口径与分类

最新复跑总计 2588 tests：2220 pass、359 fail、1 cancelled、8 skipped。结构化事件给出 356 个原子 `testCodeFailure`、3 个父级 subtest 聚合失败，共计 359。另有 1 项 5 秒超时计在 cancelled，**不在 359 中**。旧日志的 357 个失败段缺少部分父级关联；分类以新结构化事件为准。

以下是 356 个原子断言失败的首轮归类。类别表示下一步责任，不自动等于可以删除。

| 类别 | 原子数 | 处理 |
|---|---:|---|
| 需要单独复现／追根因 | 152 | 保留。错误信息不足以判定旧断言或生产回归；按 Result、Action、grant 和 Run 事件逐项核对。 |
| 已退役接口或协议的测试迁移／局部移除 | 50 | 迁移有效业务与授权断言；只移除对 Plan 模型 QA、v1/v3 Draft、局部 Plan revision 的断言。不可按该类别删除整文件。 |
| 结果评估夹具迁移 | 76 | 保留规则，构造与真实运行一致的 active CanonicalRunState、admitted Step 和 resultSet；删除对执行时间线或 QA 输入的旧期待。 |
| planDraft/v2 与执行选择迁移 | 34 | 将旧 schema、`progressivePlanning` 入口及叶方法字段迁到当前 v2／`executionLimits`；保留依赖、目标、来源和方法权限检查。 |
| Result continuation 输出协议 | 10 | 生产代码缺陷候选，优先处理，见下节。 |
| 仓库 Skill／字体测试资源 | 14 | 修复测试资产路径或恢复对应仓库资源；不能通过删能力测试让全量转绿。 |
| 当前契约预期更新 | 11 | 先确认现行语义，再改 prompt、wire、event 或错误断言；保留两种供应商实际边界测试。 |
| Result 提交边界／测试合同 | 4 | 检查不可提交结果后的失败语义；未证实是测试写法前不要改成宽松发布。 |

分类明细在 `failure-classification.json`；357 个旧日志段在 `baseline-failures.json`。结构化事件同时记录父子测试关系，方便从 Node reporter 对回每个原子测试。

全量包含 8 个测试文件在导入阶段失败，因此其余测试没有执行：

- 7 个文件依赖已退役的 `parseRecoveryDecision`、`ModelPlanRevisionAssessor` 或 `PLAN_DRAFT_TOOL`。要拆分其语义：旧协议断言移除，目标保留、撤权、未知效果、跨轮 Result 和原子提交继续迁移。
- `storage-postgres.test.ts` 依赖当前没有导出的 `TIDB_IDENTITY_SCHEMA_SQL`。这是存储测试／Schema 导出边界，不属于 Plan／Admission／Execution；应单独修测试或 schema owner，不能跟着旧编排接口删掉。

## 可移除与必须保留的行为

可移除的是不再存在的阶段和协议行为：独立 Plan revision 模型 QA、Plan-first v1/v3 模型入口、局部叶替换／criterion inheritance 输入、Assessment 中的 Skill QA 和过程评审、依赖这些阶段调用的选项与工具。

必须保留并迁移的是：Plan 图关系和来源约束；Admission 授权与撤权；Result 精确绑定和跨轮复用；执行效果未知时禁止盲目重放；候选拒绝后能恢复；Assessment 只按用户要求评估实际结果；精确文件登记、来源回执和发布栅栏；Prompt 稳定前缀及实际 Chat／Responses 请求验证。

特别是 `assessment-contract.test.ts` 虽以旧 Plan review 测试开头并因过期 import 完全未运行，不能整文件删除。应移除独立 Plan assessor 的专属测试，再运行并迁移文件里仍有效的结果验收、授权和发布检查。其他旧测试文件也遵循此原则。

## 已复现的生产候选缺陷

`createResultTool` 的续读 action 构造把工具目录元数据 `catalogSummary` 塞进 `continuation.actions[]`；正式 `ToolOutput` schema 只接受 action 的 `name` 和 `arguments`。这使 JSON/string/array Result 续读输出在模型前被拒绝，影响精确读回与 Recovery。

隔离诊断候选只移除该多余字段，随后对 7 个相关文件运行 74 项：65 通过、9 失败。候选跨过了 `Invalid toolOutput at continuation.actions` 这组失败；剩余 9 项主要是旧 `planRevisionAssessorFactory`、Recovery 上下文假设、模型结果夹具和 Step 发布合同。因此根因已被边界级复现，正式源码尚未修改。修复时应在生产工具输出边界删掉非法元数据，并在真实 continuation 序列化回归验证，不放宽协议 validator。

另用进程内诊断确认三项“Recovery 把未验证结果变成用户批准”测试失败，是测试没有为注入的 model assessor 选择 `assessmentMode: model`。设置这一 Run 策略后，三项全部通过。它们不是可删的安全测试，也不能据默认 `auto_approve` 结果推断模型评估路径已验证。

## 分类之外的重点调查

- `computer-tools.test.ts` 中“未知 visible root 必须拒绝”为授权安全断言，当前出现 missing rejection；必须先在隔离测试中核对实际 root grant 与工具包装边界，暂列高优先级调查，禁止移除。
- Data Agent / conversation Run failed、结果提交被拒、未知效果、目标仍 running 等失败有可能是真实集成回归，也可能由旧模型响应字段触发。现有错误摘要不足以区分，保留原断言并按生产消费路径逐项复现。
- Skill 目录缺失失败涉及仓库测试资产；只有确认资源被有意删除并由新位置完整覆盖后，才调整路径。
- 新 Run 已改为默认 `model`；只有显式宿主配置 `auto_approve` 才绕过 ModelStepAssessor。Result-context 单测通过仍不等于应用业务验收。

## 建议处理顺序

1. 修复非法 continuation 输出，并新增／迁移 Result 页读与跨轮 Recovery 的正式协议测试。
2. 先清理测试入口：迁移 7 个旧导入文件，针对 `planRevisionAssessorFactory` 和旧 schema 的失败批次改用 v2 和 `executionLimits`。只移除旧阶段本身，不删相邻业务断言。
3. 更新结果评估夹具到 active CanonicalRunState + admitted Step + resultSet；需要验证绕过模型评估时显式选择 `auto_approve`，普通新 Run 走默认 `model`。
4. 调查 visible root 授权失败、Data Agent／conversation 真实 Run 失败、Result 发布失败、resolver/HIL 挂起与存储导出问题。通过真实受影响边界后才能归档为已修或可删。
5. 逐文件重新跑全量，将 152 项待复现收敛成明确修复或经源码证实的期望迁移，然后再决定整体是否完成。

暂不删除任何测试文件或执行旧 Run。可删除候选仅为测试中直接覆盖已退役协议的具体用例。当前审计产物完整目录：`verification/plan-admission-execution-audit-20261217/`。

## 按当前代码重跑与夹具价值复核

移除／迁移首批旧协议测试并把新 Run 默认评估改为 `model` 后，内核全量重跑为 2616 项：2264 通过、343 失败、1 取消、8 跳过。343 包含 341 个可定位用例失败及 2 个父级／文件级失败。与原来的 359 相比，当前失败减少 16；原先列出的 10 项非法 Result continuation 协议失败已不再出现。详细日志仅保存在本机临时目录；计数来自本轮 `node --test --test-isolation=process tests/*.test.ts`。

把 341 个可定位失败按原分类文件的测试名回配后，323 项仍落在既有分类：129 项必须独立复现，76 项是结果评估夹具迁移，50 项涉及退役协议局部移除／迁移，34 项是 planDraft/v2 与执行选择迁移，5 项是结果评估合同迁移，14 项是测试资产，11 项需更新当前合同预期，4 项要查 Result 提交边界。原“生产 Result continuation 协议”10 项已清零。另有 18 项是变更后新增或原清单未覆盖，尚不能用“旧夹具”结案。

夹具价值与协议匹配分开判断：

- **仍有价值且行为仍有效**：撤权、跨 Run/Plan/Step 来源隔离、精确 Result 身份、未知执行效果、持久化和重开、预算上限、终态提交栅栏、目标不丢失。这些测试即使失败也不删除；若构造方法已过期，迁移 fixture 到当前状态拥有者和 v2 协议。
- **行为仍有价值但协议过期**：planDraft/v1 或 v3、`submit_recovery_decision.planRevision`、局部叶替换、带 `criterionId`／Skill QA 的 Assessment、把执行时间线交给 Assessment。只删旧字段和旧阶段调用；目标、输入、来源、授权、结果正确性与收敛边界在当前协议重新覆盖。
- **当前行为预期过期**：Assessment 只应收到被选定的结果集并按用户要求判断。测试若要求它共享 MCP/Skill 全目录、判断执行过程、核对 Skill QA 或索要模型选择的标准 ID，应移除该预期并检查结果集边界；能力目录对 Intent/Plan 仍有价值，不能因此删除其 Runtime 授权或规划用途。
- **生产或消费边界候选**：`INTERNAL_ERROR`、Result 无法提交、工具回执丢失、撤权或跨轮恢复错误，以及协议有效但结果错误的断言，保留并从 Run 事件、Action、Result、grant 和 owning service 追根因。
- **资源或无关边界**：字体、缺失 Skill 资源、Postgres schema 导出及 Runtime 执行器环境由各自 owner 处理，不归入 Plan/Admission/Execution 协议删除。

本轮单独确认的夹具：

| 用例 | 原本保护的行为 | 当前协议判断与处理 |
|---|---|---|
| TiDB profile migration | 只迁移评估 profile 约束，不重写历史观察，且迁移幂等 | 行为仍有效；mock 曾期待旧 `information_schema` 查询，而实现使用 `SHOW CREATE TABLE`。已更新 mock，定向用例通过。 |
| unjustified extra proof obligation | 用户没要求的额外证明不能重开已满足的 Gap | 行为仍有效；旧夹具返回 ID／Skill QA／旧 failedBoundary。已按无 ID 的结果判断更新；重新定向验证待完成。 |
| Recovery restores delivery obligations | 新计划仍覆盖原用户目标，Admission 重新推导交付要求 | 行为仍有效；旧 `planRevision` 协议已退役，需重建为 `submit_recovery_replan` + `planDraft/v2`，不能整条删除。 |
| planning retry / second planning failure | 原本验证坏 Plan 的 HIL 重试、预算和不无限重试 | 夹具用截断响应制造旧 Plan-first 重试期待；当前报告 `no_applicable_correction` 并在工具前失败。移除旧重试期待，保留单次失败诊断、预算与“工具未执行”边界。 |
| assessment receives frozen capability inventory | 评估复用能力清单 | 与当前 Assessment 边界不符：目录供 Intent/Plan 选能力，模型评估只看用户要求和结果集。移除向 Assessment 暴露目录的断言，保留目录授权与规划测试。 |

18 项新增／未映射失败包括：自然年月与 DST 回归；能力回复与评估目录共享、系统级 MCP 范围；3 项初始 Plan 重试／诊断；额外证明 Gap；TiDB mock；真实文件内容评估 `INTERNAL_ERROR`；Recovery 旧协议；2 项初始 Admission 修正、Host reopen v2 Planner；HIL 字面值权限；Steer 下 unsafe Tool receipt 超时；独立 Python 执行环境；Postgres schema 导出。下一次全量会在 TiDB 与 Assessment 夹具更新后刷新计数；其余项目按当前协议保留、迁移或追因。
