# Goal Evaluation Contract 失败案例分析（2026-11-28）

本文分析隔离 Multi Runtime 实测及回归检查中的失败。依据持久化事件、下载文件、生成脚本、原始规划参数、Runtime 归档及主机电源日志；不以模型自述代替证据，也不把基线存在当作根因解释。所有时间如无特别说明均为北京时间（UTC+8）。

设计校准：按用户确认的“目标一致、检查诚实、轻量交付、反馈迭代”，本次普通报告遗漏并列关系属于生成质量问题，不再仅凭它已交付就认定 Assessor 必须拦截。检查范围误报、目标串用、规划增设硬门槛仍是统一链路缺陷。优化决策以 [轻量交付审查](ARTIFACT-LIGHT-DELIVERY-REVIEW-20261128.md) 为准；本文保留历史事件事实，撤回要求通用评估穷尽全部内容断言的建议。

本次轻量交付修复已针对附加质量门槛、同格式目标串用和语义/检查证明范围完成实现；新增内部拒绝遗漏契约标识的修复。逐项变更及验证边界见 [轻量交付实施记录](ARTIFACT-LIGHT-DELIVERY-IMPLEMENTATION-20261128.md)。下文中的实测 Run 与旧反例保留历史事实，不改写为最终源码已实测通过。

## 1 失败时的结论

| 案例 | 第一处问题 | 后续边界 | 判断 |
| --- | --- | --- | --- |
| df18b740：完成但报告结论不完整 | 生成脚本以单个 max 代表并列最高集合 | 首版已交付，可在生成及用户反馈中优化 | 生成质量问题，单凭此例不要求增强通用评估拦截 |
| df18b740：重试后的属性条件变粗 | 首轮细化条件在纠正规划时被清空 | 原文仍在 requested_goal，不能仅凭空数组认定用户目标丢失 | 检查目标传递，不新增属性数组非空的准入门槛 |
| 校验方法专项反例 | 中文标题条件可只绑定 html_document_boundary | 有 check 就编成 deterministic，没有剩余语义条件 | 已复现方法覆盖不足；不等同于实测交付了错误标题 |
| 216f5618：规划两次失败后等待用户 | 无交付目标的前置 leaf 声明了最终文件 resultRequirements | 旧诊断无字段路径；相同错误字符串触发有界终止 | Planner 契约表达/诊断不足，不是 CSV 解析失败 |
| 97760df2 / f78f8834：流不可读 | 已开始的 SSE 在读取阶段 terminated，无结束事件 | 已输出流不透明重放；Run 按 MODEL_ERROR 停止 | 主机休眠/唤醒有直接旁证；不能称已证明上游格式错误 |
| 9859ff67 / 182c2b98：执行权丢失 | 长时间休眠跨越固定 Action deadline | 恢复扫描先将 Action 判为 deadline_expired，Run 停止并中止模型 | 已确认到期的 Action，而非 Router 抢占或笼统 Provider 故障 |
| release-3：没有 Run | /api/v2/tasks 返回 HTTP 429 | 浏览器脚本只保存成功提交响应，丢失失败响应体 | 容量准入未成功，不能计为执行或文件验收失败 |

详细证据、回归失败的分类与修复验收标准见下文。本文记录诊断，不代表这些问题已全部修复。

## 2 已交付报告的质量问题与检查范围

Run：df18b740-837d-4fc2-b439-bb507527f5fa。证据目录：.workspace/goal-evaluation-contract-20261128/live/final-2/。

### 2.1 事实链

1. 上传 CSV 共 6 条数据。销售与研发收入均为 300，运营为 200；总计收入 800、成本 520、利润 280、利润率 35%。下载 CSV 与 HTML 表格均正确。
2. 生成脚本 scripts/build_report.py 使用 top_rev = max(dept_rows, key=lambda d: d["rev"])。同值时只取第一个部门，随后写出“收入规模最大的是销售”。遗漏研发并列第一，不是源数据缺失或汇总错误。原文没有“唯一”二字，准确归类为并列关系遗漏/误导风险，不能夸大为全部数字造假。
3. 另一结论把利润率差写成“3.33%”。未舍入数值之差约为 3.333 个百分点，四舍五入成 3.33 个百分点成立；用百分号表达存在单位歧义。不能仅因为显示的 36.67−33.33=3.34 就判定原始计算错误。
4. seq 466、469 的 verify_artifact_acceptance 回执包含完整 CSV/HTML contentInspection，truncated=false；HTML 2519 个字符，问题结论在其中。seq 491 保留全部 15 项评估证据（56571 字符），没有在这一选择边界删除回执。
5. seq 500 的 result_judged/model assessment 批准全部 blocking criteria。fact_dept_revenue 的理由明确写出销售 300、研发 300；delivery_target:report_html 的理由只确认标题、表格、三条结论的存在和内联样式/打开，未判断三条结论分别是否成立。
6. 同一 assessment 的 claimDependencies 仅有 5 项：CSV 结构、HTML 结构、部门汇总、总计、来源范围。没有报告内“收入最大”或“利润率相差”的独立断言。seq 501 candidate.approved → seq 504 terminal.delivery_committed → seq 505 run.completed。

### 2.2 根因与责任边界

内容首先失真的是任务生成脚本把集合型关系缩成单个对象。claimDependencies 指令侧重 candidate 的断言，本例未枚举文件中的两条比较结论，这是观察到的评估范围。按轻量交付边界，不能据此要求内核补建全文件断言完整性审计；应把质量改进放在生成、必要的局部核对及用户反馈中。检查回执也不能声称这些结论已被独立证明。规划条件变化见 2.3。

此外，Assessor 同时收到“比较真实内容与来源事实”和“不做 independent factual audit、只判断是否回答用户问题”的提示。前者要求核实报告结论，后者可能把判断压缩为相关性/结构检查。这是代码中可确认的策略张力；不能据此反推模型内部思考。

本例不是 digest、文件 hash、目标身份、下载链路或 CSV 语法失败。身份一致能证明验收的是同一份文件，不能证明文件观点正确。评估上下文约 22.3 万字符、估计 6.75 万 token，可能增加遗漏概率，但现有证据不能把上下文大小单独认定为根因。

### 2.3 更早的缺口：规划重试后丢失细化条件

对该 Run 两次完整 submit_outcome_plan 参数作比较，第一轮 produce leaf 有 6 个 resultRequirements，包括“标题为部门经营汇总”和“三条基于实际数据的简短结论”。第一轮因前置 leaf 归属错误在 seq 63 被拒绝。第二轮改成单 leaf，resultRequirements=[]，只保留部门指标与来源等 requiredFacts。seq 89 准入后无任何 result_requirement:*；报告全部内容被概括在 requested_goal、delivery_target:report_html 中。

用户原文、标题和“三条结论”仍在 broad criteria 中。细化条件从结构化数组退回原文目标，是表达形式变化，不能仅凭这一点认定语义已丢失。冻结 digest 保证准入后身份一致，不证明目标理解充分；应验证实际生产仍响应原要求，不以“必须充分展开所有属性”增加准入门槛。

被拒提案本身不具权威性，不能机械把其中所有模型新增条件都继承成用户义务。正确方向是保留原始用户目标和已接受修订，区分生产要求、检查事实与真正的交付前强制验证；不靠继承错误提案或强制非空数组来凑完整度。

### 2.4 旁路风险：检查名称存在，不等于方法能证明要求

第一轮原始提案中 report_html_title.description 要求中文标题，却只给 checks=[html_document_boundary]；summary_csv_format.description 同时要求部门/总计/数值正确，checks 只有 path/non_empty/format。parseResultRequirements 在 checks 非空时将整项标为 deterministic；compileGoalEvaluationContract 只确认注册能力覆盖给出的 check，没有区分描述中仍待语义判断的部分。

本轮用现有编译器构造“中文标题正确 + html_document_boundary”条件，成功编译为 deterministic、语义条件数为 0；另取标题为 wrong、没有用户要求结论的 HTML，该边界 check 仍 passed。结果保存在 regression-diagnosis.json.methodCoverage。它证明方法覆盖不足，不是说边界检查器应该理解中文标题，也不是该次真实 Run 曾提交错误标题。

修复应让要求与检查的证明范围明确对应：静态子条件通过不能宣称已验证全部内容。范围不足应保留未验证事实，并让执行继续遵守原目标；不自动增加独立语义审计作为交付门槛。这是“检查诚实”尚未完成的边界。

### 2.5 按轻量交付原则修正的处理

- 生成阶段改进集合关系、数值和单位表达，保留来源，避免同类缺陷；领域含义由 Skill/任务定义，不在 Kernel 硬编码部门或金额。
- 检查只描述实际观察的范围；HTML 边界通过不能宣称标题、数值或结论已经独立验证。
- 普通质量缺陷不自动产生全局审计关卡；切题且可用的首版允许交付，重要已知问题应就地修正或诚实说明。
- 用户反馈更正并列关系时，复用当前报告与来源，局部修改并交付新版本。测试应验证这条反馈链，而非要求每个首版瑕疵都由 Assessor 拦住。

## 3 规划归属失败与错误恢复

Run：216f5618-3348-4462-9b6a-b1795df38ccc。证据目录：live/final-3/。

### 3.1 两次原始参数

从 assistant.streaming.argumentsRef 读取工作区保存的完整参数，而非事件预览：

- 第一轮参数 SHA-256 d89ad90d6bda76de12f082fef0ce28bb0971687d0ab03374cd5e951144f3b076：acquire_dept_totals.targetIds=[]，但其三个 resultRequirements 都引用 summary_csv、report_html；deliver_file_list.targetIds=[] 也给两个最终文件加结果要求。
- 第二轮参数 SHA-256 df610b96136dc54ad831f1d8ff0d3be5507b1f57954e7e5f5dfb5be630e14ca6：leaf_1_aggregate.targetIds=[]，但三个结果条件仍引用两个文件；leaf_3_report_html 只拥有 report_html，却有 reply_lists_files 条件引用 report_html、summary_csv。
- seq 70 / 100 均拒绝为 Result requirements must reference their owning leaf's targets。seq 101 的 repeated_failure 后进入 seq 104 human_loop.requested、105 run.waiting_user，没有产物。测试结束后取消，最终 cancelled。

### 3.2 为什么两轮就停止

maxPlanningTurns=8 是上限，并非保证重试 8 次。Planner 以 [repair kind, error message] 去重；旧错误没有具体字段与目标，因此第二次得到相同字符串后有界退出。两次原始提案确实重复同一前置 leaf 归属问题，不是“已修好一个错误却仅因同族字符串相同被误判”的已证案例。

拒绝跨 owner 的最终文件条件是正确边界：前置步骤负责可复用 requiredFacts，最终文件 owner 负责 resultRequirements。缺陷是模型协议没有充分区分两种责任、诊断缺少可定位信息，最终把可由系统修复的规划结构错误交给用户“是否重试”。

当前源码已补 canonical target 枚举、owner 说明和精确 leaves[i].resultRequirements[j].targetIds 错误；已有受控回归。尚无该最终版本真实模型重新完成此失败场景的证明，不能写成已闭环。也不应通过清空实质要求、放宽跨 owner 归属或无限重试来获取通过。

## 4 主机休眠、模型流与执行权

### 4.1 电源日志补证

本轮从 pmset -g log 取得并保存 sleep-correlated.log（位于 .workspace/goal-evaluation-contract-20261128/）：

| 北京时间 | 主机记录 | 同期 Runtime 现象 |
| --- | --- | --- |
| 11:16:45 | Maintenance Sleep，持续约 365 秒 | 四个实测 Run 在 11:16:41–47 开始，模型请求刚建立或尚未返回 |
| 11:22:50 | DarkWake | 两条已输出 SSE 同时 read/terminated；另两条无输出请求开始 retry 1 |
| 11:23:35 | Maintenance Sleep，持续约 902 秒 | 延迟中的请求/定时器再次跨睡眠 |
| 11:38:37 | DarkWake | retry 2、Action deadline_expired、checkpoint 与 Run 失败集中发生 |

系统确实休眠、失败与唤醒时刻一致是已证事实；具体是本机、网络设备还是远端关闭连接，未采集 TCP/代理日志，不能进一步指定。该轮负载在不连续运行的开发机上进行，不能用这批时延推导 Provider 正常在线吞吐或服务器稳定性。

### 4.2 两条 SSE 失败

- 97760df2-6773-4b6b-abf4-4658161342ae：规划阶段，47 个 SSE/JSON 事件、15107 字节，365609 ms 后失败。
- f78f8834-5195-476e-8e2d-c77b9d0e36eb：assessment 阶段，16 个 SSE/JSON 事件、5194 字节，364544 ms 后失败；随后失败说明调用被取消，保留原始 MODEL_ERROR。

两者权威 run.failed.details 均为 causeName=TypeError、causeMessage=terminated、causeCode=UND_ERR_INFO、streamFailureStage=read；nonJsonEventCount=0、unrecognizedJsonEventCount=0、doneEventCount=0、finishReasonObserved=false。因此应诊断为“已开始的合法 SSE 在完成前读取中断”，不是“模型返回格式解析错误”的已证结论。

models.ts 在已有 sink emission 后不自动重放同一次请求，避免重复输出/工具解释；这解释 attempts=1。新文件验收门没有参与规划失败，也没有把未完成 assessment 当通过。修复方向是区分传输中断、模型语义错误及宿主中断，在可证明的检查点处恢复，不能执行未完成的工具参数或拼接跨请求流。

### 4.3 两条执行权失败

9859ff67-b5f8-4d51-8031-c8951a23117e 和 182c2b98-d20b-40b9-9cbe-4cba8212fc49 的完整归档揭示：

1. Action 在约 11:16:47 建立，固定 deadline 分别为 11:32:02.119 / 11:32:02.129。Action lease_until 同 deadline，并非必须依赖 Router heartbeat 续租。
2. 第一次 retry 在 11:22:50，第二次在 11:38:37；完整调用耗时约 1310.8 秒含重试与睡眠，不等于单次 timeout=300 秒失效的单独证明。流 timeout 为活动/空闲超时另有 wall budget，重试独立计时，休眠也会延迟定时器运行。
3. 11:38:37.841/.843，reconcileRunningRuns 将 Action 以 deadline_expired 置 failed / EXECUTION_AUTHORITY_LOST。seq 50 / 46 的 action.interrupted 明确记录该原因。
4. 随后 checkpoint 持久化、终态提交、活动模型取消；seq 52 / 48 才记录模型超时，seq 53 / 49 发布 Run 失败。持久化 Action 更新时间早于 model.request.failed 约 55–70 ms。

因此，已确认的执行权丢失来自固定 Action 期限越界的恢复扫描，不是已证实的宿主切换、另一 worker 抢占或 Router lease 丢失。超时与执行权错误是共同中断后的并发收敛，不能反写成“Provider 超时导致执行权丢失”。

正确性上，过期 worker 不能继续提交是应保留的安全约束；可用性上，休眠/恢复后的分类、deadline 预算一致性和安全续接仍需专项验证。复验应将持续运行的吞吐验收与显式休眠故障注入分开，记录 Action deadline、剩余预算、retry 原因和最终终态先后。

## 5 提交未准入与验收脚本

release-3/evidence.json 明确记录 /api/v2/tasks 返回 HTTP 429、assignments=[]。Router 的 RuntimeCapacityError.statusCode=429；当前实现无可预留健康容量时拒绝。本地两个 Host 的配置均 maxConcurrentRuns=2，同期 release-1/2 已接受四个 Run，与容量耗尽相符。历史 heartbeat 未持久化，脚本又未保存 429 响应体，不能精确区分那一刻是槽位占满还是健康快照过期。

该次没有 Run，更没有执行到文件验收。测试脚本只在 r.ok() 时保存任务响应，等待 30 秒后把页面状态“任务失败”作为异常，丢失根因码；应保存非 2xx 的脱敏 body/code、明确负载与容量预算，并将拒绝场景独立验收。不能盲目增加并发上限掩盖宿主能力。

另一次 page.waitForLoadState(networkidle) 因页面持续 SSE 超时，是测试等待条件错误，已改 domcontentloaded。页面等待失败与 Runtime 的 planning/HIL 是不同事件，修改等待条件不能证明 Run 已修复。

## 6 回归检查失败

以下项目仍需结合契约逐项处理；“冻结基线复现”仅说明不是本轮新出现，不能免除修复责任。

### 6.1 append missing：操作拒绝正确，恢复提示被 preflight 提前截断

computer-tools.test.ts:2196 的断言同时要求 NOT_FOUND 和消息含 mode="create"。当前 Tool preflight 先 inspectFile，文件缺失立即抛普通 Path not found，未到写入层的 append 专用提示。专项复现确认 NOT_FOUND、目标文件不存在。属于可操作诊断退化，不是 append 自动创建文件或实际写错数据。修复位置应统一 preflight/执行阶段的错误契约，保留拒绝行为。

### 6.2 visible directory：fixture 没有提交它声称测试的参数

computer-tools.test.ts:3798 将 {rootId:missing,...} 作为第二实参传给已经 prepare 的 read.tool.execute。ToolRegistry.prepare 创建的 execute(context) 闭包捕获原始已解析 input，额外实参不参与调用；实际仍读取授权目录的 materials/brief.md，所以 Missing expected rejection。

本轮用新 prepare 分别提交 missing rootId 与逃逸路径，两者都 FORBIDDEN；原 fixture 的额外参数调用则仅返回授权文件。未复现目录越权。该结论限于这两个拒绝路径，不等于全面安全审计。应修改 fixture 使每个负例重新 prepare，再检查真正调用的路径；不要放宽授权逻辑来迎合错误断言。

### 6.3 aggregate：完整物化结果与内联窗口的证明范围混用

computer-tools.test.ts:4344 的 inline.complete=false 已通过；实际失败的是 4345 期待 receipt 中没有 table_coverage。当前实现对所有 4 行计算出 3 组，内联仅返回 2 组，完整 3 组写入内容寻址 JSON；coverage.complete/table_coverage 按 materializedResults 判定，而 results[0].complete 按内联窗口判定。

本轮复现确认完整物化文件含 A/B/C 三组、SHA-256 与 resultRef 一致，没有丢记录。问题是两个 complete 的作用域不同：不是已证明的聚合错误，但消费端若把全量计算回执当作已读完内联窗口，就可能过度证明。另外物化完整结果仍带“Only 2 of 3 groups were returned”警告，说明投影警告混入持久结果。应明确 computation/materialization 与 returned/read coverage 的证明范围，并分别验证；既不能把表覆盖成功直接等同用户结果完整，也不应把分页本身说成计算失败。

### 6.4 TiDB profile migration：查询接口已改，旧 mock 仍绑定 SQL 文本

goal-loop-contract.test.ts:981 的 TiDB mock 强制匹配 information_schema.CHECK_CONSTRAINTS 并只提供 all；实现 assessment-profile-schema.ts:45 已改为 SHOW CREATE TABLE ... 的 get，并解析目标表 CHECK 声明。测试在匹配 SQL 时就失败，没执行迁移行为断言。属于测试与当前适配接口不一致，不能据此说线上迁移已经失败或通过。应适配 mock 并保留“只改 profile 约束、保留其他 CHECK 和数据、二次无修改”的行为验证；真实 TiDB 仍须独立验证。

### 6.5 no_progress：失败原因分类的旧预期

failure-report.test.ts:58 对 budget/no_progress 一律期望 RUN_LIMIT_EXCEEDED。no_progress fixture 第一次读成功，之后连续三次 valid=false，触发 agent-loop.ts 的 repeated_prepare_rejection 分支，主动抛 STEP_NOT_COMPLETED 供 Runtime 换策略，不进入末尾预算耗尽分支。属于 fixture 预期与新的恢复分类不一致，源码链路可定位；当前断言提前失败，不能顺带说该例所有后续 failure-report 断言已经跑完。修复应分别断言预算耗尽与参数策略耗尽，并检查已提交读证据仍保留。

### 6.6 strict typecheck：15 个真实编译诊断，未通过

- 11 个在 runtime-record-maintenance/transfer/records：table 从动态字符串或联合类型索引精确 schema、row，丢失表与行字段的类型关联；tables/counts 用 {} 推断后又以动态 key 写入。属于持久化泛型/映射类型缺口，不能证明数据已损坏。
- 3 个 implicit any：human-loop 的 ref、run-service 的 toolAction/operation，缺少正确的上下文/显式类型。
- 1 个 cloud-model-config fixture：从含必填 defaultProvider 的推断对象 delete 该字段，不满足 strict 的 optional 约束。

本轮逐字节比较确认三个 storage 文件及 human-loop.ts 与冻结基线一致，但没有在完整隔离基线运行 strict typecheck；run-service 也有本轮修改，因此仍不能把 15 个诊断整体宣称为独立验证过的旧问题。不得用关闭 strict、全局 any 或只比较诊断数量代替修复。

专项证据：regressions-focused.log 再次复现上述三个 computer-tools 失败；diagnose-regressions.mjs / regression-diagnosis.json 是本轮最小复现及结果，位于 .workspace/goal-evaluation-contract-20261128/，不修改产品代码。

## 7 处理顺序与完成条件

1. 优先修复质量建议被新契约冻结成硬门槛、同格式目标检查串用及检查范围误报，保留轻量评估与带说明交付；具体复现和实施顺序见轻量交付审查。
2. 完成 Planner owner/requiredFacts/resultRequirements 对齐的真实复验，消除系统规划错误导致的无效用户确认。
3. 校准验收负载和持续运行条件，补提交失败响应证据，再测最终快照的混合文件任务。
4. 单独验证流中断、睡眠跨 deadline、重启恢复；保留同一产物身份、安全提交和有限恢复。
5. 按具体责任修复回归测试及类型检查，报告实际通过范围，满足全部退出条件后再讨论默认开启。

目前不具备默认开启或全量发布的结论。本轮新增的是证据定位与失败归因；未将诊断写成已修复。

## 8 与最初混合文件失败的区别

原始 Run ee55e4bb-1c23-4e63-8590-0ed1194f092d 的直接链是 CSV 以 generic_file 检查，缺 format_matches_request → seq 411/759 assessment.failed_boundary → GoalGap revision 未替换失败 Step/绑定 continuation → seq 826 PLAN_NOT_ADMITTED。该例是检查能力与计划条件不一致，再叠加修复规划失败；不是源 CSV 数据错误，也不是 Router 下载失败。

本轮已经出现 CSV/HTML 同时正式提交的对照，说明这一具体语法覆盖障碍有源码和实测改善；但不能把它外推成完整验收范式已通过。df18b740 暴露的是更上游的属性表达/方法匹配，以及更下游的文件内容判断，必须分别关闭。最初浏览器 Provider 缺装配、后续 playwright 导入与实际 playwright-core 依赖不一致已另有修正和真实浏览器分支验证；这些成功同样不证明数值和结论语义。

## 9 关键源码与证据索引

| 边界 | 源码 | 可复核证据 |
| --- | --- | --- |
| owner、条件解析、repair 去重 | packages/agentloop/src/planning/planner.ts | final-3 原始事件 seq 70/100/101/105；workspace/.agentloop/tool-arguments/d8/、df/ 完整参数 |
| 属性检查方法、冻结边界 | packages/agentloop/src/planning/evaluation-contract.ts | final-2 两轮 submit 参数、seq 89；regression-diagnosis.json.methodCoverage |
| 文件内容、判定与声明范围 | packages/agentloop/src/planning/assessor.ts | final-2 seq 466/469/491/500/504；downloads/report.html；生成脚本 scripts/build_report.py |
| 模型流及 timeout/retry | packages/agentloop/src/runtime/models.ts、model-provider-policy.ts | release-2 的 run.failed.details/streamReceipt；sleep-correlated.log |
| Action deadline、终态收敛 | packages/agentloop/src/runtime/runtime-action-repository.ts、run-service.ts | release-1 两个 Run 的归档 events/snapshots、action.interrupted.reason=deadline_expired |
| 提交准入容量 | apps/agentloop-multi-runtime/src/router/persistence/control-plane-store.ts、ports/control-plane-contracts.ts | release-3/evidence.json 的 POST 429；router.db 的两个 max_concurrent_runs=2 |
| 工具回归的作用域 | packages/agentloop/src/tools/tool-registry.ts、computer-tools.ts、visible-directory-tools.ts | regressions-focused.log、regression-diagnosis.json |

表中相对证据路径除最后两项专项日志外，均以 .workspace/goal-evaluation-contract-20261128/live/ 为根；归档位于其 hosts/runtime-archives/ 下，按 Run 内容哈希分目录。凭据和连接字符串不写入本文。
