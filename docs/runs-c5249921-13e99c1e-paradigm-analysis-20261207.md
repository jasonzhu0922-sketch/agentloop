# Plan 与执行范式冲突：c5249921 / 13e99c1e 深入分析

2026-12-07。补充[原始链路诊断](runs-c5249921-13e99c1e-diagnosis-20261207.md)。本轮不修改产品代码；只检查真实记录、最近 Plan 改动、当前 dist，并用实际原候选及加载事件重建请求。没有新的供应商调用、服务重启或原 Run 重跑。

## 判断

**存在顶层职责、协议与状态投影不一致。PlanDraft 精简有一处直接扩大了遗漏窗口，但不能把全部问题归为这一次优化。**

原始问题不是“工具调用次数太多”，而是一个明确的语义选择在不同层被赋予了不同含义：候选被描述成用户选择、未填写被解释成不使用、步骤已可完成但仍偏好 setup、旧加载实例被解释成 Skill 不再激活、技术纠错失败变成用户确认后重试。

“模型负责语义、Runtime 负责机械展开”的方向可以保留；当前实现没有把二者之间必须显式完成的决策边界收紧。模型被同时要求写精简语义草案、完整考虑执行合同、遵从多个自动 profile、通过协议检查并在实际动作中维护状态。减少字段和文字，并没有减少这些相互重叠的决策。

## 1. 为什么 research 会重复加载并持续不收敛

### 第一阶段：工作已完成，模型把完成表达塞进普通工具调用

c5249921 的事实源只需一次 read_source，原文完整无截断。seq 164 起，Runtime nextAction 已为 submit_completion_candidate；用户回答页数确认后，seq 253 首次 load_skill 的 purpose 明确写“当前步骤已完成事实获取，无需再执行工具……此调用仅为决策信封载体”。

这说明模型没有遗忘事实，也不是在补充研究。它试图表达“完成/交接”，却通过普通动作参数中的 `_agentloopContext.decision` 表达，再选择一个可成功、只读、参数简单的 load_skill 承载。

Runtime 现有协议并未强制它这样做：`ACTION_DECISION_INSTRUCTION` 只要求 ordinary action 携带信封，明确禁止 maintenance call；system 也明确说没有 tool calls 的答复才是 completion candidate；实际 toolChoice=auto。因此不能声称“没有完成出口”或“供应商强制调用工具”。**问题是完成出口与普通动作的表达、偏好和状态转移没有统一，模型选择了错误出口后系统仍持续接受。**

### 第二阶段：当前状态说完成，工具导航仍优先 setup

`DefaultLoopStepPolicy` 已将阶段标为 candidate_preparation，要求提交候选。但 `activeToolNamesForEvidenceState` 在 submit_completion_candidate 分支返回 setupToolNames + exploratoryToolNames，setup 包含 load_skill；agent-loop 进一步按该偏好重排供应商工具目录。

部署包探针复现了同一次决策的组合：

- stage=candidate_preparation；
- nextAction=submit_completion_candidate；
- catalog=full；
- preferred=[load_skill, read_source]。

保持授权目录可用本身合理，候选比较仍可能发现真正缺口。但“有权限调用”和“当前最有价值的下一动作”不应混为一谈；本例重排仍把已经完成的 setup 放在前面。不能证明排序是模型重复的单独原因，却可以确认导航信号相互不支持。

### 第三阶段：同一 Skill 仍激活，旧回执却要求 reload

更直接的问题在 `context-assembler.ts:730—736`：按 `sourceToolCallId` 判断每条历史 load 是否等于当前激活实例。重复加载同一个版本后，最新实例成为 current；先前实例一律投影为：

> Historical load; reload to select this Skill again.

这个判断正确识别了“旧调用实例”，却给出了“该 Skill 需要重新选择”的指令。**实例已被替代不等于同一 Skill 当前未激活。** 在没有切换、撤权、失驻或版本变化时，该指令错误。

重建同一份原事件，在第 29 次加载后：

| 投影事实 | 数量 |
| --- | ---: |
| 当前精确 Skill 正文 | 1 |
| reloadRequired | 0 |
| 历史加载回执中的 reload 指令 | 28 |
| 保留在原生历史的加载交换 | 29 |
| priorMatchingSuccess | 缺失（事件诊断计数持续为 0） |

这是一个正反馈：再次加载 → 旧实例变历史 → 再增加一条 reload 提示 → 下次仍见到 reload 提示。原始供应商完整 HTTP body 未持久化，本轮重建的是同一部署包的实际投影逻辑；原事件的 body hash、无 reload requirement 和 retained/ineligible 计数与之吻合。不能把重建正文冒充当时已保存的 wire capture。

### 第四阶段：重复识别、历史释放与无进展保护都有盲区

- load_skill 的 runtimeObservation 为 unknown/producer_semantics_unavailable；`priorMatchingSuccess` 与重复 observation 收敛仅使用 verified requestKey，因而不能识别这些已成功、同版本的加载。
- `decision-working-set.ts:393、424` 明确将 load_skill 排除在可迁移/释放交换之外，所以它们积累在历史里；ContextAssembler 只缩成回执，旧 reload 文字继续存在。
- `evaluateRuntimeToolProgress` 对 setup-only 清零探索计数；`agent-loop.ts:2790` 又排除 load_skill 的成功无进展检测。
- 当前 source-only 叶需要模型综合输出。`requiresSourceBackedSynthesis` 为 true，使普通 lookup 的 shouldConvergeAfterToolStep 不接入；证据完成自动评估又要求 accepted artifact，不能替它生成事实摘要。语义完成继续依赖模型提交普通文本，但没有针对重复 setup 的及时转移。

因此，**事实、Skill 和完成条件均已就绪，系统仍不断接纳没有实质增益的新 Action，同时把它们投影为“下一次仍需加载”的历史。** 第一阶段是模型误用信封；随后是 Runtime 对这种误用持续提供支持和反馈。最终 seq 1196 模型自行输出无工具文本，第一次评估即通过；没有证据显示第 29 次加载补齐了某项必须条件。

### 两个上游因素进一步诱发跨步骤动作

1. `skill_instruction_load` 声明 produces explicit_caveats，原事实叶把它与 read_source 并列为 producer。seq 343 模型直接引用该“义务”。工作流指令的加载事实与“设计稿未提供哪些内容”的业务 caveat 不应共享一个完成语义。
2. `executionTaskProfileForStep` 把整份任务的 practiceProfiles 原样传入每个叶子，事实叶也收到“先加载演示文稿 Skill、逐页检查”的全局制作指令，但当前 Grant 只含 research。探针确认 fact-only step system 同时包含“仅做当前叶”与“先加载演示 Skill”。用户页数未指定时只要求说明假设，模型却升级成必须人工确认，也是指导被当作执行前置条件的表现。

## 2. 为什么 DeepSeek 漏了 skillBindings

### 最近优化确实改变了这项契约

与工作区 Git HEAD 的旧实现比较：

| 位置 | 旧 OutcomePlan | 当前 PlanDraft |
| --- | --- | --- |
| 每叶 skillBindings | required；不用也需提交 [] | optional |
| 工具 strict | true | false |
| 省略绑定 | schema 不通过 | 编译为 [] |
| 每叶核心必填 | 完整叶合同 | key / objective / targetIds |

strict=false 是支持稀疏草案的合理编码选择，不能将其整体定为根因；具体问题是**把机械冗余字段和能力选择字段一起变为可省略，却没有保留能力决策是否已完成的区别**。

13e99c1e 的 objective 已承诺“加载 pptx Skill”，但叶子不含 skillBindings。编译器保留 objective，同时生成 skillBindings=[]；Plan summary 又只从这些绑定派生 selectedSkillIds=[]。Admission 检查“所有已选 Skill 都有执行叶”时，已选集合为空，所以没有发现差异。它能检查结构一致，却不能验证自然语言策略里的依赖承诺。

该任务是 Markdown 内容源 → 新建 PPTX，不在 native artifact transformation 的强绑定分支中。普通工具 computer_run_command / computer_write_file 又足以满足文件生产能力，能力检查也不会报“没有实现途径”。执行时 load_skill 则按 stepSkillIds.length>0 才展示，至此遗漏成为真实能力缺失，执行模型只能改走通用实现。

本轮用原 DeepSeek draft、原 canonical intent 和实际 pptx 包重新调用部署包 ModelPlanner：首轮成功，skillIds=[]，复现完整编译/预准入边界，不只是查看 Zod 的 optional 标志。

### 模型为何容易误判“这个字段可以省略”

同一个规划请求给出：

- 精简草案，只填语义决策，省略无用可选字段，Runtime 编译执行合同；
- candidateSkillRoles、available_skills 已包含 pptx，taskProfile.skillBound=true；
- 目录与制作 practice 说执行叶先加载演示 Skill；
- skillBindings 是可选，schema 本身缺少“这是实际执行依赖选择、Runtime 不会从候选/文字推导”的字段描述；
- candidate 规则又说所有候选只是 hints。

模型可能据此将 Skill 描述写入 objective，误认为 Runtime 会从已选候选/skillBound 分类展开依赖。原记录只能证明输出遗漏，不能读取模型内部原因；这是由接口矛盾支持、但未经供应商 A/B 验证的机制解释。

此外，候选 reason 存在明确的权威误标：`selectPlanningSkillRoles` 用规范化的输出格式 artifactSignal 做 exactSkillMention，随后给出 “The user explicitly selected this Skill”。两份原 Resolver 的 requiredCapabilityReferences 实际都是 []。**格式匹配被标成用户强制选择，但准入又正确地按用户未强制选择处理。** 这不是应该自动强制 pptx 的理由，而是候选来源必须如实区分的证据。

## 3. 顶层 Plan 范式具体冲突在哪里

| 层 | 当前信号 | 不一致之处 |
| --- | --- | --- |
| Plan 基础规则 | 没有独立复用价值则获取、制作、QA 放在同一生产叶 | TaskProfile 对任意 source-grounded 文件生成默认 fact_then_produce；evidence policy 也以 acquisition leaf / dependent produce leaf 描述 |
| practice | 演示制作先加载 Skill | 被原样注入不负责制作且无对应授权的事实叶；又没有编译为相应绑定 |
| 候选与选择 | candidate 只是建议 | reason 却声称用户明确选中，skillBound=true 又只是目录存在性 |
| 稀疏草案与编译 | Runtime 推导机械合同 | skillBindings 缺省直接决定能力消失，未完成选择和明确不用没有区别 |
| 当前完成阶段 | candidate_preparation | 工具偏好继续优先 setup，无进展判断豁免 setup |
| Skill 生命周期与历史 | 当前相同 Skill 活跃 | 每个非最新实例回执却提示 reload；历史不释放 |
| 局部规划纠错 | 只提供 submit_plan_field_correction | 固定 system 仍要求 exactly one submit_outcome_plan；原调用虽选对工具，pointer 错误后没有同阶段纠正策略 |
| 恢复 | 继承不变合同，只改策略 | 解析后的有效引用在评审反馈后又退回整案生成，丢回空 successCriteria |

这里有些是直接逻辑冲突，有些是缺少单一决策归属。profile 不是强制 topology，单叶和双叶都可能合法；但默认模板与最小结果边界规则的差异，必须有明确决策依据，不能让模型每次自行猜哪一条才主导。

“plan-first”本身没有要求读取一个短源文档就产生一个独立事实叶。对这次单一来源、单一 PPTX 目标，普通读取、内容提炼、制作与必要检查没有证明存在独立复用/调度边界。应该由结果依赖决定拆分，而不是 sourceNeed 非空就默认拆分。复杂分析、多目标及真实可复用数据准备仍可以拆叶。

## 4. 最近优化做对了什么，又遗漏了什么

做对的部分包括：移除重复服务器字段、由编译器绑定身份和 provenance、保存被拒 candidate、提供窄字段纠正、按正式 Result 授权交接、技术替换保留业务条件。这些能力不应回退到每次重写完整 Plan。

遗漏的是**决策完备性与跨阶段一致性**：

- 将“字段更少、首轮 schema 通过、输入 token 减少”当作了主要成功信号，缺少“所承诺的工作流能在准入 Grant 中执行”的贯通验证。
- 正确局部 correction 有测试；错误 correction 本身是否仍能在同一候选上继续修，没有被这次真实样本覆盖。
- Skill 正文驻留、切换、撤权有测试；驻留后同版本重复加载对历史提示、重复检测和最终收敛的组合效果缺少覆盖。
- 真实供应商对照是 ledger-math 合成问答，不是此次“短文档→制作 Skill→真实产物”的业务链。实现记录本身已写明 Qwen 全部等待无关 HIL、最终源码没有完整真实供应商业务复验。不能把之前测试通过解读为这条流程已验收。

从 diff 可证明 skillBindings required→optional 的协议变化；旧历史 reload 提示、setup 豁免及历史不释放机制在工作区 HEAD 已存在。没有同供应商同配置的版本对照，不能宣称所有行为是最近 Plan 优化新引入，也不能证明恢复旧 strict schema 就能解决收敛。

## 5. 应统一的契约

1. **任务边界只按结果和真实依赖形成。** profile 提供策略建议，不能从“有源”自动推导一个额外阶段。practice 要有适用目标/角色/阶段，跨叶通用的质量要求与本叶可执行动作分开。
2. **能力选择必须完成。** 稀疏草案可以省机械字段；采用什么执行 Skill/方法是语义决策，需显式表达，区分尚未选择、明确不用与已绑定。候选、格式匹配、用户指定、宿主要求有不同来源，不能互相冒充。不要从 objective 关键词自动提权。
3. **当前激活是 Skill 可用性的唯一来源。** 历史回执只描述那次加载，不能自行发出相反的当前重载指令。同版本重复加载若不改变激活集合，不构成新的能力或业务进展；切换、正文变化、撤权、缺失 acknowledged body 仍按真实生命周期处理。
4. **动作与候选是同一次决策的明确结果。** 模型可以继续执行有实质增益的动作，或提交候选接受独立评估；无需为了表达完成先调用一个领域工具。候选准备阶段与工具导航、状态维护、无进展检测应消费同一决策，不能一个说完成、其他仍默认 setup。
5. **纠错保留已确认事实。** 非法编辑请求应纠正编辑请求，不丢原候选；语义评审后的策略修订必须保留已解析通过的绑定/引用。技术恢复仍保留真实 Action/effect，但不能把环境探测失败当成后来未运行生成的失败。

这需要统一模型决策、编译与执行投影的职责，不是再增加若干禁止句、固定 load 次数、增加预算或强制所有任务用 PPTX。后续实现须覆盖旧 Plan/事件、Skill 切换/撤权、Runtime/Local/Desktop、Data/Report/HR，以及两种 prefix 布局、两供应商协议实际请求体。这里给的是修复边界，没有声称产品已修复。

## 本轮新增验证

`node --test docs/verification/runs-c5249921-13e99c1e-20261207/paradigm-probe.mjs`：7/7 通过。验证原同版本加载的历史 reload 提示、全部 29 次加载的保留与 priorMatchingSuccess 空值、原 DeepSeek draft 的实际编译准入、完成阶段的 setup 偏好、局部 correction 的固定指令冲突、候选用户权威误标、fact-only step 的全局演示指导注入。

[探针](verification/runs-c5249921-13e99c1e-20261207/paradigm-probe.mjs)、[结果](verification/runs-c5249921-13e99c1e-20261207/paradigm-probe-results.txt)、[schema 前后结构对照](verification/runs-c5249921-13e99c1e-20261207/schema-before-after.json)。这些是缺陷刻画与请求重建，不是供应商反事实试验，不能单独证明每条提示对模型采样的因果权重。
