# 产物统一链路的轻量交付审查

日期：2026-11-28。原则：**目标一致、检查诚实、轻量交付、反馈迭代**。范围：审查并实施当前工作区的轻量交付优化。实现与最新验证见 [轻量交付实施记录](ARTIFACT-LIGHT-DELIVERY-IMPLEMENTATION-20261128.md)；以下复现部分保留修复前事实。

## 1 目标与完成含义

默认工作方式是完成一轮可用产物，向用户交付；用户检查并补充信息后继续修改。Run 完成表示本轮请求已得到回应和交付，不表示每个观点都经过独立审计，也不代表用户已经最终确认。

统一链路应统一目标、当前产物及检查的含义，不把所有目标属性变成强制证明义务。生产阶段仍应按要求认真完成，已知重要问题应修正或如实说明；普通质量不足、额外证明缺失及检查器不可用不能自动引发反复重写或系统级 HIL。

硬约束继续保留：授权与执行权、真实文件存在且可取得、目标及文件版本绑定、真实操作结果、用户明确要求的交付前强制验证。无法生成用户要的文件、内容明显答非所问或已确认文件损坏影响使用，应明确失败或提供可取得的部分成果，不包装成完整交付。强制验证需由当前请求及已接受修订支持，不能由模型自报 blocking=true 或一句“专业报告”自行建立。

## 2 已有基础应保留

- Assessor 的 assessmentPolicy 已是 user_request_match，明确禁止把额外证明、Skill QA、独立质量检查当作拒绝切题回复的理由。
- CriterionBasis 已区分 user_requirement、necessary_condition、execution_method；执行方法不会自动变成用户义务。
- StepResultCommitter、TerminalCommitter、completionCaveatReasonCode 已有带说明交付路径；无需增加第二套完成状态或旁路提交器。
- 原始请求、accepted amendments/HIL 与 canonical targets 保留目标权威；path/version/hash 约束防止串文件或拿旧证据冒充当前验证。
- conversation reconstruction 已支持 refine_prior/correct_prior、published Result 与 prior_result；应扩展复用与局部修改验证，不另建反馈子系统。

## 3 首要优化：阻止检查和规划增加脆弱性

### 3.1 恢复新契约下的轻量评估边界

位置：planning/assessor.ts 的 classifyCriterion；planning/evaluation-contract.ts；runtime/step-result-committer.ts、terminal-committer.ts。

**已复现**：同一切题候选，增加一个 Planner 推导的“独立 pixel-perfect 质量证书”条件。Assessor 明确判定该条件不来自用户。旧路径 approved=true、该条件 blocking=false；冻结契约路径 approved=false、blocking=true、failedBoundary=revise_plan。

直接原因是 classifyCriterion 只有 contract===undefined 时才允许 contractIssue 形成 advisory；新路径把所有已冻结模型条件的强制性一并固定。上游误加条件因此会被提交器忠实执行，不能靠给最终提交增加一个“强制成功”分支修复。

优化：在准入和评估的同一策略中区分真实用户义务与系统推导检查。冻结身份、来源和已经成立的强制语义，不能把推导条件冻结成不可纠正的用户要求。对误加条件保留原始提案、contractIssue 与实际判断，允许非阻塞交付；不任意豁免授权、文件绑定或用户确实要求的强制验证。不能简单把所有 contractIssue 一律放行，也不能只改 Assessor 而保留提交器的相反规则。

验收：未请求的证书/审美/来源审计不阻止首次交付；用户明确要求验证后再交付时，缺验证仍被准确处理；重开数据库及最终提交保持同一决定。

### 3.2 检查按目标和当前文件绑定，避免同格式条件串用

位置：tools/computer-tools.ts 的 verify_artifact_acceptance.execute。

**已复现**：A、B 均为 HTML；A 要离线自包含，B 允许外部样式且只要求路径存在。检查 B 时，工具以 artifactMatchesExpectedTarget 的格式匹配筛选 requirements，把 A 的 self_contained_resources 加给 B，导致 B 的工具 verdict=rejected。

这次最小复现证明的是工具错误套用条件及 verdict，不据此宣称整 Run 已被误拒绝。即便下游能忽略额外检查，错误回执仍可能诱发模型重写或改变策略。

优化：用 Runtime 已保存的 canonical artifact binding / 当前候选选择对应目标，随后应用该目标的检查；一个文件若被明确绑定多个目标，则只合并这些目标。未绑定的过程文件可独立检查，但不能仅凭后缀套上所有同格式目标。输入接口应保持简单，不要求模型再手工维护一套易错的 targetId/path/version 三元组。

验收：同格式不同目标不互相施加条件；明确的多目标绑定仍覆盖各自要求；未绑定文件不能自建正式交付身份。

### 3.3 把“需要生产”与“必须独立验证”分开

位置：planner.ts 的 resultRequirements、parseResultRequirements、criterionBlockingByGoal；admission.ts 的默认文件 evidence contract；evaluation-contract.ts 的编译方法。

当前风险：Planner 输出 blocking 布尔值和自由描述，checks 非空就把整项变成 deterministic；标题条件只绑定 HTML 边界即可编译。另一方面，format_matches_request 被统一追加；未知格式缺解析器时可能在文件生产前拒绝，而实际仍有能力生成和下载该文件。恢复过程中 inheritTargetRequirements 持续保留阻塞条件，会放大最初的错误政策。

优化：

1. 用户要求约束生产目标，检查说明已观察的属性。声明“中文标题”不等于声明“必须用独立检查器证明标题后才交付”。
2. 检查默认只对其已知证明范围负责；标题、金额、布局等内容不因绑定一个静态 check 就被宣布已验证。范围不足时保留内容目标及未验证说明，无需自动再加一个模型审计关卡。
3. 普通任务缺少可选解析/渲染工具仍可生成并交付，说明未进行哪种检查；检查器故障不解释为文件错误。已确认实际格式错误、缺文件与纯粹缺工具分别处理。
4. 强制检查的来源在准入处明确，复用已有 basis/criterion/status 字段，优先减少策略分叉；不新增面向用户的模式开关，不靠扩大正则关键词把“验收”一词变成全任务强检。

验收：增加或移除无关/可选 Provider 不改变普通任务的可交付性；实际检查失败仍保留；只检查语法时不会宣称数值/标题经过独立验证；显式强制验证不因 caveat 被伪装为完成。

### 3.4 优化规划纠错，不机械修复自然语言

位置：planner.ts 的 owner 校验与 repair 去重；admission.ts 的 canonical 目标归属。

216f5618 的前置步骤无交付目标，却给最终文件声明 resultRequirements，两次相同错误后 HIL。已经补充精确字段诊断，但真实复验尚缺。

优化：源事实要求留在 requiredFacts，最终产物属性留给 owner，普通文件尽量在同一生产 leaf 内完成取数、生成及必要检查。对结构与命名空间错误返回精确的输入路径及当前合法集合，在现有预算内纠正。前置步骤携带最终属性时，不按文本猜测并自动搬运条件；确保原用户目标仍传递后重新生成合法结构。resultRequirements=[] 本身不是失败：只要原目标与用户属性仍在，不能再加“数组必须非空”的门槛。

不为系统内部 owner 错误要求用户懂技术或无限确认重试；达到真实预算仍失败时给出清楚的未完成说明并保留可用成果。HIL 仅在确实需要用户提供业务选择、必要输入或授权时使用。

### 3.5 优先恢复检查或续接，避免重写正确文件

位置：assessor.ts failedBoundary；现有 GoalGap/recovery；step-result-committer.ts 的 caveated publication。

检查可选但不可用：记录未验证、交付当前版本；不创建要求修改文件的 Gap。检查强制且暂时不可用：仅恢复依赖、重试检查或更换已授权验证路径，有限次数；不把失败误归因产物。已观察到影响交付的问题：进行有界局部修复，保留当前文件及历史版本。重复无新证据不反复评估相同候选。

既有 claimDependencies 可解释重要矛盾，但不扩成每条文件断言的强制枚举系统。材料性与当前目标的关系要明确，不能把额外证据建议升级成新的质量裁判。

### 3.6 把反馈迭代作为正式用例

用户说“补充这一项”“这个口径不对”“改成并列”等，沿 existing refine_prior/correct_prior、prior_result 和产物历史完成新一轮；保留未改要求和来源，只改受影响内容及版本。用户改变明确要求时形成 accepted amendment，不机械继承已撤销旧条件。

不以每个普通质量反馈重跑所有取数、重新生成所有文件或请求用户再次上传为默认。只说明与用户使用相关的局限，避免在每次交付中堆满全部内部检查状态。交付后可由用户检查，不等于把已知重要错误藏到下一轮。

## 4 推荐的实际行为

| 场景 | 应有行为 |
| --- | --- |
| 文件已生成并回应任务，浏览器不可用，未要求强制浏览器验收 | 交付文件，简短说明未进行实际浏览器检查；不重写 |
| 格式校验通过，内容没有独立数值核验 | 按本轮结果交付，不宣称数值已独立核验 |
| 普通报告遗漏并列、用词欠准确 | 优先在生成阶段就地改正；可用首版允许用户反馈优化，不据此扩建全局审计门 |
| Planner 加入用户未要求的证书或严格美观条件 | 保留为建议/问题记录，不强制改计划或 HIL |
| 用户明确要求“浏览器检查通过再给我”，检查无法执行 | 如实说明验证受阻，可展示已有文件；不能宣称该强制要求完成 |
| 目标文件缺失、用户要求的文件格式已确认错误、版本被替换 | 修复真实问题；旧检查不能冒充当前检查，部分产物仍可取得 |
| 用户要求修改上轮已交付报告的一个部分 | 复用原结果与来源，局部修改、生成新版本、交付 |

## 5 最小实施顺序及验证

先修 3.2 的确定性目标串用；再把 3.1/3.3 的阻塞策略在 Planner、Admission、Assessor、Step/Terminal 一次对齐，保留已有 caveated delivery。随后验证 3.4/3.5 的有限恢复与 3.6 的用户反馈链。避免靠全局 try/catch、关闭所有检查、把所有 blocking 改 false 或增加另一种提交状态推进。

最小验证矩阵：普通 HTML/CSV 首轮交付；浏览器或新格式解析器缺失但允许交付；用户明确强检时保留边界；同格式两个目标条件隔离；静态检查不夸大内容验证；未知质量证书不触发恢复；文件删除/更改后旧证据失效；首版后更正并列关系的局部迭代；重启后结果、局限和文件身份一致。

衡量首次可用产物时间、自动修复次数、无效重写次数、系统 HIL 次数、模型往返数、错误验证声明，以及用户反馈后能否复用。质量缺陷率用于改进生成与 Skill，不能单独用“评估拦住多少”衡量成功，更不要求内核做到所有语义缺陷误放行率为零。

## 6 修复前证据及边界

当前源码受控回归：assessment-contract + goal-evaluation-contract + conversation-reconstruction 共 99/99，通过只说明既有测试成立。新增审查复现没有改产品代码，保存在 .workspace/goal-evaluation-contract-20261128/light-delivery-audit.mjs / .json：

- 同候选、同模型裁定，legacy 与 frozen-contract 的质量附加条件阻塞行为不同。
- 两个 HTML 的 target 条件被工具按格式合并，B 的回执受 A 条件影响。

decision-ledger + runtime-result-contract + source-evidence-recovery 另 46/46 通过，覆盖现有 caveat、结果发布和复用恢复边界。这些旧用例尚未覆盖上述两个新复现，不能以 145 项通过推断新契约已满足轻量交付原则。

上述复现已完成源码修复：检查按当前文件目标绑定，附加质量条件保留建议性质，语义属性与局部物理检查分离。新增完整 Run、反馈迭代和持久化回归见 [实施记录](ARTIFACT-LIGHT-DELIVERY-IMPLEMENTATION-20261128.md)。本次未安装 Desktop 或重跑真实模型验收，新契约预览继续默认关闭。
