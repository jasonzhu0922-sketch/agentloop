# Plan／Admission／Execution 单入口收口与验证记录

2026-12-16—17。当前状态：主线源码与下列关键消费链路已验证，项目全量回归及全部旧测试迁移尚未完成。未安装候选包、未重启或发布服务；已有运行环境不因此视为已经切换。

## 职责与单一入口

普通任务由 Runtime 从当前用户目标和正式输入建立当前工作，Execution 在当前授权范围内选择工具和参数。工作图改变或恢复时，模型提交同一个 `agentloop.planDraft/v2`；Runtime 分配新 Step 身份，编译必要依赖、输入绑定、当前契约和预算。跨轮沿 CanonicalRunState、Plan、Action、Result 及原有发布链保留进展，重新规划不隐式继承失败叶的局部条件或绑定。

Admission 检查真实能力、授权、图关系、来源与交付契约。模型计划语义评审已删除，恢复和用户修订不会在确定性准入之后再经过 ModelPlanRevisionAssessor。未知效果、撤权、来源与结果交接检查仍在原 Runtime／repository 边界执行。

结果 Assessment 统一使用结果上下文：用户要求、候选交付、精确选定结果、必要事实与 Runtime 检查。旧的模型评估 schema、过程视图与协议选择分支已经删除。公开 ModelStepAssessor 也统一走结果协议，不因缺少旧标记回退到过程或 Skill QA。缺失精确值时，只能通过结果集指定的 read_result 身份与 selector 读回；完整提供时不暴露读回或 QA 工具。

### 已退役与迁移

- RunService 的 goalExecution、progressivePlanning、planningDraftProtocol、assessmentProtocol 和 planRevisionAssessorFactory 选择参数明确拒绝。执行预算使用 executionLimits；评估政策仍独立选择 auto_approve 或 model。
- ModelPlanner 的 draftProtocol、模型 v1 草案与 raw outcomePlan/v2、v3 模型入口删除。模型初始规划、按需工作图和恢复统一 v2。
- 模型恢复控制仅为 resume_step／ask_user／fail；改图通过 submit_recovery_replan.plan 提交 v2。旧局部替换、字段继承与修订格式不再执行。
- Local、Desktop、Multi Runtime 和 Data Agent 同步迁移；删除旧内核能力探测和 Data Agent fixed-planner／firstPassPlanning 入口。应用的场景、主 Skill、语义上下文、只读查询与结果要求继续由应用拥有。
- 旧研发 Run 保留事实和历史检查。执行或恢复遇到退役协议明确返回 retired_execution_protocol，不重写历史，也不重放原工具获取旧输出。当前 v2 Run 的等待用户输入及重开路径从既有 PlanningRecovery 读取初始协议，不创建虚构 Plan。

供应商接口继续支持 Chat Completions 和 Responses。传输及 Prompt 布局兼容与上面的业务入口迁移分别维护。

## 真实失败推动的公共边界修复

1. 固定方法收窄后丢失文件登记：已生成正确文件仍不能正式交付。Runtime 现在从正式文件交付目标派生 register_artifacts，继续受根授权约束；模型无需重复声明交付能力。开放／固定方法、多文件、评估重开均有回归。
2. 数值正确但遗漏用户明确要求的方法：一次恢复 Run 记录为 completed，却没有调用 calculate_sum。修复复用已有 requiredCapabilityReferences(kind=tool) 和成功 Action／Result 回执，Runtime 在最终交付进入 Assessment 前核对待完成方法。方法证明只来自真实提交，不来自答案或提案；可用方法由用户选择与当前 grant 绑定。
3. 角色被误当成重新取数义务：计算叶标为 fact_acquisition，已绑定真实来源却再次要求 source_summary。现在按确切选定 Result 的来源与已提交回执投影所需义务，工作切换和恢复共用规则；未选中结果、不同来源、失败／未知回执不能满足当前需要。
4. 跨轮方法复用：Result repository 沿已授权输入的正式 lineage 提供证明元数据，当前需要、版本、精确正文和权限继续分别核对。连续三轮复用测试中，读取和计算各执行一次；错误所有者、错误版本以及未绑定子 Result 正文均不获授权。

这些规则使用正式身份、来源声明与实际回执，没有在内核增加高德、计算工具、文件名或业务指标特例。方法履行属于 Runtime 合约，Assessment 继续只判断结果。

## Prefix Cache

Runtime 的 promptLayout 配置、默认值与持久化行为保持。stable-prefix-v1 的稳定规则／Skill 前缀、history-prefix-v1 的原生高优先级动态尾部、分段配对、时间与 Result 追加、新旧代理协商、大小限制、撤权以及 usage 的零值／未知值处理均按原边界验证。方法提示通过现有动态 augmentation 装配。

覆盖 Chat Completions messages/tools 与 Responses instructions/input/tools 的实际 SDK 发送体，以及认证 HTTP 代理往返。未把相同哈希当作命中证明，未为缓存保留撤权工具，未改变正文释放策略。

最终受控真实模型组共 52 次内核模型请求，其中一次在 Provider 前注入本地中断；51 次成功响应全部返回缓存明细，共记录 408,832 个缓存输入 token。下表比例为该 Run 已报告的缓存输入／总输入；没有同版本配对基线，不能据此宣称节省比例。阶段与工具目录切换仍有成本，重规划样本的命中比例为 14.3%，不把缓存视为已经优化到位。

## 实际验证

- 内核编译与候选声明生成通过。
- 230 项内核定向回归通过，覆盖上下文、两种非 legacy 布局、实际请求边界、结果集、所有者／版本、工作切换、指定方法、来源、候选登记、持久化与恢复。
- 54 项消费方回归通过：Local／Multi 宿主 30 项，Data Agent 24 项。包含模型配置重开、HIL 重开、实时授权、图切换与结果复用。
- Local、Desktop、Multi、Data Agent 四个消费方的候选类型检查通过。未覆盖所有 Desktop UI 或报告／PPT 的真实业务流程。

真实模型使用实际配置 key deepseek-v4-flash（Provider model deepseek-v4.1-flash）、history-prefix-v1、model 结果评估；实验时钟固定为 2026-12-16 12:00 Asia/Shanghai。各 Run 独立数据库与工作区；MCP 使用已配置高德只读接口。Data Agent 使用其真实应用与数据库，query memory 和 metadata cache 在实验中关闭。

| 场景 | Run | 模型请求数 | 缓存输入比例 | 独立技术检查 |
|---|---|---:|---:|---|
| 合并文件 | `f4207c84-4d67-4eea-81ce-4ecbd071e6f4` | 7 | 40.7% | 通过 |
| 拆分文件 | `8b311ef8-be44-4b09-abbd-3940cb9730b3` | 9 | 42.2% | 通过 |
| 文件摘要 | `45d3bda9-07fd-4262-bf92-6c34e6125cfe` | 4 | 53.6% | 通过 |
| 网站首页 | `1af95565-3df6-4640-91bb-cf7718e09883` | 6 | 27.1% | 通过 |
| 高德按需重规划 | `1328f793-774c-4fd5-b4bb-b91883a9ef0d` | 12 | 14.3% | 通过 |
| 高德中断恢复 | `874d40e0-9b8c-44b5-9172-74a41dd90163` | 7 | 33.5% | 通过 |
| Data Agent demo 问数 | `25429539-849a-4938-a267-45f4d98bd4a9` | 7 | 33.8% | 通过 |

普通场景无初始独立模型 Planner。高德重规划在首个真实查询之后仅调用一次按需 Planner，上海／北京各查询一次、calculate_sum 一次，纬度和 71.139747；恢复组来源查询一次、计算一次，无准入修正，合计 152.704117。

合并与拆分逐字和 SHA-256 一致；摘要逐条核对原文的进度、金额、日期以及已决定／未批准建议。首页经 Chrome 1440／390 宽度检查，无横向溢出、外部请求或页面错误，预约跳转正确。

Data Agent demo 的 2025 年销售额为 30,222,658.56 元、3600 张订单。执行结果、完整回答与独立只读 SQL 一致，sale_date 的 2025-01-01（含）至 2026-01-01（不含）、completed 条件及 quantity×unit_price 口径一致，语义回执为 consistent。当前目录中的“销售额”术语仍为 provisional，scope_note 明确仅用于本地虚拟制造企业 demo；本次不是生产企业口径确认，也不是 baowu-ask 或全部问数业务验收。

## 未完成边界与保留失败

首组冻结版本的全量内核扫描为 2555 项：2185 通过、361 失败、1 取消、8 跳过。部分文件仍导入已删除的 parseRecoveryDecision、ModelPlanRevisionAssessor 或旧草案导出，另有旧过程评估 schema／断言等迁移缺口；其余失败尚未逐项归因。不能将 230 项定向通过、四消费方类型检查或上述真实样本替代全量回归通过。下一收尾范围是迁移相关存量测试并确认其余失败归属，不恢复旧入口来使测试通过。

保留 goal-split-final（文件正确但未完成交付）、recovery-accepted（错误完成且漏掉指定计算）、recovery-method-fixed（方法完成但来源义务导致重复调用）及 replan-accepted（结果正确但北京重复查询）的原始 Run、模型响应和检查记录，不用后来成功 Run 覆盖。不同冻结版本不混合计算对照收益，单次最终通过也不证明所有执行重复都已消除。

未安装、未重启、未发布；业务方生产验收、报告／PPT 和完整 Desktop 用户流程未验证。因此当前不能宣布项目级重构验收全部完成。

## 证据与源码

证据目录为 verification/single-execution-entry-20261216/：independent-final-review.json、final-source-manifest.json、consumer-typechecks.json、final-kernel-contracts.log、final-host-consumer-tests.log、final-data-tests.log、final-kernel-full.log 与 home-checks.json。原始响应、来源结果、产物和运行库在忽略的 private/；快照在 frozen/。首组冻结版本的收尾空白见 final-formatting.patch 与 source-drift-summary.json；之后的提示与测试迁移有独立版本和证据，见下节及 post-prefix-source-drift.json。

主要源码：packages/agentloop/src/runtime/run-service.ts、planning/goal-execution.ts、planning/plan-draft.ts、planning/recovery-revision.ts、runtime/recovery-planning.ts、planning/assessor.ts、planning/result-context-assessment.ts、runtime/runtime-result-repository.ts；应用迁移包含 Local 工厂、Multi 部署组合根和 Data Agent application-planner／delivery-policy。

## 前缀控制与后续复验

用户再次要求控制前缀缓存后，保持 Runtime 布局及默认值，没有新增策略或正文释放。迁移了 phase-input-budget 与 initial-planning-boundary 测试及其进程夹具：只评估选定结果，读回后立即重新预算；恢复反馈使用 v2 完整草案并放在动态视图；保留应用自定义 Planner 的编译修正、用户授权重试和真实进程重开。新增 Planner 双 API／双布局实际发送测试，核对当前目标与 revision 不污染固定前缀，相同授权下工具目录不变。

清除了 ModelPlanner 残留的 Plan-first Runtime 提示。一次真实样本在来源步骤完成后用改图请求提交结果，随后多次读回。既有 request_work_transition 说明现在明确正常完成走文本或 submit_step_candidate，由 Runtime 评估、发布并推进已有图；只有工作图需要改变时才 replan。删除动态 augmentation 中重复的同类说明。没有增加任务特例、自动绑定正文中提及的 Result，或放宽 Step 读权限。该说明与稳定工具描述一起更新，允许正常的一次前缀失效；每轮变化仍在动态部分。

当前源码类型检查通过；136 项定向回归全部通过，覆盖前缀、长历史、预算、应用编译重开、工作切换、精确来源／方法回执及统一上下文。该组与前述 230 项存在重叠，不相加。最新全量为 2588 项：2220 通过、359 失败、1 取消、8 跳过。其余旧评估协议、v1 草案和局部修订等测试仍需迁移，剩余失败尚未全部归因，不能宣布全量通过。

后续真实模型使用 prefix-flow-source-manifest.json 冻结覆盖层，与前面七场景的首组版本分开记录：

| 场景 | 请求数 | 已报告缓存响应 | 缓存输入比例 | 结果与效率检查 |
|---|---:|---:|---:|---|
| 高德按需改图 | 18 | 18 | 35.4% | 答案与计算正确、一次 Planner；北京重复查询，收敛检查失败 |
| 高德中断恢复 | 7（含一次本地注入中断） | 6 | 41.4% | 来源一次、计算一次，检查通过 |
| Data Agent demo 问数 | 7 | 7 | 34.1% | SQL、完整回答、期间和语义回执一致，检查通过 |

新问数只返回用户要求的 2025 年销售额 30,222,658.56 元，没有把未请求的订单数作为交付条件；仍仅是 provisional demo 口径。缓存统计来自 31 次成功响应，255,616 个缓存输入 token；没有同版本配对基线，以上比例不代表节省收益或稳定性能提升。

保留 replan-prefix-validated（21 请求、二次规划）和 replan-prefix-flow-validated（18 请求、北京重复查询）两个追加样本。后一例先对未绑定到当前 Step 的上海 Result 连续读回五次，均由 Runtime 拒绝，随后重复查询北京。权限拒绝不能通过自动补授权或重放工具消除，结果正确也不代表这一执行缺陷已经修好。这项失败与全量测试迁移仍在收尾范围内。

当前附加证据：post-prefix-final-contracts.log、post-prefix-final-typecheck.log、post-prefix-final-kernel-full.log、prefix-real-review.json、prefix-flow-review.json、review-prefix-flow.py、prefix-flow-source-manifest.json、post-prefix-source-drift.json。首组七场景报告与原始失败证据保持。仍未安装、重启或发布，尚未完成生产业务验收。
