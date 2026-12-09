# 规划与恢复统一优化：实现和验证记录

2026-12-06。依据[整体方案](kernel-planning-recovery-unified-optimization-plan-20261206.md)实施。Data Agent 由应用负责人后续适配，步骤见[适配方案](data-agent-planning-recovery-adaptation-20261206.md)。

当前完成的是内核源码、构建、契约与消费路径验证，以及隔离合成任务的真实模型对照。未打包、替换消费者 vendor、重启服务、推送或发布；未完成 Data Agent 新业务验收。现有工作区包含其他未提交改动，不能把 HEAD 当作本次实现的准确版本。

## 1. 修复的实质边界

原规划样本反复要求模型重建完整执行合同，初始纠错又没有提供上一份候选；恢复样本中，理由里的 Result 引用未变成新步骤的正式输入，条件错误则退回整案生成。内核已有继承、逐叶 handoff 和独立评审，本次接通这些机制，减少模型需要重复生成的结构。

没有供应商、模型名称、应用名、业务表或失败 Run 的运行分支。没有提高默认模型请求预算、放宽验收、自动填业务成功条件、扫描工作区猜输入或默认携带全部历史。

## 2. 新规划草案与统一编译

ModelPlanner 默认提交 `agentloop.planDraft/v1`，工具名保持 `submit_outcome_plan`。确定性规划器使用公共 `compilePlanDraft(draft, task)`，进入相同的规范化、目标约束及最终 Admission 路径，不需要新增模型调用。

草案必填 schema、leaves；每叶必填局部 key、objective、targetIds。可选的依赖、Skill 绑定、能力、事实、结果属性、输入和回执均是明确决策。Runtime 绑定 canonical goal、生成 Plan 内步骤身份、展开输入与回执合同，执行和持久化仍用既有 v2 PlanProposal/ExecutionPlan。

模型侧输入改为 `inputs:[{kind,id}]`，kind 为 result/uploaded_source/visible_directory；额外必需回执用 `receipts`。省略或空列表表示没有额外声明，不能免除 canonical 目标或原业务验收。底层 sourceConstraint/evidenceContract 不再要求模型填写。PlanDraft 的类型、生成 schema 和结构解析共用 Zod 定义；requiredFacts 的 basis 同时从 schema 和解析上排除 execution_method。

旧 OutcomePlan v2/v3 响应及手写 PlanProposal 保留读取/调用兼容。不支持的草案版本拒绝，旧格式不能用模型字段伪造 Runtime provenance。最终 Admission 继续检查真实能力、来源、目标和 Result 目录。

工具 schema 从逐任务枚举改为稳定结构，动态身份目录仍在当前 Runtime 决策视图中，最终按真实目录准入；工具次序及具名 toolChoice 不变。PlanDraft 有可省略字段，因此声明 `strict:false`，不请求供应商强制输出所有空字段；Runtime 解析/准入仍严格执行。该策略统一适用，已通过两协议最终 HTTP 体测试及两个真实模型的草案提交验证。

## 3. 输入职责与前缀

新增类型化 planning decision view：用户精确原话、修订及带问题/范围的 HIL 集中在 userAuthority；canonical 投影保留身份、目标、开放缺口与当前语义解释。移除多份完整状态、请求、目标、目录和同义规则的重复展开。operation 的规划规则只保留一处，当前专业指导继续按动态区块注入。未知应用扩展不按关键词删除。

Planner 通过 `buildDynamicSystemPromptRepresentation` 和 `renderPromptBlocks` 同源构造 content/sections。固定规则在稳定段，revision、授权、工作集、目录与纠正内容在动态段。恢复执行上下文追加也改为分段追加，避免 content 更新后 digest 不匹配。

未更改 Runtime 布局设置或默认值。stable-prefix-v1、history-prefix-v1 的角色、代理协商、预算、容量保护和真实 usage 语义保持；最终 HTTP 验证覆盖 Chat Completions 与 Responses，高优先级尾部和最新状态都实际发送。

## 4. 草案连续性与局部纠正

初始规划记录版本化候选、决策依据 digest 和结构化 diagnostics。结构诊断来自解析器，包含错误码、阶段、字段路径、精确 JSON Pointer、期望、实际类型和允许修改范围；独立结构问题一起报告。

`submit_plan_field_correction` 只修改校验器指定字段，要求 expectedRevision。未知字段可以显式 remove，禁止通过其他路径夹带修改、原型路径或数组结构操作；合并后重新编译、准入。结构已合法的语义拒绝仍可重新提策略，提供上一份候选，不伪造为已执行原生工具交换。无进展比较排除 reason/rationale 改写，仍受原预算限制。

候选保存在既有事件日志，没有另建计划事实库。进程中断后，相同 decision basis 可恢复完整候选及已用预算；用户权威、能力、Skill 或其他依据变化时不沿用旧纠正。截断响应不能执行或拼补成成功草案，最后完整版本可作为下一次纠正依据，已用请求不因重开归零。

恢复解析也接入结构化定位。successCriteria 为空且无有效保留引用仍拒绝；存在合法继承或保留引用时由程序展开精确条件。字段纠正要求 expectedProposalAttempt，对应 latestRejection.attempt，保留其他字段。新选 Result 不可授权时提供其选择字段与原因。旧图结构错误的文本诊断兼容仍保留，新字段诊断不继续扩展消息正则分类。

新增草案正文只保存在事件的 privatePlanDraft，公共读取/事件订阅不返回正文。新内部草案与纠正 schema 纳入原有完成候选和公开内容边界，不能通过普通答复发布。

## 5. 恢复输入与 Skill 生命周期

新增 `additionalInputResultRefs`：版本化技术替换可在继承原合同的同时显式增加准备成果。编译器合并旧输入，新增字段在进入 Admission 前消解。原输入集的显式替换仍需 contractChanges；业务条件不会因增加策略输入而被重写。

新增选择仍按 Run、owner、producer 状态、payload 身份、当前可见范围校验，进入原逐叶 handoff、独立修订评审和原事务提交。计划、canonical state 及授权共同提交后才调度；显式所需输入已不可读时在执行前报告缺口。Result payload 保留其原 producer、摘要及已声明依赖，不为每次转交发布一个新业务结果。

路径、rationale 和 evidenceRefs 不授予读权限；空输入对不需要历史成果的策略合法。失败观察不成为成功准备输入；unknown/unsafe 效果继续沿原 Action 恢复与重放规则处理。

恢复 Skill 选择改为读取已提交 activation 的身份、正文/包摘要和来源范围，不重新解析 load_skill 的 name/skillId 字符串。新叶仍需自己的加载和授权，不能移植旧 scope 激活。独立评审完成到修订提交之间，再读取当前 Skill 授权及安装身份，撤权或变更时拒绝旧结论提交。

## 6. 应用执行上下文

新增可选 HostExecutionContext：namespace/key/revision、execution_constraint 或 advisory_reference、目标范围和 JSON 内容。应用通过 TaskSpec.executionContexts 交给编译器，持久化到 StepExecutionBinding；技术替换保留精确定义。

执行模型从步骤绑定读取；工具从 `context.grant.executionContexts` 读取经过校验且深度冻结的快照。它不授予新权限，不是当前观察或用户额外要求。领域工具负责用当前 owner/版本实际执行约束。模型不能编造该字段。

原 PlanProposal、Planner、事件、Result、旧存储和代理均可继续工作；新增字段可选。旧 Run 不做批量改写，不自动补从未授予的输入权限。数据源不可用、真正范围变化或无法映射的历史必须明确处理，不能靠旧绑定续跑。

## 7. 验证结果和基线

证据目录为 [verification/planning-recovery-20261206](verification/planning-recovery-20261206)。[源码清单](verification/planning-recovery-20261206/source-manifest.json)记录测试文件 hash；[模型对照](verification/planning-recovery-20261206/model-comparison.json)保留最终样本及开发迭代失败。

已完成：

- 内核构建；Multi Runtime、Local Runtime、Desktop 类型检查。
- 规划、恢复、Result handoff、重开、条件、公开边界与相关业务合同的专项回归 175/175 通过；日志中的分组有重叠，不相加当作独立覆盖。
- 88 项前缀、两协议实际 HTTP、代理往返、Local 设置重开及恢复测试全通过；22 项消费方 RunService/状态/历史/Skill 集成测试全通过。
- Skill 在独立评审期间被撤权的复现：改动前快照失败，修复后禁止提交和执行；两次技术替换、草案中断后重开、非法越权、过时版本、空条件和窄字段纠正均有回归。
- 用真实 Runtime 验证宿主约束从草案编译到工具 grant、独立修订评审与替换执行，读取同一准备成果且不重新取数。

全套回归没有全部通过：unit 617 项，598 通过、19 失败；完整 kernel 1194 项，1157 通过、35 失败、2 跳过。使用只读模块加载钩子将本次拥有的相关源码切回任务开始时快照、保留其他工作区改动，复现了这些既有失败，包括 bound-result fixture、source/recovery、部分交付/HIL/Memory 行为、TiDB 历史约束及缺失自定义 Skill 目录。最终失败名单没有相对于该对照新增的失败；新通过项不覆盖或掩盖这些失败，具体名单及对照在日志中。受限环境的 HTTP/Redis/OS 测试曾因 EPERM 失败，使用获准隔离本机测试环境重跑，不将环境失败计为产品修复。

消费方以临时 TypeScript paths/模块映射指向当前构建，未更改 vendor 或安装配置：

| 消费方 | 实际检查 | 边界 |
| --- | --- | --- |
| Data Agent | fixed-planner/planning-guidance/result-reuse/scenarios 23 项通过 | 当前及原安装包类型检查都在 modelStreamRetries 上失败；新适配和真实数据查询未验收 |
| Report Agent | 当前内核类型检查；context-budget/empty-result/turn-budgets 5 项通过 | 未安装、重启或真实报表验收 |
| HR Agent | 当前内核类型检查；turn-budgets/sample-questions 5 项通过 | 非完整真实 HR 业务验收 |
| Local/Multi/Desktop | 类型检查；前缀、配置、实际 RunService 与历史投影集成 | 未重启正在使用的应用或部署 |

## 8. 真实模型对照

固定合成任务为 ledger-math：提供 A=17、B=29、C=5，要求只回答合计及 B-A；恢复场景在真实模型第一次评估后注入一次技术拒绝。没有访问业务数据库。模型、配置、数据、Skill、评估方式与布局在各自前后组保持一致，基线由改动前源码快照执行。

| 模型 | 首次 Planner 平均输入 Token，前→后 | 平均规划耗时，前→后 | 最终组完整结果 |
| --- | ---: | ---: | --- |
| DeepSeek v4.1 Flash | 12,828 → 8,563 | 3.63 → 2.89 秒 | 2 次正常、2 次恢复均成功 |
| Qwen 3.8 Flash | 11,716 → 7,721 | 5.26 → 4.31 秒 | 2 次正常、2 次恢复均在无关 HIL 等待，未完成 |

DeepSeek 基线只有每类 1 次，新组每类 2 次；Qwen 两组每类 2 次。最终组两个模型均首轮规划通过，基线也均首轮通过，不能据此宣称首次通过率提高。Token 降低约三分之一来自重复结构和输入职责收敛；这些样本不足以证明整体时延或稳定性收益。

DeepSeek 最终组正常任务约 11.8～13.6 秒，恢复约 30.0～35.4 秒；基线对应约 12.8 和 25.5 秒。恢复整体并未提速。Qwen 自行生成了用户没有请求的选择框；基线也有同类等待，但新组完整正确率并未达到验收。没有为它添加模型特例或自动代答 HIL。

开发中还保留了旧式空合同诱发纠错、空新增输入误拒、评估引用错误、重复步骤、请求超时及环境网络不可达记录。最终字段纠正版本围栏、grant 只读上下文和提交时 Skill 重校验在上述真实模型样本之后通过组件/Runtime 回归，尚未做最终源码的完整真实供应商业务复验。缓存报告明细覆盖率与真实 cache-read 值保留在对照 JSON；没有用共同前缀或哈希代替命中证据。

## 9. 生效和后续工作

Data Agent 按适配文档迁移固定/模型 Planner、宿主上下文和领域验收后，再构建精确包、记录 hash、安装和重启。保留真实语义与工具侧校验，不要为了新草案删掉条件或把查询成功当答案正确。

当前实现可审阅、可构建、可回归；整体性能及所有应用兼容性仍有明确未验证边界。未以本轮局部规划提速替代完整任务正确性，也未将旧失败 Run 自动判为修复成功。
