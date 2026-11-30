# 执行画像与评估意图优化方案

日期：2026-11-29。状态：首批实施已完成；按用户后续约束收窄为相同字段的提示编码去重。执行画像候选未通过稳定性接受条件，已撤回；仅保留评估中完全相同 canonical intent 的可逆编码去重。实际范围与证据见 [实施记录](EXECUTION-ASSESSMENT-PROJECTION-IMPLEMENTATION-20261129.md)。

后续约束优先：不得改变顶层范式，应用稳定性优先于 token 收益。因此下文新增 AssessmentIntent、拆分 assessmentProfile、调整画像选择和新增持久化绑定的设想均未实施，也不属于本轮后续自动推进范围。P0 使用隔离研究证据，不新增生产诊断系统；现有 assessmentPolicy、TaskProfile.intent、方法选择、blocking、授权和交付协议均保持原状。

## 结论先行

执行画像和评估意图应当分开优化，不能合并成一个更大的“运行画像”。执行画像回答“当前步骤应该怎样工作”，评估意图回答“本轮需要判断什么、依据什么判断、哪些结果可以阻塞提交”。两者现在都以 `TaskProfile` 的不同字段进入提示，但权威来源、生命周期和失败后果不同。

首批只评估以下两项窄候选；当前执行画像候选已撤回，仅保留第二项编码优化：

1. 在执行请求中保留一个完整 operation profile 投影，其他位置只保留稳定引用和当前步骤专属规则。
2. 在评估请求中保留现有评估语义和一份字面可读的 canonical intent；重复嵌套 intent 仅用已有编码协议引用，不新建评估意图对象或改变策略。

第二批涉及 Step 绑定和评估维度拆分的设想已因后续约束搁置，不能以提示词变短为理由推进。

## 1. 当前边界和第一个语义断点

当前系统至少有五个容易混淆的名字：

| 名称 | 所属边界 | 含义 | 不能与谁合并 |
| --- | --- | --- | --- |
| `Skill.agentLoop.executionProfiles` | Skill 声明/能力准入 | 例如 `local_script`，表示 Skill 需要哪类执行能力 | operation profile、assessment profile |
| `OperationProfile` | Runtime 工作范式 | `data_analysis`、`artifact_build`、`web_research` 等，描述工作形状、执行规则和成功证据 | Skill 能力、评估方法 |
| `TaskProfile.operations` | 阶段提示投影 | 当前阶段使用的 operation profile 集合 | 用户要求、授权边界 |
| `assessmentProfile` | 评估方法选择 | `deterministic`、`evidence_gate`、`lookup_lite`、`source_grounded`、`result_judged`、`risk_sensitive` | 用户的评估意图、交付要求 |
| `AssessmentIntent`（拟新增的内部投影） | 评估语义范围 | 本轮要判断的目标、条件、证据和阻塞规则 | operation profile |

第一个执行断点在 `executionTaskProfileForStep`：Runtime 从 Step objective、criteria、tool names、Skill names 和 source kinds 重新推断 operation profile。规划阶段已经有结构化 TaskProfile，但执行阶段仍可能从自然语言和工具集合重新分类。这样会造成两个风险：

- Step objective 的措辞变化可能改变执行画像，即使 canonical intent 和已准入绑定没有变化。
- 同一 operation profile 在一次执行请求中同时出现在 system 的 `dynamic_prompt_profile.ops`、`execution_context.operationProfile` 和 `dynamic_prompt_context.operations`。这些对象都合理，但完整序列化后形成重复。

第一个评估断点在 `selectAssessmentProfile` 和 `assessmentTaskProfile`：

- `assessmentProfile` 同时承担证据模式、是否使用规则评估、是否需要模型判断等多个职责。
- `assessmentTaskProfile` 把评估阶段标为 `intent: "execute"`，而评估器的主问题实际是“当前结果是否满足用户请求并保持在当前 Step 边界内”。
- `assessmentView` 同时带有 canonical intent、canonical run state 的决策投影、Step criteria、evaluation contract 和 assessment policy；其中部分 intent 信息重复，但不能用任意字符串摘要替换正式来源。

因此真正要修复的不是“提示太长”，而是同一信息在多个阶段拥有副本，以及“评估做什么”和“评估用什么方法”没有清楚分层。

## 2. 现有测量证据

2026-11-28 的提示去重研究使用 147 个受控调用样本：解析 33、规划 37、执行 64、评估 13。统计的是序列化请求字符和项目启发式 token，不是 provider tokenizer、费用或模型质量。

| 候选 | 受影响样本 | 单请求字符减少 | 启发式 token 中位数 | 判断 |
| --- | ---: | ---: | ---: | --- |
| 执行框架已知重复 | 61 | 1,815–2,027 | 506 | 已有独立窄改，保留其边界 |
| 执行 operation profile 重复 | 61 | 924–1,564 | 391 | 值得推进，必须保持 system/context 职责差异 |
| 评估 intent 重复 | 13 | 1,287–2,901 | 684 | 收益明显，但涉及视图完整性，先做投影审计 |

执行画像候选的控制变体删除了 `execution_context.operationProfile` 和 `dynamic_prompt_context.operations`，保留 system 中的完整 operation profile；每个样本被删值均可由保留路径逐项恢复。评估候选删除的是重复的嵌套 intent 投影，保留正式 canonical intent。两类数字都只是隔离组装结果，不能相加为真实 Run 节省。

已完成的规划画像去重只针对 planning 请求，不能直接推导 execution 或 assessment 请求可以使用同样的删除规则。执行框架去重也只处理完全相同的 tool policy 和 projection intent，不能扩大为通用引用池。

## 3. 目标模型：两个正交轴

### 3.1 执行画像只描述当前工作的做法

执行画像应由以下结构组成：

| 部分 | 内容 | 权威来源 |
| --- | --- | --- |
| `operation` | profile id、版本或内容摘要、工作范式 | Runtime 结构化任务理解或已准入 Step |
| `stepScope` | Step id、role、targetIds、artifact kind、source need、delivery surface | Canonical State 和 Step binding |
| `rules` | 当前阶段真正适用的 execution rules | 已选 operation profile + 当前步骤专属 Runtime discipline |
| `successEvidence` | 工作结果应留下的证据类型 | operation profile，受当前 evidence contract 限定 |
| `references` | 被省略副本的稳定引用 | Runtime 生成，不由模型提供 |

完整规则只应在一个模型可见位置出现。当前建议保留 system 中的 `dynamic_prompt_profile.ops` 作为执行画像的完整 owner，因为它处于稳定的 system contract 区域；`execution_context` 只保留当前步骤的动态事实、阶段专属纪律和 profile reference。内存中的完整 TaskProfile、operation profile 和事件不删除。

### 3.2 评估意图只描述当前要判定的事情

建议建立内部 `agentloop.assessmentIntent/v1` 投影，第一阶段不要求立即新增持久化列：

```json
{
  "schema": "agentloop.assessmentIntent/v1",
  "scope": "fact_result|user_delivery",
  "question": "request_match|evidence_sufficiency|delivery_evidence|decision_binding",
  "criterionRefs": [{"id": "...", "targetId": "...", "basis": "user_requirement|necessary_condition|execution_method"}],
  "evidenceMode": "none|runtime_receipt|source_grounded|claim_dependency",
  "judgmentMethod": "deterministic|model|hybrid",
  "blockingPolicy": "user_requirement_only|admitted_runtime_gate|advisory",
  "legacyProfile": "result_judged"
}
```

`legacyProfile` 是兼容投影，不是新的语义权威。建议映射为：

| 既有 `assessmentProfile` | 评估意图中的主要维度 |
| --- | --- |
| `deterministic` | receipt/结构事实，规则方法 |
| `evidence_gate` | runtime receipt，准入交付门槛 |
| `lookup_lite` | 有界读取事实，规则方法 |
| `source_grounded` | source evidence + model judgment |
| `result_judged` | request match + model judgment |
| `risk_sensitive` | request match + risk-sensitive model judgment |

这样可以保持旧事件、旧数据库值和旧 Plan 可读，同时避免把“来源充分性”“用户回答是否正确”“工具回执是否存在”塞进一个 profile id。

## 4. 分阶段优化方案

### P0：先建立可复核的画像账本，不改行为

为每次 planning、execution、assessment 模型请求记录内部诊断信息：

- profile/intent 的来源、id、版本或 digest；
- 每个完整投影出现的位置及字符数；
- 被判定为重复的字段及其保留路径；
- `assessmentProfile` 选择原因，以及是否由 evidence shape 触发 fallback；
- system、runtime context、message、tool schema 的独立字符和 provider usage（若有）。

账本只用于诊断，不进入模型提示，也不由模型提交。先用现有 147 个样本补齐无画像、多画像、Skill practices、HIL、恢复和两种 context envelope 的分层统计。

### P1：执行画像单一投影

实施范围限定在模型提示投影，不改变内部对象或公共 API：

1. 保留 system 中的完整 `dynamic_prompt_profile.ops`。
2. 在 `execution_context` 中将与 operation profile 完全相同的 `operationProfile` 和 `dynamic_prompt_context.operations` 替换为 reference/identity；只保留当前步骤专属字段，例如阶段证据纪律、可见目录约束、依赖上下文和工具回执策略。
3. 仅在结构化序列化结果完全相等时去重。自定义策略、不同 profile id、不同 phase、不同 practices 或不同 artifact kind 产生差异时保留两份并记录原因。
4. 保留 `topLevelPrompt`、execution rules、success evidence 的原顺序和完整文本；不做自然语言摘要，不把 execution profile 与 Skill `executionProfiles` 混在一起。
5. 对旧恢复输入和历史 context 保持原样读取；去重只影响新模型请求的 projection。

这一阶段的回归重点是“可恢复且不改语义”：被删对象必须能从单一 owner 和 reference 恢复，工具目录、toolChoice、输出上限、授权、Result/版本身份、事件和 Assessment 输入保持不变。

### P1：评估意图单一投影（原设计，新增结构部分已搁置）

本轮仅实施 canonicalRunState.intent 的相同值编码引用；下面第 1、3 项的新结构与策略重排不实施，其余评估语义维持原状。

1. 从 canonical intent、Step targets、criteria basis、evaluation contract、evidence contract 和当前 `assessmentProfile` 生成 `AssessmentIntent`。
2. `assessmentView` 保留一份正式且可读的 canonical intent/user authority；删除重复的 nested intent 仅限于经过 schema、引用和诊断消费者审计的投影字段。
3. `assessmentPolicy` 不再单独生成一套与 intent 竞争的“评估要求”，而是由 `AssessmentIntent.scope/question/blockingPolicy` 投影得到。
4. `assessmentProfile` 继续作为旧兼容字段和方法选择结果；它可以因真实 evidence shape 改变方法，但不能改变用户请求范围、target ownership 或 blocking policy。
5. 评估器仍必须逐项处理 admitted criteria、claim dependencies、evidence references、当前 artifact version 和 open concerns。缩短上下文不能删除这些身份与证据。

评估模型仍应收到清楚的两层问题：

- 用户交付：是否回答原始请求、范围和明确要求；
- 中间事实：是否发布下游所需的可复用事实、来源和未解决缺口。

`execution_method` criterion 只能作为方法观察或 advisory，不能因为模型没有复述内部方法就阻塞一个已经满足用户请求的答案。Runtime receipt、文件版本和权限校验仍由确定性边界负责。

### P2：把执行画像身份绑定到已准入 Step

在 P1 验证稳定后，再考虑给 `StepExecutionBinding` 增加版本化的 profile reference，或等价地在现有 binding/semantic frame 中保存：

```text
operationProfileId + profileRevision/contentHash + selectionSource
```

执行和评估优先消费该绑定；只有旧 Plan 缺少绑定时才从 objective/tool names 回退推断，并在诊断中标记 `legacy_inferred`。这一步的主要收益是防止 profile 漂移，不是继续压缩 prompt。

迁移要求：旧 `stepExecutionBinding/v1`、旧 Plan、历史 Run 和 report-agent 的读取器必须继续可读；新字段只能追加，不能把未知 profile 当作授权或默认放行。

### P2：拆分评估方法与评估范围

只有在真实样本证明 `assessmentProfile` 的优先级存在误判后，才实现正交方法选择：

- `scope`: `fact_result` / `user_delivery`；
- `judgmentMethod`: `deterministic` / `model` / `hybrid`；
- `evidenceMode`: `runtime_receipt` / `source_grounded` / `claim_dependency`；
- `riskMode`: `standard` / `risk_sensitive`。

现有 `selectAssessmentProfile` 中，`model_judged` criterion 的判断优先于 `risk_sensitive` 文本匹配。需要先用真实高风险且需要模型判断的样本确认这是否是预期优先级，再决定是否调整；不能凭字符串命中就改变评估器。

## 5. 明确不推进的方案

- 不把 Skill `executionProfiles`、operation profile、assessment profile 合并成一个枚举。
- 不删除用户原文、HIL 选择、当前 Skill 正文、工具 schema、Result/调用配对、artifact version 或 evidence reference。
- 不用通用跨块引用池替代小范围确定性投影；已有研究中 147 个样本有 49 个在通用引用变体下反而变大。
- 不把 `source_grounded`、`result_judged` 等方法名当成用户的评估要求，不因 profile 变短而删掉 answer scope、business facts、delivery acceptance。
- 不用“工具执行成功”“文件存在”“摘要非空”替代事实正确性和交付验收。
- 不立刻把旧 `assessmentProfile` 重命名或迁移为新 schema；先做兼容投影和旧数据回放。
- 不把 profile 优化包装成减少模型轮次或修复预算失败的方案。轮次、失败和重复调用必须在真实 Run 中单独测量。

## 6. 验证矩阵和退出条件

### 6.1 投影不变量

- 无 profile、单 profile、多 profile、不同 artifact kind、不同 practices：完整 owner 唯一且可恢复。
- 自定义 execution strategy、不同阶段 instruction、不同 projection intent：差异保留，不误删。
- Result 复用、source refresh、HIL amendment、recovery/restart、旧 Plan：身份和 binding 不变。
- assessment intent 在工具结果形状变化时保持 scope、criterionRefs、targetIds 和 blockingPolicy 不变；仅允许 judgment method 按明确证据切换。
- 相同文本但不同来源、不同 Result、不同 version、不同 target：不做合并。

### 6.2 行为回归

内核 focused tests 至少覆盖：

1. execution profile projection round-trip、上下文两种放置方式和 tool schema 不变；
2. assessment intent 的 fact_result/user_delivery、空结果/NULL/零值、source gap、artifact receipt、claim dependency 和 contract issue；
3. deterministic/evidence_gate/lookup_lite 与 model assessor 的选择边界；
4. assessment reuse 的 signature，确认 profile 方法变化不会错误复用旧判断；
5. 旧事件、旧数据库 assessment profile、旧 Plan 重开和 terminal commit。

应用消费路径至少包括 data-agent 的普通 SQL、Result 复用绘图、source refresh 和 HIL；report-agent 的来源分析与文件交付；Desktop 和 multi-runtime 的文件产物、重启和 fresh Run。若不能运行某个应用，必须明确记录为未验证。

### 6.3 真实收益指标

成对 A/B 必须固定模型、任务、工具和数据，分别记录：

- provider input/output/cache tokens、请求体字符、总耗时和首 token 延迟；
- 模型回合、工具调用、重复读取、评估重试和 assessment reuse；
- approved、false reject、false accept、未验证范围和用户要求覆盖；
- Result、artifact path/version/hash、evidence reference、权限和 target ownership；
- 旧 Run/新 Run 的事件和终态差异。

输入缩短只有在业务正确率、证据绑定和交付验收没有回归时才算收益。只通过 prompt round-trip 或规则测试不能宣布优化完成。

## 7. 推荐执行顺序

1. 先补 P0 账本和分层测量，锁定 profile 的实际重复位置。
2. 独立实现 execution profile 单一投影，沿用现有 exact-equality projection 方式；完成内核回归和 SDK wire 对照。
3. 再实现 assessment intent 投影，先保留 canonical intent、criteria、evidence refs 和 evaluation contract 的完整权威链；只删除确认重复的 nested intent。
4. 用 data-agent 和 report-agent 的成对真实 Run 验证，再决定是否添加 Step binding 字段。
5. 最后根据真实误判样本决定是否拆分 assessment method/risk/scope；没有明确收益或错误案例就停在兼容投影层。

本方案的退出标准是：重复投影有稳定净节省，模型可见语义可逆，评估范围和交付验收没有扩大或缩小，旧数据和下游消费可读，并且真实 Run 没有新增错误重试、错误放行或错误拒绝。

## 8. 参考实现位置与既有证据

- 执行画像生成：`packages/agentloop/src/runtime/operation-profiles.ts`、`packages/agentloop/src/runtime/run-service.ts`。
- 执行上下文装配：`packages/agentloop/src/runtime/execution-context-policy.ts`、`packages/agentloop/src/runtime/dynamic-prompt.ts`。
- 执行框架投影：`packages/agentloop/src/runtime/step-execution-strategy.ts`。
- 评估选择与模型上下文：`packages/agentloop/src/runtime/run-service.ts`、`packages/agentloop/src/planning/assessor.ts`。
- 评估契约和证据身份：`packages/agentloop/src/planning/contracts.ts`、`packages/agentloop/src/planning/evaluation-contract.ts`、`packages/agentloop/src/planning/assessment-evidence-references.ts`。
- 已完成的规划画像研究：[PLANNING-PROFILE-DEDUPLICATION-20261128.md](PLANNING-PROFILE-DEDUPLICATION-20261128.md)。
- 已完成的执行框架研究：[EXECUTION-FRAME-DEDUPLICATION-20261128.md](EXECUTION-FRAME-DEDUPLICATION-20261128.md)。
- 提示去重样本与测量：[.workspace/prompt-dedup-study-20261128/REVIEW.md](../.workspace/prompt-dedup-study-20261128/REVIEW.md)。

本文保留研究设想供追溯；实际代码仅采用已有评估编码协议的相同值引用。执行画像和 P2 均未落地，验证范围以实施记录为准，不宣称应用整体兼容验收完成。
