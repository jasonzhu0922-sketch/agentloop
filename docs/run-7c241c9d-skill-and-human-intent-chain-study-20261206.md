# Run 7c241c9d：Skill 加载与人工确认后的目标一致性

2026-12-06，北京时间。本轮是原 Run 的完整链路诊断与可复现验证，未修改内核实现、原 Run、用户选择、应用配置或安装包，未重启服务，未新发起供应商请求。不能把本轮诊断测试通过表述为问题已修复。

## 结论

这次不是 `discovered:` 前缀不能加载，也不是一开始没有找到 PPTX Skill。原 Run 正确发现并校验了 `pptx`，正确识别输出格式为 PPTX，并将其选入计划。第一次加载发生在仅绑定 `research` 的事实提取叶，返回笼统的 `NOT_FOUND`；相同的 `discovered:pptx` 在后续制作叶成功加载。

随后，模型把叶级不可加载解释成 Runtime 未安装 PPTX Skill，发起改变交付形式的人工选择。用户明确选择 HTML；回答和 exact/required 决策都已持久化，但响应处理只恢复旧 Step，没有修订 canonical intent 和 Plan。事实叶生成了 HTML 候选；制作叶随后读到了 HTML 选择，仍按旧计划生成 PPTX。最终 Run 标记 completed，只注册了一份 PPTX。

两个故障边界连续放大：**步骤可用性没有得到准确解释 → 错误能力前提引发交付变更 → 用户的变更没有进入执行合同 → 旧计划重新主导执行。** 最终文件存在不能证明遵守了用户的最新选择。

## 证据与复现

Run：`7c241c9d-f009-4aa6-8598-d3da300f5803`。读取了完整 1502 条归档事件、11 份 canonical revision、原计划的两个叶、HIL 请求/回答、恢复决策和注册产物。主要归档目录位于 `apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/dde5560b2ea88ce9c3eac461bb0596679a1909588bd8d370aa21e9a3e76e4185/`。

有界摘录及统计：[evidence.json](verification/run-7c241c9d-20261206/evidence.json)。当前源码指纹：[source-manifest.json](verification/run-7c241c9d-20261206/source-manifest.json)。探针：[causal-probe.mts](verification/run-7c241c9d-20261206/causal-probe.mts)。

| seq | 时间 | 可直接确认的事实 |
| --- | --- | --- |
| 19 | 21:04 | Resolver 识别为制作游戏推介演示文稿，kind=presentation；未填写 deliverable.format |
| 29–30 | 21:04 | `discovered:pptx` 发现、包摘要校验成功 |
| 41–43 | 21:04 | understanding.format=pptx；候选有 research 与 pptx |
| 76–82 | 21:04 | 两叶计划通过；outcome.1 是事实提取，只绑定 research；outcome.2 是 PPTX 制作，绑定 pptx、research |
| 124 / 137 | 21:04:52 | outcome.1 调用 `load_skill("discovered:pptx")`，失败 `NOT_FOUND: Skill not found` |
| 183 / 202 | 21:05:12 | 模型据此提出“Runtime 中没有注册 pptx”，让用户选择 HTML、Python PPTX 或 Markdown |
| 204–207 | 21:05:52 | 用户选择 `["html-deck"]`；decision exact/required，stepId=outcome.1；恢复决策是 resume_step |
| 227 / 239 | 21:05:58 | 尝试另一个目录中不存在的 `html-ppt`；失败时提示当前仅授权 research |
| 255 / 270 | 21:06:02 | `load_skill("discovered:research")` 成功，直接反证前缀普遍失效 |
| 546 | 21:07:46 | 事实叶结果获批准；包含 HTML 候选的观察与设计稿摘要，没有变成正式 HTML 交付目标 |
| 552 / 566 | 21:07:50 | 制作叶目录包含 pptx；模型明确提及用户选择 html-deck，接着说“当前步骤要求使用 pptx Skill 构建 .pptx” |
| 578 / 581 | 21:07:50 | 同一个 `discovered:pptx` 加载、激活成功 |
| 1502 | 21:13:06 | Run completed，最终回复 PPTX；归档注册产物只有 PPTX |

## 1. 身份解析没有出错，授权失败的语义丢失了

链路是：SkillService 发现包 → Run 候选选择 → Planner 绑定各叶 → RunService 构造步骤 Grant → loader 按精确 ID/name 解析 → 检查 allowedSkillIds → 激活。

`skills/skill-identity.ts` 的 `buildSkillReferenceMap` 同时登记 Skill ID 和 name。当前源码加原 Run 的两个不可变包实测：

| 输入 | outcome.1 的授权集合 | outcome.2 的授权集合 |
| --- | --- | --- |
| research / discovered:research | 均成功 | 均成功 |
| pptx / discovered:pptx | 均返回 NOT_FOUND | 均成功 |

因此，移除前缀、给 executor 注册 Skill 别名或自动放宽所有步骤的 Skill 权限，都没有修复这个故障的依据。

首次确定的信息损失在 `tools/skill-loader.ts:71`：身份存在但不在当前 Grant 时，直接 `notFound("Skill")`。而前一轮修复的目录纠正提示位于 `skill === undefined` 分支（同文件 63–69 行），这次走的是另一条分支。第一条错误既没有当前授权候选，也没有说明拒绝属于当前步骤。

隔离本身符合当前契约：`run-service.ts:4054–4142` 从 activeStep.skillIds 构造 stepSkills 和 allowedSkillIds。制作 Skill 没有被事实叶授权，不代表整个 Run 没有该能力。执行上下文还投影 downstreamPlanSteps，未来制作叶的目标可见，也不等于其能力在当前叶可调用。

`load_skill` 的成功加载、工具激活和包可用性是三个不同事实。错误诊断应保留这些边界，同时继续隐藏未授权目录，不能通过详细报错泄露其他用户或未授权 Skill。

## 2. 用户选择没有丢，目标修订根本没有发生

原 HIL 问题明确描述 HTML“不是 .pptx 可编辑文件”。选择 html-deck 表达的是替换交付形态，不能只视为保持 PPTX 目标下的技术路线选择。问题中“Runtime 没有注册”的前提未经证实，但该前提错误也不能自动撤销用户已经提交的明确选择。

实际响应链路：

```mermaid
flowchart TD
  A[用户选 HTML] --> B[保存 human_loop_responses]
  B --> C[保存 exact / required decision]
  C --> D[RunService.respondHumanLoop]
  D --> E[resume_step 恢复事实叶]
  E --> F[生成 HTML 候选和事实摘要]
  F --> G[旧制作叶仍要求 PPTX]
  G --> H[制作并交付 PPTX]
  C -. 缺少已执行的转换 .-> I[修订 intent / target]
  I -.-> J[重编译并准入剩余计划]
```

`HumanLoopRepository.respond` 在 `runtime/human-loop.ts:90–119` 校验并保存回答，生成决策事件。随后 `RunService.respondHumanLoop` 对这类 origin=tool 请求，在 `run-service.ts:1196–1217` 提交 resume_step。这里没有 `amendCanonicalIntent`、新 TaskUnderstanding 或 Plan 重准入。

11 个 canonical revision 的 reason 依次是 intent_initialized、plan_admitted、两个叶的开始/评估/发布、交付绑定及终止；**所有 intent.revision=1、amendments=0、understanding.format=pptx**，Plan.version 也始终为 1。

现有普通执行中补充消息另有完整的语义修订链：`run-input-decision.ts` 将消息分为 answer/amend/clarify/cancel；`run-service.ts:3795–3887` 调用 amendCanonicalIntent、重选 Skill、规划剩余工作、Admission、独立评审并提交版本。HIL 回答没有接入这一链路。

这也解释了为什么仅加强“遵守最新用户选择”的 Prompt 不足：上下文中的 userAuthority 是新选择，currentPlanStep 和 canonical target 还是旧目标。要求执行模型自行调和这两套服务器事实，不能得到可靠一致性。

## 3. HIL 的机械归属与语义作用域错位

此次决策的 stepId=outcome.1，只是问题发生在事实提取叶；其实际语义却影响整个 game-pitch-deck 交付目标。

`decision-ledger.ts:113–118` 在 assessment 时按 planId/stepId 筛选必需决策。到了 outcome.2，outcome.1 上的选择不会成为该叶的 decision-binding assessment。探针已用真实 commit 验证这一点。

即使处于匹配作用域，现有 decision assessment 主要是“外部证据冲突观察”，保留原 assessment.approved，显式冲突为 nonblocking。它也不会把 HTML 选择编译成 delivery target 或撤销 PPTX 结果条件。把这个 sentinel 简单改成一律 blocking，只会在错误旧目标上制造循环拒绝。

`resume.mode` 的 continue_step/replan_step/recovery_review 是恢复策略提示，不能表达“替换哪一个输出目标、哪些条件被用户撤销”。当前普通 tool-origin 响应也没有按 replan_step 实现一条目标变更分支；不能只把本次 mode 字符串换掉就声称已修复。planner/recovery origin 另有专门协调路径，不应混同。

## 4. 需要区分的上游和放大因素

**前一轮格式修复这次已生效。** seq 41 的 format 是 pptx，没有再被输入设计稿.md 污染；PPTX 也在候选和制作叶。第一轮 af08db9f 的 executor-as-Skill 问题与本次 step-scope 问题不同。

**格式仍有多个表达位置。** 本次 Resolver deliverable 未写 format；`understandTask` 推出顶层 format=pptx，但 deliverables/artifactTargets 来自原 Resolver 对象，target 上没有同步出 format。制作叶又自行写入 PPTX objective 和 resultRequirements。这是多处派生状态需要一致维护的风险；它不是第一次 NOT_FOUND 的原因，也不能从这一样本推断所有多输出格式都错。修订机制应按 target 精确更新，不能把一个全局 format 覆盖到全部输出。

**证据生产者标签可能诱导额外加载。** 事实叶的 explicit_caveats 同时绑定 load_skill 和 read_source；`step-execution-binding.ts:828–834` 声明加载 Skill 可 produces explicit_caveats。模型 seq 124、227、255 的理由均提到为 explicit_caveats 加载 Skill。读取工作流指令本身不等于已经取得“设计稿缺少哪些业务事实”的证据。该建模值得单独审查；现有探针没有证明它是本次加载行为的唯一原因，也未证明 Runtime 强制必须调用两个生产者。

**同一叶的职责发生漂移。** 事实叶实际完成 HTML 构建及观察，但 targetIds=[]；HTML 因而只是候选工作产物。Run 授权的通用工具可用性不等于它已拥有新的正式交付目标。扩大工具限制不能替代正确修订目标和职责。

**模型没有忘记 HTML。** seq 566 的结构化调用理由仍明确提及 html-deck，并选择服从旧制作目标。这是可观察事实；没有原始完整供应商 HTTP 正文，不能证明模型内部为何赋予旧目标更高权重，也不能把它归因于某个模型固有能力或 prefix cache。

## 5. 修复应恢复的契约

### 当前步骤的拒绝不能被解释成全局缺失

保留精确身份解析和步骤隔离。对 Skill 加载失败提供有界、当前作用域内的诊断：当前步骤不可加载、当前可加载身份、失败未产生激活效果。未知名字和不在当前授权范围时都应避免引导“未安装”的推断；不必暴露未授权身份是否真实存在。顶层 NOT_FOUND 可以兼容保留，附加可选结构化状态，旧消费者仍能读取既有错误码。

如果要提示“该工作属于后续叶”，提示必须来自当前用户有权访问的已准入计划，不能自动加载未来叶的 Skill、扩大 Grant 或根据名字猜绑定。

### HIL 的交付变更必须进入同一目标修订链

将问题发生位置与答案作用域分开。新问题可以用可选类型化元数据声明作用于当前 Step、指定 delivery target 或整个 Run，以及选项只是补参数、批准操作，还是提出输出变更；字段只表达变更提案，不能直接授予工具权限。

对影响目标的回答，按“原问题 + 被选选项 + 回答 + 当时 target/intent revision”构造可信用户输入，复用现有 amendment、计划准入与提交机制。不能只把选项 ID `html-deck` 作为孤立文本，也不能用 `includes("html")` 等关键词直接改 format。

需要同时完成：

1. 版本化更新目标的 purpose/format/输出属性，保留稳定 target ID 与仍适用的来源要求；本例保留“基于同一设计稿推介游戏”，替换 PPTX 形式要求。
2. 重编译当前剩余职责、Skill 候选/绑定、结果条件、产物验证和 presentation practice；撤销已被明确替换的 PPTX 义务。
3. 保留已读取来源、已发布事实 Result、工作产物和效果记录；HTML 候选要依当前目标接受或修复，不能仅因存在文件就算完成。
4. 在新目标和剩余计划成功提交后恢复执行；失败时保留用户回答并停在待协调状态，不能默默继续旧 PPTX 计划。
5. 按 response ID 去重、校验 expected revision，并与计划版本提交一致；进程重开、重复提交或恢复重试不得再次应用或覆盖更新后的选择。

普通的主体选择、参数补全和操作批准不一定需要重规划。类型化作用域明确、没有改变目标的正常路径应沿用现有恢复；旧问题缺元数据且可能影响目标时，需用原问题与回答做语义协调，不能静默默认成 continue_step，也不能把所有确认一律变成完整规划。

### 检查一致性，而非掩盖冲突

恢复执行前，检查已接受的用户变更是否已应用到当前 target/plan revision。检查失败要指出未完成的状态转换，而不是在执行末尾重复要求 PPTX 或让模型另问一次同样的问题。不能通过放宽格式验收、自动批准 HTML 为 PPTX、隐藏失败或保留旧状态来获得 completed。

## 6. 兼容范围与后续验证矩阵

这些修复会经过内核的 loader 错误、HIL schema/answer、Run input、canonical intent/target、Planner/Admission、Skill 生命周期、产物协议和历史重开，消费方包含 Multi Runtime Host/Router/Web、Local Runtime、Desktop，以及 Data/Report/HR Agent 的独立内核集成。

字段应保持可选；旧 HIL JSON、旧错误码、旧 Plan/Run 和 ID/name 加载继续可读。旧回答不能依赖重新点击才能生效，也不能批量重写已完成历史 Run。target 变更不能扩大来源、目录、连接器、命令或账户权限，旧已交付产物须保留原始来源与接受范围。

最低需要覆盖：

| 消费路径 | 应验证的行为 |
| --- | --- |
| loader → Grant → activation | 同一 Skill ID/name 等价；未绑定步骤拒绝且不激活；候选提示不泄漏未授权目录；下一合法叶正常加载 |
| tool HIL → 用户回答 → amendment → Plan | PPTX→HTML 等语义替换真正更新目标，后续不回到旧格式；普通参数选择仍可直接恢复 |
| 多目标与依赖 Result | 只替换被选择目标；其他目标与来源要求保持；既有事实复用，不重复读取或执行 |
| 恢复、重开和并发 | 回答一次应用；旧格式条件失效；旧记录仍可读；过期回答不得覆盖新 intent |
| 产物与终态 | 已有 HTML 经新目标接受；PPTX 文件存在不能冒充 HTML 选择已兑现；所有终态消费同一目标版本 |
| Prompt/代理/模型编码 | 新目标及 Skill 更新下次请求生效；动态答案不进入稳定前缀之前；两种非 legacy 布局、两个供应商协议的实际发送体和新旧代理兼容 |
| 下游应用 | Multi Runtime/Local/Desktop 类型检查与真实选择后重开；Data/Report/HR 的选择/约束修改消费流程，无法运行的明确标未验证 |

不能用更换默认布局、稳定旧 Prompt、增加预算、模糊匹配 Skill 或增加 HTML/PPTX 专属 Runtime 分支代替上述修复。

## 7. 本次实际验证与量化边界

6 项诊断探针全部通过：原归档正向发现、同 ID 跨步骤成败对照、原不可变包与当前 loader 的 ID/name×Grant 对照、HIL 与全部 canonical revision 对照、真实内存数据库的 HIL 持久化、下游 decision assessment 作用域对照。它们刻画当前故障，不是修复后的回归门槛；未来修复改变诊断行为时应更新探针。

另运行既有测试：typed HIL request、executor ID 纠正、模型暴露的 HIL schema 共 3 项通过。`accepted selection, form and confirmation survive resume, independent assessment and replacement repair steps` 失败在 human-loop.test.ts:368：预期 assessment 调用 2 次，实际 0 次。本轮没有修改内核和既有测试，未做该失败的独立基线归因；不能把该测试记为用户权威在评审/修订链完整通过。

原 Run 用时 527.026 秒，含约 40 秒等待人工回答。34 次模型请求全部有唯一 providerRequestId 和 reported usage：输入 2,200,216 tokens，输出 47,336，cache read 793,600（输入的约 36.1%；明细覆盖 34/34）。这些是全 Run 累计值，不是单请求窗口大小，也没有扣除缓存读来声称它不占上下文。

执行阶段共 30 次请求，两个叶分别 10、20 次；完整请求另有 4 次 planning。没有反事实供应商重跑，不能把全部耗时和 token 都归给这两个故障，不能量化修复后的节省比例。已观察到的额外工作包括无必要的制作方式 HIL、额外 Skill 尝试、HTML 候选生产，然后又生产 PPTX。

本轮没有重新渲染最终 PPTX 或验收游戏内容；记录中的 accepted 主要是路径、非空、完整性和字节可读观察，不能外推视觉质量。未执行新的应用业务链路、服务更新或真实模型对照。当前结论是根因已用原记录和源码探针定位，修复方案与兼容验证范围已明确，产品问题尚未修复。
