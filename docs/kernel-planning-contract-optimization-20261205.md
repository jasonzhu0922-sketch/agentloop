# 意图、恢复与初始规划契约优化（2026-12-05）

工作区 `/private/tmp/agentloop-kernel-planning-main-20261205`，直接在 main 上分阶段提交。基线 `950a1fe`。原主目录的多 Agent 平台分支及未提交内容未改动。

## 第一阶段：正式输入的期间继承

首次断点：resolver 已选中失败导出目标，但其用户原话没有期间。正式输入 Result 的生产者已有准确期间；旧实现先校验失败目标原话，后继承 Result 期间，导致合法候选反复被拒。这属于 Runtime 对已有身份和事实的保存边界。

现在先校验 Runtime 发出的候选身份，再沿已授权 Result 的输入/生产者关系取期间。原始用户输入仍在 Run；模型解释仍为 effectiveGoal/taskIntent；计算边界保留 temporalScope 及原 clock/specification；新增可选 temporalScopeInheritance 单独记录 Result、生产者、期间来源和路径。重复提交旧 specification 时验证后沿用原区间，不按新时钟重算。没有扫描任意历史输入。

新增可选 scopeChanges（dimension、最新用户原话 sourceQuote）表达期间、主体、口径、刷新变更；与旧 Result 当作新范围或纯 continue 冲突时明确拒绝。旧事件可不含新字段。旧适配器、工具名称和发布 Result 身份不变。

合成复现先失败，修复后查询→导出失败→重做一次 resolver 即进入规划且同 Result/期间不变；新期间、主体、口径、刷新路径保持当前解释。conversation-reconstruction 与 runtime-result-contract 共 45 项通过。build:kernel 通过。conversation-workspace 两项失败已在未修改基线复现（prior artifact reply、resource-free artifact 的旧预期），不计为本次通过。

## 验证边界

本轮已完成 main 源码、分阶段回归、隔离模型对照及下述消费方验证；完整业务收益尚未验收。没有安装、重启或发布任何应用，也没有推送远端。

生产含 main 之外的模型流重试：现有隔离目录 `/private/tmp/agentloop-model-stream-retry-20261205` 的 agent-loop.ts / run-service.ts 尚有未提交差异。本轮保留，发布前必须与实际生产归档逐项比较，不能仅从 main 打包并假定已包含上线能力。

## 第二阶段：增量恢复

首次断点：已有条件引用机制仍要求模型重复提交目标、来源、Result 输入；旧完整提案省略条件能形成未声明差异。扩展原有 stepReplacements，在同一版本校验边界复制省略的 targetIds/sourceConstraint/inputResultRefs/requiredFacts/evidenceContract 及条件引用，goal/selectedSkillIds 可由 Runtime 派生。contractChanges 用字段与理由表达明确业务差异；criterionChanges 继续承担条件差异，原准入及独立评估不变。旧完整提案仍进入相同差异校验，省略已录用条件须显式声明。

重复 ID 的现有 graph correction 继续使用；其它可定位字段使用 submit_recovery_field_correction，仅可修改 Runtime 提供的路径，保留其它候选字段。已解析 Runtime 条件从原候选按精确结构继承，避免把 Runtime 的 basis.intentId/requirement 再当作模型字段拒绝。诊断保留原值、候选值及可编辑路径。进展比较针对被拒字段和新增证据，忽略 rationale/reason 改写。结构修正不增加预算。

恢复 4 个指定测试文件 34 项通过；contract-continuity 和两种非 legacy 前缀实际 HTTP 回归合计 47 项通过（包括原有 resolverRepairMessages 对畸形参数的诊断传输，未改写该已存在能力）。build:kernel 通过。未据此认定真实模型收益或消费应用验收。

## 实际模型发现的第二阶段补充断点

固定失败计划的首批 Qwen 对照中，候选版 0/3：完整 schema 仍暴露无需回填的业务字段，模型填 sourceConstraint=null、inputResultRefs=[]、空 evidenceContract，并重写旧条件。这里既有 schema 诱导重复表达，也有把无绑定的等价表示当作差异的校验问题；没有放宽非空来源、条件或 Result 授权。

恢复步骤新增可选 contractMode，仍通过同一个 planRevision、basePlanVersion、stepReplacements、retainedCriterionRefs / criterionChanges 和原准入边界展开：inherit_replacement 只暴露新执行策略字段，define 表达新增工作或明确差异。旧无 discriminator 的完整提案继续兼容。inherit 模式若再次提交业务字段会明确拒绝，不静默删除；定义模式的差异仍须声明。空 Result 列表与未绑定、空来源约束与 null 只按既有无绑定语义比较；非空来源变成 null 仍拒绝。补充了原始失败形状对应的合成测试。

修复后 Qwen 恢复边界 3 样本：2/3 通过独立评估并精确保留原条件，首次通过 1/3；基线 2/3、首次 0/3。候选中位/P90 9.11/13.49 秒，基线 20.33/32.22 秒；请求分别 [2,3,3] / [6,4,4]。该样本只覆盖恢复规划、准入和独立评估，不能视为完整 Run 恢复成功。候选仍有 1 个模型选择 define 并重复填空 evidenceContract 的失败样本，已原样保存；不通过忽略字段制造成功。


## 第三阶段：初始计划的单一能力绑定

模型输入升级为 `agentloop.outcomePlan/v3`：每个 leaf 只提交 `skillBindings:[{skillId,role,reason}]`，不再同时填顶层 selectedSkillRoles 和 leaf.skillIds。Runtime 从实际叶绑定编译既有 v2 PlanProposal 的 selectedSkillIds / selectedSkillRoles / steps[].skillIds；保留同 Skill 的不同角色，不把候选表当选择。schema、固定规则和动态 planning_context 使用同一 v3 标识。

旧 v2 模型提案、无 schema 的旧输入、Host 固定计划、持久化 ExecutionPlan/历史数据仍使用原接口。混填 v2/v3 字段明确拒绝。用户指定 Skill 的原准入仍要求实际步骤绑定；格式本身只参与能力候选，不成为指定 Skill；未绑定的旧 v2 汇总仍拒绝，不自动删除。Data Agent 固定问数 Planner 没有改动，多 Skill 模型规划仍保留。planning*.test.ts 共 27 项通过，涵盖 v2/v3 迁移、候选未选、必选能力不能省略和 native PDF 路径。

## 全量回归新增断点的兼容修复

原有 `goal-loop-contract` 暴露一个次序问题：旧完整提案的 requiredFacts 只含模型 basis metadata，而权威定义还含 Runtime 绑定的 intentId/requirement。现在先按原规则校验并绑定模型 facts，再进入同一契约差异校验；不把 provenance 缺省当作业务变化，也不接受模型伪造 provenance。对应旧消费回归和新 schema 读取路径已通过。历史新目标/refresh/scopeChanges 也成为输入继承链的停止边界，避免重做新范围时绕回更早的旧 Result。

最终标准套件与 `950a1fe` 基线对照：unit 609 项，590 通过、19 失败；kernel 1123 项，1086 通过、35 失败、2 跳过。本轮没有新增失败名称。基线分别 19 / 37 个失败；基线多出的两项 Redis 失败没有归因为本次收益。现存失败主要包括既有 Assessment/HIL/历史 Result 场景、时钟/产物评估预期、worktree 中未携带的自定义 Skill；详细名单见实验记录 JSON。仍不能宣称全量通过。


## 最终同一 fixture 的模型对照

供应商配置只读，模型固定 `qwen3.8-flash`、reasoning=none、temperature=0；基线 `950a1fe`，候选为本轮 main。相同数据、目录定义、能力与重试上限，保留全部失败。最终恢复对照逐字复用同一 fixture（SHA-256 `1a9a88f8b78279cd8c894c17e6c088f7dca81579b8d59fa713f6dd5b5e8640a3`）；没有选择性删除前几轮较差结果。

| 恢复规划/准入/独立评估（各 3 样本） | 基线 | 候选 |
| --- | ---: | ---: |
| 首次通过 | 0/3 | 1/3 |
| 条件精确保留且评估通过 | 1/3 | 2/3 |
| 请求数（逐样本，含失败候选） | 3 / 3 / 4 | 2 / 4 / 3 |
| 合计 input / output token | 120135 / 6527 | 89043 / 4006 |
| 中位 / P90 耗时 | 18.50 / 18.65 秒 | 14.00 / 17.50 秒 |
| usage 明细覆盖率 | 100% | 100% |

上述是局部恢复边界，未执行修复后的业务步骤，不可标记为完整 Run 恢复成功；N=3 的 P90 仅为样本描述。候选仍可能选择 define、回填非法业务字段或重复修改条件，继续准确拒绝；本轮没有把失败变成 completed。

完整 Run 单独保留。冻结 Skill 身份后的各 1 个初始任务都首次规划通过，完整答案严格为 `合计=51；B-A=12`，并由真实模型独立评估；均 6 次请求。基线 22.54 秒、input/output 94495/2099，候选 24.42 秒、96042/2089，usage 覆盖均 100%；没有观察到该完整任务的性能收益。两组各 1 个恢复任务均在进入恢复规划前自行请求不必要 HIL，保持 running，按未成功统计；不替用户确认。早期各 6 个完整 Run 还包含网络、超时、SSE 中断和工具参数失败，所有原始请求、完整响应、事件、答案均保留，不能混入通过样本计算更好看的中位数。早期脚本把成功响应数当作请求数的原始摘要没有重写，交付 JSON 另按 model.request.started 重算实际请求数和覆盖率。

总计保存 16 个完整 Run 和 15 个独立恢复边界样本（包含候选未修复/较差版本）。仅使用合成给定值，未运行生产 SQL 或 Excel 全流程、Report/HR 真实外部连接、Desktop 人工界面验收，也没有声称 prefix cache 实际收益。

证据：`docs/kernel-planning-contract-experiment-results-20261205.json` 是可提交摘要与全部基线失败名单；原始约 23 MiB 证据在 worktree 的 `data/qa/planning-contracts/`（gitignored）。可复用脚本为 `packages/agentloop/scripts/benchmark-planning-contracts.mjs` 和 `benchmark-recovery-contract.mjs`。两脚本只读模型配置，在指定临时目录写 fixture/SQLite/日志，不安装包、不连接生产业务数据；请求和响应不含配置凭据。

## 消费方与公共契约验证

类型检查通过 Report、HR、Local Runtime、Multi Runtime、Desktop（临时 tsconfig 指向候选 dist 声明，不改消费仓库）。Data Agent 类型检查只有 `modelStreamRetries` 缺失：这是 main 与生产包已存在的能力差异，不能标记为兼容通过。

| 消费路径 | 验证结果 | 边界 |
| --- | --- | --- |
| Data Agent 固定问数、Result 复用、运行布局 | 20 项通过；流重试另 2 项失败 | 临时模块 loader 消费候选 dist；未安装。失败对应 main 缺少生产能力 |
| Report | 16 项通过 | 真实内核 DOCX/ZIP 交付、HIL、幂等、重开、受认证用户、typed actions、existing-file recovery；执行器使用测试数据 |
| HR | 3 项通过 | 8 个 Skill 可发现且合法、真实 HTTP 上传、跨用户引用在模型调用前拒绝；从 HR 自身 cwd 运行 |
| Local Runtime | 17 项通过 | 两协议模型配置、旧字段、布局迁移与重开、真实 HTTP fixtures |
| Multi Runtime | 8 项通过 | 新旧 Host 协商、分段错配拒绝、legacy 完整降级、实际 HTTP 两种非 legacy 布局与 usage |
| Desktop | 45 项通过 | 账号隔离、Local Runtime/HIL/重开及对话/产物投影；未启动用户桌面应用 |

内核最终针对性回归 128/128 通过，build:kernel 通过；另外的前缀/Local/代理/Result HTTP 组合 100/100 通过。三布局均覆盖查询→失败导出→重做，模型省略或重复期间，两次新范围失败重做不回溯旧 Result；实际 Chat Completions / Responses HTTP 中包含 36 种畸形 resolver 参数反馈组合，始终作为 operationExecuted=false 诊断，不回放非法 function.arguments。未更改既有 resolverRepairMessages。未知效果和有副作用操作仍走原 Runtime 安全边界，Result refs 仍须原有逐叶授权/handoff，引用不能创建读权限。标准套件残留失败及未验证应用流程见上文，不能宣称整体兼容或全量验收通过。

## 与生产归档的功能差异

只读解包比对 `/Users/zhujun/coding/data-agent/vendor/zhujun-agentloop-0.1.0-stream-retry-20261205-556598e02430.tgz`，SHA-256 `556598e024309fbcbb8b59f413dca03f89d7596a6dae2eed36555da518d3ce4a`。归档 dist 与 Data Agent 当前 node_modules dist 完全一致。

除本轮规划/继承源码差异外，生产还有 main 未包含的 AgentLoopOptions/RunService.modelStreamRetries、无工具就绪且无外部效果时的 SSE read 失败安全重试、checkpoint、retry started/completed/exhausted 事件及耗尽后的终止保护。这些未被本轮合并或复制。发布前必须先处理该差异并重新验证流重试及消费链路；当前 main 包不能直接替代已安装生产包。本任务没有安装、重启、发布或 push。


最后补充：进展比较优先使用 contractDifference 的精确路径，不能通过改目标外的 strategy 文案绕过相同拒绝；畸形 contractChanges、额外来源字段不静默丢弃。三布局继承测试同时覆盖省略旧期间与重复提交旧 specification，35 项 conversation-reconstruction 通过。最终 128 项针对性集合包含这些新增测试；标准大套件数字对应补充前最后一次完整运行，随后仅受影响的定向集合重跑，不把现存基线失败隐藏为通过。
