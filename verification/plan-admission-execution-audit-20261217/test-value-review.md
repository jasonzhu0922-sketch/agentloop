# 测试价值、协议匹配与处置边界

第六轮已将剩余 39 项逐项消解，最终完整回归 0 失败、0 取消、8 跳过，见 [第六轮处置](category6-convergence-results.md) 与 [逐项复核表](category6-item-review.md)。38 项原子失败保持有效行为后按当前契约迁移，1 项父级失败汇总合并。缺失旧应用包的业务声明不再由内核夹具冒充验收；没有修改生产规则或结清历史业务覆盖债务。

第五轮批量收敛到 39 项失败、0 取消，见 [第五轮处置](category5-convergence-results.md)。54 项协议／夹具重写与 2 项退役重复场景移除有逐项记录；结果评估、持久化交接、完整流批次、精确值及实际来源覆盖继续分别核对。本轮没有以放宽生产规则换取通过数。

第四轮收敛到 95 项失败、0 取消，见 [第四轮处置](category4-convergence-results.md)。恢复测试使用当前目标重建图，不继承旧局部叶标准；失败 Result 保留诊断身份而不晋升为成功输入。unsafe Tool 测试的旧半截响应死锁已按完整响应准入重写，并另测半截响应中断零效果，未删安全检查或延长超时。

第三轮收敛到 118 项失败，见 [第三轮处置](category3-convergence-results.md)。33 项退出失败清单中包含协议重写和退役断言，不能称为 33 个产品修复；真正的通用修复是 Admission 按选定能力与正式 ToolSource 身份推导绑定。缺失研究包的产品断言移除后，其原业务覆盖不自动结清。

第二轮已继续收敛到 151 项失败，见 [第二轮处置](category2-convergence-results.md)。用户请求的描述性能力目录属于结果数据，授权范围和脱敏检查仍保留；“评估不做 QA”不等于删除这类结果契约。

后续已按七类完成一轮重写／迁移，原 310 项失败收敛到 222；最新完整计数与逐项对照见 [分类收敛结果](category-convergence-results.md)。本文 310 项及之前的数量为当时基线，覆盖债务未自动结清。

2026-12-17。本文修正“旧夹具就迁移／删除”的粗分类。原 359 项仍以 failure-classification.json 保存；类别只表示调查入口，不代表删除许可。

## 处置规则

先写出用例保护的行为，再分别判定该行为的价值、所属层次与模型协议。符合当前实现也不自动证明设计正确；实现违反用户目标、授权或结果约束时，修产品代码。

| 行为价值 | 协议匹配 | 处置 |
|---|---|---|
| 仍有效 | 当前协议 | 保留；失败先查生产实现及实际消费边界 |
| 仍有效 | 旧协议占主体 | 按当前协议重写，从用户输入到正式结果验证同一不变量 |
| 仍有效 | 只是一处 mock／SQL／字段不符 | 局部修正，不恢复旧阶段或增加兼容入口 |
| 已退役 | 旧协议专属 | 删除，例如要求模型提交 Skill QA、复制标准 ID 或独立审批 Plan |
| 尚未查明 | 任意 | 保留为待复现；不以泛化错误、导入失败或文件名判定可删 |

重写不能用固定“通过”掩盖负面路径，不能把来源完整性、撤权、未知效果、目标不丢失、持久化或终态栅栏一起删掉。Assessment 不接手 QA；Runtime/Admission/Result owner 的确定性检查仍须存在。

## 已逐项核对并处理

| 测试范围 | 原行为与价值 | 当前协议及处置 | 验证 |
|---|---|---|---|
| assessment-identity | 要模型复述 criterionId／Skill id，修正未知／重复名称 | 模型不再选择标准身份，Runtime 按顺序绑定正式标准；删除这套模型 ID／Skill QA 测试。跨 Run/Plan/Step 权限隔离不因此退役 | result-context-assessment 中当前 Canonical owner、无 ID schema、拒绝旧 payload 等用例通过；未宣称覆盖所有旧来源隔离用例 |
| assessment-submission-protocol 的领域矩阵、Skill/evidence 字段政策及 /skills repair | 大部分验证旧 QA schema，同一通用协议按 code/research/analysis/document 重复 | 合并为当前 ID-free strict schema；移除旧 QA／claims 字段政策及 /skills 修复，保留通用边界 | 文件重写后 16 项通过 |
| 同文件的 wrapper/string/array/mixed 修复 | 结构错误不能改变已有实质判断 | 当前协议重建，保留原负面判断及拒绝非法重写 | 通过 |
| 同文件持久化重试 | 重开后只重试评估，不重放业务工具，保持 Run 固定策略 | 用当前结果判断重建，保留旧诊断缺少协议标记的恢复案例 | 通过；同时发现并修复 Assessor 被旧 checkpoint 诊断导向已退役字段的问题 |
| goal-loop: extra proof | 用户没要求的额外证明不能使匹配结果失败／重开 Gap | 保留语义；改为无 ID 的 result-context 判断 | 通过 |
| goal-loop: Recovery projection | 新计划不能丢失用户交付目标 | 重写为 submit_recovery_replan + planDraft/v2；旧叶标准是事实，不强制继承；Admission 推导交付要求 | 通过 |
| goal-loop: TiDB profile | 只迁移 profile 约束，历史观察不变，幂等 | 行为和生产协议仍有效；mock 从 information_schema 改为当前 SHOW CREATE TABLE | 通过 |
| Multi Runtime settings | 设置鉴权、落库、Host 重启生效、新旧 Run 策略隔离、前缀配置 | 消费链仍有效；共享合成模型改为当前结果判断，未放宽业务断言 | 包导出 dist 路径 4 项通过；另用显式 source loader 连同 Runtime factory／goal execution／work transition 验证 9 项通过，未安装／重启用户服务 |
| prefix / result context / assessment default | 实际供应商请求形状、稳定前缀、结果精确值、当前默认 model | 保留当前协议 | 与 submission 合计 85 项通过；内核 tsc --noEmit 通过 |

Assessor 修复只在本次请求派生修复上下文中声明当前 expectedProtocol；不改写原 checkpoint，不恢复旧 Skill QA 接口。恢复的判断仍需通过当前 schema 与判断保留校验。

## 首批五个归档文件仍有覆盖债务

retired-test-snapshots 保存了删除前文本；它们是审计和重写输入，不是已验收测试。整文件退出测试入口不等于文件中全部行为失去价值。以下项目必须重新建立或找到并验证等价覆盖后，才能标为完成：

| 归档文件 | 可退役部分 | 必须保留的行为／待重建覆盖 |
|---|---|---|
| assessment-contract | Plan 模型 QA、模型选择 criterion/step/Skill id、过程时间线评审、claims/concerns 模型旧协议 | 有效 HIL 选择与用户约束、局部结果与最终交付的区别、结果完整性、错误数值拒绝、未请求条件不能阻塞、长结果尾部、明确要求的验证、结果到正式发布 |
| plan-draft-continuity | v1 模型入口、局部 replacement／inheritance、旧 parser import | v2 host/model 同源编译、原字段修正、有效输入与依赖不丢失、预算／中断恢复、源选择授权、scoped host context、实际 Chat/Responses 请求和稳定前缀 |
| recovery-retained-steps | 模型声明 retainedStepIds／replacement 图及旧叶标准继承 | 已完成事实与 Result 不重做、跨 Run／owner／sibling 隔离、撤权阻止执行、原子提交、下游输入有效 |
| recovery-revision-workflow | 独立 Plan revision assessor 及其批准流程 | candidate 预留与并发、取消与 stale fence、提交失败回滚、连续 replan 复用原始 Result、未知效果不重放 |
| recovery-step-identity | 要求模型修 durable Step id 和局部身份编辑协议 | 本地 key 重复诊断、Runtime 编译身份、业务字段不被身份修复篡改、独立工作不丢失 |

这五个文件不能计为“全部可删”。已经重建的零散覆盖不能替代逐行为对照；当前为待重建／待验证。

## 当前仍需调查的边界

- Assessment 历史工具／producer exchange 读回测试：应拆分“Runtime 来源隔离仍有效”和“模型评估不再读执行过程”；不能只给旧 evidence bundle 补一个 canonical state 让它跑通。
- 要求 Assessment 共享完整能力目录的断言应移除；能力目录对 Intent/Plan 与授权 owner 仍有效。
- Plan-first 截断后旧 HIL 重试：先确认当前失败策略，再用可重试输入缺口、预算与工具未执行的实际边界重写，不能简单把当前报错设为预期。
- 文件内容评估 INTERNAL_ERROR、visible root 拒绝、Result 提交、unsafe Tool receipt 超时：未完成归因前保留。
- 字体／Skill 资源、存储导出、Python 执行器：单列 owner，不归为旧 Plan 协议。

## 计数与验证边界

第一次本轮全量：2616 项，2264 通过、343 失败、1 取消、8 跳过。
最后一次完整结构化复跑：2601 项，2282 通过、310 失败、1 取消、8 跳过。310 为 307 个原子 testCodeFailure 加 3 个父级 subtestsFailed；另有 1 个 testTimeoutFailure 计在取消中，不混入 310。该复跑包含最后 Recovery 重写；事件见 current-final-events.jsonl，逐项清单见 current-final-triage.json。

307 个原子失败按原分类回配为：121 个待单独追因、55 个评估夹具、50 个退役协议相关、34 个 Plan 协议、4 个结果评估合同、11 个当前期望、14 个资源、4 个 Result 提交边界，另有 14 个新增／未映射项。这些是历史分类提示，仍须逐项审定行为价值和当前协议匹配；50 个“退役协议相关”不等于 50 个可删除。

减少的失败同时包含协议用例删除、测试重写和生产修复，不能统称为修复了 49 个缺陷。原 359 分类尚未完成逐项价值审定。当前没有新一轮真实模型问数／MCP业务验收，未安装、重启或发布候选内核；Data Agent 消费兼容未复验。
