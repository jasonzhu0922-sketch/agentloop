# 标准执行范式：实施与验证边界

日期：2026-12-18。依据：[标准执行范式](standard-execution-paradigm-20261218.md)。

结论：标准已固化到 AGENTS.md；首批改动通过 411 项内核定向回归，四应用候选类型检查通过。受控成功重复计算→真实模型 Recovery→文件交付的合成样本完成。用户明确授权的一次原附件隔离复验 `e9adc319` 已执行：没有重复命令，正式交付完成，但独立业务验收失败。随后修复了结构化提取器漏读带命名空间前缀的 OOXML 问题，新候选本地正确提取 175 条记录；该后续修复尚未做原附件实模复验。完整计算来源贯通和直接数值 Result 复用仍有缺口，整体任务不标为验收完成。

## 1. 真实失败改变了本次实施范围

| Run | 本机正式记录 | 对实现的约束 |
| --- | --- | --- |
| 91c1b7d6 | 已取得统计；生成调用为非法 JSON、未启动；后续重复统计，恢复三次选择 conversation 被文件契约拒绝 | 结果保存、后续精确提供与实际采用分开核对；诊断引用不能替代新工作输入 |
| aa952fb7 | 用户取消；1,032 个事件、24 次工具调用、26 次完成模型请求，已报告输入 1,460,794 Token；第 10—24 轮同参数命令连续成功、返回相同内容 | 初版 priorMatchingInvocation 导航已经生效，仍有循环，不能归因“未部署”或视为已解决；成功回执也需进入综合/审查 |
| a7bf7196 | 用户取消；455 个事件、11 次工具调用、12 次完成模型请求，已报告输入 484,813 Token；第 9—11 轮相同内容，第 10—11 轮参数也相同 | 同样命中“文件缺口未变→临时输出→继续补证据”的错误判定；保留作未通过的真实样本 |

aa/a7 摘要仅来自本机 Redis 的指定 Run 已提交记录，不执行模型，不修改 Run，也不重放命令。见 [aa 摘要](../verification/standard-execution-20261218/aa952fb7-summary.json)、[a7 摘要](../verification/standard-execution-20261218/a7bf7196-summary.json)。Token 是已完成请求 usage 的累计，不含没有 usage 的未知消耗。

## 2. 修正的责任边界

1. **普通动作不强制重述进展。** `_agentloopContext` 及其中的解释/更新保持可选。现有业务参数独立足够；正式回执与精确内容由 Runtime 投影。旧已提交决策中的历史要求仍可读取，当前 checkpoint 不再要求每调用进度声明。
2. **正式提交前沿提供调用导航。** `latestCommittedAction.priorMatchingInvocation` 由同工作、同工具、同参数的既有回执派生，不依赖模型先填写解释。它不等同于 `priorMatchingSuccess` 的可信来源匹配，不合并写入、不授予跳过/重放权限。
3. **删除错误的临时输出分类。** “最终文件尚未生成”不能推导某次新统计无用、属于后续 Step 或必须继续取数。删除相应 `currentStepProgressSignature` 分支及新 Run 的 `loop.provisional_output_observed` 提示生产；历史事件继续可检查，文件验收不放宽。
4. **成功重复回执进入现有综合/审查。** 标准命令回执证明已启动、已退出，工作区变化完整且为零、输出及参数未变时，可按执行回执请求综合；第一次保留合法工具供改用方法，再次相同进入既有 review snapshot／Gap／Recovery。该身份明确为 `invocation_receipt_only`，不证明来源新鲜、输入等价或外部效果已知，不释放/合并 Result。
5. **Result 地址不是内容进展。** 真实 RunService 会在内存结果中追加每次新生成的 Result 地址；单独循环夹具曾没有这个包装。新回归先暴露了“单独测试通过、真实消费仍循环”的缺口。仅排除与当前正式 Result 完全匹配的根地址，其他业务引用继续参与比较，最终真实消费链通过。
6. **当前合法方法同源投影。** Planner、字段修正及 Recovery 从现有 planDraft schema 和当前 Skill/capability 目录派生方法 ID 与分支。明确没有 Skill 时不提供 Skill 分支；文件目标对应条件排除 conversation；未采用时间范围时不提供时间修订操作。Admission 仍独立核验，不自动纠正错误选择、不建立新目录。
7. **无效修正按失败字段识别。** Recovery 使用原验证器 JSON pointer；只改说明、重命名或清空无关输入不能刷新相同错误的修正预算。
8. **修复来源结构提取的首个断点。** 同一个合法 XLSX，上传预览能读，`extract_source_tables` 却因只识别无前缀标签而返回空 sheets。来源预览和表格提取共用既有 qualified-element 扫描规则，支持带前缀标签、绝对关系路径、稀疏单元格和富文本；只含格式的空行不计入记录，也不误报行数截断。保留物理范围与实际观测范围的区分，没有将员工、月份或分数规则写进通用工具。

沿用 CanonicalRunState、Plan、Action、Result、grant、工作产物和 Assessment。没有新增编排协议、第二份进度状态、业务指标特例或工具名到能力的平行映射。

## 3. 缓存与兼容性

没有改变 Runtime 默认布局、消息角色、工具排序或正文释放规则。当前结果、权限、方法目录和失败及时进入动态部分；目录真正变化可使 schema 前缀失效。Chat/Responses SDK 发送体覆盖可选语义注释、首次观测语法稳定、原生高优先级尾部、当前方法及撤权后的下一请求。

公开工具名称、主业务参数与 planDraft/v2 保持；模型可选语义注释的 required 收敛，新导航元数据可选。历史正式记录继续读取；没有双写状态、静默旧协议执行或历史效果重放。

受影响消费者为 Kernel 的执行/规划/恢复、Local Runtime、Desktop、Multi Runtime 和 Data Agent。Data Agent 的超容量评估测试夹具补齐当前正式 Plan/Step 作用域后，才验证预算拒绝；没有修改产品的授权或预算规则。

## 4. 实际验证

| 验证 | 结果 | 证据与限制 |
| --- | --- | --- |
| 内核整合定向回归 | 411 通过，0 失败 | [日志](../verification/standard-execution-20261218/kernel-final.log)。包含真实 RunService 的成功重复回执→恢复→选定精确 Result→生成→正式发布；不是全量内核套件 |
| 当前候选构建与声明 | 通过 | 独立构建，不覆盖已安装 dist；[源码身份](../verification/standard-execution-20261218/source-manifest.json) |
| Local/Desktop/Multi/Data Agent 候选类型检查 | 四项通过 | [结果](../verification/standard-execution-20261218/consumer-typechecks.json)，显式绑定候选声明，不能用默认旧 dist 替代 |
| Local/Multi 与 Desktop 会话消费回归 | 71 通过，1 失败 | [日志](../verification/standard-execution-20261218/host-consumers-final.log)。Local/Multi 26 项通过；Desktop 的静态展示投影镜像与 Multi 原文件不一致，本次未修改这两份 UI 文件，保留失败，不宣称 Desktop 整体验收 |
| Data Agent 消费回归 | 32 通过，0 失败 | [日志](../verification/standard-execution-20261218/data-agent-current-final.log)。覆盖应用实际创建、布局重开、Result 复用、MCP 与产物交接；业务数据/模型部分为夹具 |
| 91c1b7d6 本机只读投影重建 | 921 个事件校验通过 | [报告](../verification/standard-execution-20261218/archive-replay.json)。校验所有 segment 的 checksum、顺序和身份，解出完整参数引用；重建导航不等同真实模型复验 |

循环/方法修复候选源码摘要：`49271da076ccb3cc19f17ca4aa93ffd4c83719e7d05a7cb84c37f499eccf32ce`。下节合成实模和第 6 节原附件实模均对应此身份。源码测试、候选声明、实模脚本与在线宿主分别核对；未主动安装或重启在线 Runtime，尚未验证在线宿主加载候选。

共享主树另有候选冻结之后的 `runtime/execution-context-policy.ts` 并行修改，本轮未覆盖或回退它。411 项源码回归的执行晚于该文件最后修改；候选类型检查与实模仍明确对应上面的冻结身份，不把它们合并解释成新主树视图已经取得实模验收。`agent-loop.test.ts` 的既有能力声明还有与本轮断言无关的尾随空格，本轮未批量格式化这些并行改动。

## 5. 合成实模结果与负向证据

使用相同当前模型 key `model-74da0574`、Provider model `DeepSeek-V4-flash-GC`，配置 revision 8、history-prefix-v1、真实模型 Assessment 和标准执行器。合成输入只有六行公开测量数据：A 组 3/2/1/15，B 组 3/3/0/40（记录/有效/缺失/均值），没有员工数据。

| 样本 | 结果 | 实际模型请求／脚本注入选择 | 已报告输入 Token | 正式交付 |
| --- | --- | ---: | ---: | ---: |
| 初版普通路径 `9b868df8` | completed，58.05 秒 | 10 / 0 | 246,316 | 1 个 xlsx |
| 仅修循环的受控路径 `e1a9de10` | failed，43.84 秒；恢复三次混淆 Skill/capability 或选择 conversation | 5 / 4 | 71,937 | 0 |
| 同源当前方法 schema 后 `dfc86e3a` | completed，53.88 秒；恢复无提案拒绝 | 7 / 4 | 148,368 | 1 个 xlsx |

四次注入选择为：物化一次，实际执行同一合成计算三次。随后 Recovery、生成与 Assessment 均使用真实模型。这是受控失败链验收，不是自然首次决策或与初版普通路径的成本对照；不能比较上述 Token 声称节省。

独立用 openpyxl 读取两份完成文件，再与已知输入常量比对：记录数、有效数、缺失数和均值均正确，并包含缺失值口径。见[独立核对](../verification/standard-execution-20261218/synthetic-output-check.json)及[最终实模记录](../verification/standard-execution-20261218/live-repeat-recovery-final/summary.json)。

**直接 Result 复用尚未证明。** 最终生成脚本仍重读源 CSV 并计算填表。它消除了无限重复并完成交付，但不能称为“数值 Result 原样承接、零重算”。任意 stdout 仍没有足够的可信计算来源；现有 computationInputs／commandComputationReceipt、Skill/表格计算回执与阶段投影的贯通是后续独立范围。

## 6. 一次原附件隔离复验：流程完成，业务不通过

原附件发送曾被自动审批拒绝，用户随后明确授权“允许一次原附件隔离复验”。该一次授权已使用：新建 Run `e9adc319-bab0-47ab-90b1-49af1565a68e`，未恢复旧 Run、未重放历史 Action、未改在线宿主。模型和布局与合成验收相同。

- 耗时 139.46 秒；16 次模型请求，已报告输入 645,536 Token，缓存读取 206,848 Token。
- 12 次工具调用，其中 6 次命令，重复命令 0 次；Recovery 提案拒绝 0 次，正式交付 1 次。
- 模型 Assessment 判为完成，产物为 Markdown 分析。上述状态只证明这次流程交付，不证明业务正确或稳定成本收益。

独立本地核对发现：

| 交付问题 | 独立来源事实 | 责任边界 |
| --- | --- | --- |
| 总记录数写为 252 | 175 条非空人月记录，39 个不同员工 ID | 含格式的物理行数不能当业务记录数；正确来源结构必须先提供 |
| 产品研发组 98 条写成人数 | 98 条人月记录、21 个不同员工 ID | 计算结果需要保留粒度与单位，分析不得混用人数和记录数 |
| 未说明最终得分缺失 | 有效 172，缺失 3；两组分别缺失 1、2 条 | 分母与缺失口径必须贯穿结果和交付验收 |
| 用组均值差异断言压分、放宽或尺度不一致 | 描述统计能显示差异，不能独立识别其原因 | 分析/Assessment 应区分数据观察与待验证解释 |
| 稳定性结论覆盖五个月 | 数据运营组只覆盖 9—11 月 | 范围与覆盖不能由整体月份推广到每组 |

均值大体正确；标准差使用总体公式，其与样本标准差不同不能直接算成数值错误，但报告缺少口径声明。部分优秀率使用已知等级作分母，同样需要说明。组内不同员工数之和为 44，不能冒充全表去重后的 39 人。

见[原附件实模记录](../verification/standard-execution-20261218/live-original/summary.json)、[独立匿名汇总](../verification/standard-execution-20261218/original-independent-aggregates.json)。保留本次负向业务证据，91/aa/a7 不标为通过。

## 7. 后续解析修复的独立候选与验证

新候选保存在 `verification/standard-execution-20261218/xml-fixed/`，不覆盖第 4—6 节的包、清单或实模记录。源码摘要：`005f95971764beb0a1dd7df1bb92b5b0ce5de69b6d0962b6548400bf2303c00a`。它包含冻结之后的主树变化，不将旧候选实模效果归给新身份。

| 验证 | 结果 | 证据与边界 |
| --- | --- | --- |
| 来源/表格/命名空间回归 | 27 通过，0 失败 | [日志](../verification/standard-execution-20261218/source-structure-final.log)；覆盖富文本、绝对关系、稀疏/自闭合空单元格、零、false、公式缓存和行数截断 |
| 内核声明构建 | 通过 | 新独立候选；[源码清单](../verification/standard-execution-20261218/xml-fixed/source-manifest.json)；没有覆盖安装 dist |
| 四应用绑定新候选类型检查 | 四项通过 | [结果](../verification/standard-execution-20261218/xml-fixed/consumer-typechecks.json)；不替代应用业务验收 |
| Multi Router 上传→不可变附件→Host 导入 | 1 通过，0 失败 | [日志](../verification/standard-execution-20261218/xml-fixed/multi-attachment.log)；合成 namespaced XLSX，本地 HTTP，无模型调用 |
| 原附件本地精确结构提取 | 通过 | [候选核对](../verification/standard-execution-20261218/xml-fixed/original-extraction-check.json)；1 表、176 个非空行含表头、175 条记录、39 人、172 有效分数，各组数量和均值与独立 openpyxl 汇总相符；没有再次发送附件 |

本地提取验证不证明模型后续选择该工具、采用正确单位或完成业务验收。解析修复不自动修复因果解释和 Assessment 的判断；其效果必须在新的受授权验收中核对。

## 8. 尚未完成与授权边界

- 旧案例保留失败证据；一次原附件新 Run 的业务验收失败，新解析候选尚无原附件实模业务结果。
- 全量内核、所有模型供应商、所有应用安装态、在线 Runtime 最终源码身份及真实绩效业务验收未验证。Desktop 静态镜像不一致保留为独立缺口。
- S1—S5 的完整工具范围和阶段视图精简、可信计算来源贯通、减少直接重算与稳定成本收益未宣称完成。没有新增正文释放或按缓存收益调整权限/完成判定。
- 不重复使用“一次”授权。后续原附件模型复验须另获明确授权；本次解析修复后仅做本地读取和匿名汇总核对。

## 9. 97f96394：工具目录完整，但命令执行被未决效果闸门阻断

Run `97f96394-e054-42b1-bdf7-37f3c9a3594e` 已失败：415 个事件、10 次计划工具调用、16 次完成模型请求，已报告输入 628,830 Token。此次只读检查正式记录，没有恢复 Run、重放 Action 或再次发送原附件。见[有界边界证据](../verification/standard-execution-20261218/97f96394-tool-boundary.json)及[运行摘要](../verification/standard-execution-20261218/97f96394-summary.json)。

1. **目录筛选不是此次阻断原因。** 1—11 轮 `modelToolScope` 均为授权 42、可见 42、排除 0；相应请求编码元数据均记录 43 项工具。元数据不是 HTTP 原始发送体，但足以区分当前范围筛选与已明确发生的执行拒绝。末尾 0 工具请求属于 Recovery 失败后的失败报告生成，不是前面命令无法执行的原因。
2. **最初的来源缺口仍在。** 第一轮 `extract_source_tables` 返回一个文件、零 sheets、零 records；之后读取预览、物化来源，再用 Python 计算。此 Run 未证明第 7 节解析候选已经在线生效。
3. **具体失败触发了整类命令阻断。** 第 7 轮 Python 对含空值的月份排序，发生 `TypeError: '<' not supported between instances of 'datetime.datetime' and 'NoneType'`。回执为 started/exited、exit 1、完整工作区差异且 count 0，但 `effectScope=unbounded`。Action `de79a94b-f924-4b69-9236-cb1ef4017b1e` 因此保留 `effectState=unknown`、`replayPolicy=unsafe`。
4. **改参数未被视作独立安全动作。** 第 8—10 轮命令均在启动前被 `unknown_effect_replay_blocked` 拒绝，第 11 轮再被重复操作熔断。`runtime-action-repository.ts` 以同 Run、底层 operation/source 的未知 unsafe Action 阻断后续 unsafe 调用，未只匹配参数；因此这个 Run 中一次未决命令会挡住同一通用命令操作。参数不同也不能证明没有重放某个外部效果。
5. **保护条件真实，恢复路径却未闭环。** `computer-executor.ts` 当前为通用命令报告 unbounded；macOS 沙箱允许 outbound network，Linux 使用 share-net，不能从空文件差异或模型给出的“只读脚本”推导无外部效果。与此同时，`publicErrorDetails` 没有传出仓库已经提供的 `actionEffectBlocker` 身份/结果导航；通用 Action 仓库也未提供把此类命令外部效果核实关闭的通用工具。它要求 reconcile，但不能仅凭该报错认定模型具有可执行的核对方法。
6. **Recovery 放大了失败。** 前两次恢复提案在 `Temporal interpretation version is stale or missing` 上失败；当前正式 intent 没有已采用 temporalScope。第三次 conversation 方法又被产物契约拒绝。不是统计已完成后成功换路交付。

Run 中仍有 3 次 `loop.provisional_output_observed`。当前源码已删除该生产分支，但本机 `packages/agentloop/dist/runtime/agent-loop.js` 仍包含它。这是源码、候选、安装与进程采用必须分开验收的又一证据；未检查活跃进程的实际模块身份，不据此声称已经完整定位其加载包。

后续修复应分别落在现有拥有者：由真实执行器强制并证明局部计算的效果边界；由 Action/Result 传递未决效果及可信核对依据；由现有 review/Recovery 一次处理明确的效果阻断，选择合法替代方法或提出具体 HIL 缺口；由 Runtime 确定绑定已采用时间版本。不能通过解析脚本猜测无副作用、放开未知效果、改参数绕过闸门或换工具名称重放来“修复”。这些是本次新定位的缺口，不宣称第 2 节改动已解决。

## 10. 349f1c3b：同一边界在另一条失败链复现

Run `349f1c3b-f375-4662-bcba-0b095d04841d` 也失败：480 个事件、12 次工具调用、18 次完成模型请求，已报告输入 729,753 Token。13 个执行步骤的工具范围均为授权 42、可见 42、排除 0；因此“工具能力被目录筛掉”仍不是根因。见[只读边界证据](../verification/standard-execution-20261218/349f1c3b-tool-boundary.json)。

- `extract_source_tables`、`read_source`、`materialize_source_file` 先后重复，仍返回旧来源视图；这再次说明运行实例没有证明采用命名空间解析候选。
- 第 7 轮 Python 成功但 `effectScope=unbounded`；第 8 轮因 `TypeError: Object of type datetime is not JSON serializable` 退出1，并留下 `effectState=unknown`。
- 第 9、11、12 轮同一底层 `computer_run_command` 能力被 `unknown_effect_replay_blocked` 拒绝；中间的 `computer_write_file` 成功，但不改变未知命令 Action 的效果状态。
- Recovery 两次仍提交未采用的时间解释，随后提交不完整 conversation 决策而失败；Run 中保留3次旧 `loop.provisional_output_observed`。这与 `97f96394` 是同一责任链的第二个独立复现，触发错误文本不同，效果边界和恢复失配相同。

本轮已在源码中完成共同修复：未知效果 blocker 的 Action/Result 有界身份进入 `tool.failed`、执行故障事件和后续决策视图；首次 blocker 直接要求 Runtime review，避免再消耗同类模型调用。定向回归 37 项通过，类型检查通过。该修复尚未安装、重启或用于新的在线 Run；两个历史 Run 均不重放。

## 11. ee1d384d：重复结果包装仍造成长循环

Run `ee1d384d-dc96-4624-ba4e-d5946b3feb65` 进一步证明前一版修复范围不足。它最初保持 running，随后失败于 `PLAN_NOT_ADMITTED`；最终有 2,173 个事件、64 次工具调用、62 次完成模型请求，累计已报告输入约 4,753,483 Token。

- 工具目录收敛不是原因。执行步骤的工具范围仍由正式记录显示为完整授权集合；循环主体是 `computer_compute_table`。
- 第 18 轮开始，两个相同参数的计算调用反复返回相同 Result 内容哈希，只更换 `rr_*` 包装地址；重复持续到第 37 轮。`priorMatchingInvocationCount` 曾达到 19，但没有进入审查。
- 该工具声明 `replaySafe: true`，却没有 `RuntimeObservation`，旧逻辑只对 `computer_run_command` 的执行回执计算重复身份，因此漏掉了这种“成功结果相同、Result 地址不同”的通用情况。
- 后续生成文件并未修复前面的承接问题；Recovery 最终因候选 Step 要求 `format_matches_request`，但绑定能力无法产生该证据而连续 `PLAN_NOT_ADMITTED`。

当前源码已增加通用的 replay-safe 成功调用身份：比较同工具、同参数和同结果内容时只排除当前 Result 包装地址，不把它解释成来源等价、数据新鲜或授权重放。首次相同结果进入 observation synthesis，下一次仍相同进入既有 review。与此同时，进展标准化已收敛到现有 `DecisionWorkingSet` 的派生 `progressView`，由 `CurrentDecisionView`、Action/Result 前沿和同一工作集生成，表达 `continue`、`synthesis_required`、`review_required`、`recovery_required`、`ready_for_assessment` 及已提供/已采用/未读结果数量；没有新增状态账本或授权来源。新增回归覆盖表格计算形状、无观察适配器的 replay-safe 工具和工作集进展投影；`tool-protocol-chain` 22 项、`table-tools` 15 项、`decision-working-set` 32 项及 TypeScript 检查均通过。该修复尚未安装、重启或用于新的在线 Run，`ee1d384d` 不恢复、不重放。
