# 时间解释与简化 Recovery Replan：实施和验证记录（2026-12-15）

本轮完成源码修复、隔离构建和候选打包，**业务验收未通过，不建议直接替换运行服务**。最终候选原题三组配对中，首次正式时间范围正确从基线 0/3 变为候选 3/3；候选有 2 个 completed Run，但只有一个给出与本轮历史观测查询一致的 733 条记录、60 家厂家，另一个错误报告零，剩余一个因上下文超预算失败。相对时间和周期表达的真实模型反例仍失败，不能据此宣称时间解释整体准确或端到端成功。

全部证据位于 [verification/temporal-replan-20261215](../verification/temporal-replan-20261215/)。没有安装、重启、部署、发布，也没有修改 Data Agent 源码、Skill 或数据库语义。工作区原有改动保留；没有创建提交。

## 1. 现场、责任和修复边界

已读取当前 AGENTS.md，以及 Data Agent `outputs/plan-reproduction-20261215/diagnosis.md`、`evidence.json` 和 eb98 的归档结构/保存计划。原始 Run `eb98c2f6-1ba9-4225-a719-569c18f17a3b` 的初始 Plan 已准入，不能归因于初始 Plan 失败。

三个不同边界：

1. **入口解释错误**：模型引用了正确的完整日期，却选择 runtime_clock / rolling_year。
2. **字面一致性绕过**：共享解析器仅在 `periodShape=single` 时调用已有 fixedCivilPeriod，因此错误范围可以成为正式时间。
3. **Recovery 协议遗漏**：简化 replan 不提供 temporalScopeRevision，assessor 却要求结构化时间修订。原第三次完整模型响应没有保存，不能声称 parser 曾丢弃该字段。

额外确认 `roundScope` 是同类真实缺口：replan schema 引用的 `properties.roundScope` 在旧 factory 中不存在，序列化后不构成有效字段定义；parsePlanProposal 也没有保留它。

本次责任位于共享日历解释、resolver 结构化修正和 Recovery schema/parser；没有把地区、表名、题目、业务时间角色或计数口径写进通用内核。

## 2. 代码和契约

| 文件 | 本次增量 |
| --- | --- |
| `packages/agentloop/src/runtime/runtime-clock.ts` | 复用并共享完整日期语法，取消 single 才识别字面的前置条件；完整字面可只提交 expression；保留原始提案；冲突同批诊断；范围一致的旧相对输入继续可读 |
| `packages/agentloop/src/runtime/run-service.ts` | 已知完整字面冲突进入既有 resolver 字段修正，不作为待 Planner 解决的本地义务放入 canonical；精简固定日期说明 |
| `packages/agentloop/src/runtime/recovery-planning.ts` | replan 复用旧 factory 的 temporalScopeRevision 权威定义；补齐 roundScope schema 和 parser；同步模型实际说明 |
| `packages/agentloop/tests/literal-temporal-replan.test.ts` | 新增跨边界回归，覆盖日历、单批修正、双协议工具、roundScope、正式候选/提交和故障路径 |
| `packages/agentloop/tests/runtime-clock.test.ts` | 缺相对偏移的测试改用“今年”；完整“2026年”的一致旧输入仍保留，避免把错误漂移当正确行为 |

本次独立源码差异见 [source-increment.patch](../verification/temporal-replan-20261215/source-increment.patch)，相对于本轮开始时保存的工作区三份文件；它不是相对于 Git HEAD 的所有未提交变化。修改前/后快照分别为 `before/`、`final-source/`。

完整固定日期的模型最简提交为 `{expression:"2025年1月2日"}`。Runtime 推导 user_explicit、当地日历起点和下一边界。正式 UTC 范围为 `2025-01-01T16:00:00.000Z`（含）至 `2025-01-02T16:00:00.000Z`（不含）。provenance.specification 保留模型提交的原始对象，缺 basis 不补造为模型声明。固定日期、固定月/年、闰日和 DST 复用同一日历实现。

旧的 basis、single/range、边界等合法表达继续接受；显式边界必须一致，旧 runtime_clock 输入只有实际算出的范围一致才兼容。历史 ResolvedTemporalScope 的读取不重新按当前时钟解释，不静默改写旧 Run。相对/复合/财年表达不被截取为一个完整单日。

显式矛盾不会偷偷规范化：返回 basis、冲突 alignment、相对偏移及边界的同批精确字段诊断，修正只作用于未执行候选，保留目标、实体、来源和用户原文。没有增加每题固定模型自审、第二套时间状态或业务日期识别服务。

### Recovery 能力对照

| 字段/能力 | 新 replan 的归属和处理 |
| --- | --- |
| goal、selectedSkillIds、selectedSkillRoles | 模型选择；原协议保持 |
| temporalScopeRevision | 模型必要时提交，可选；恢复合法入口，复用 `{expectedVersion,scope,reason,evidenceRefs}`；scope 复用共享 schema |
| roundScope | 模型选择；补齐现有 ROUND_SCOPE_SCHEMA 和 parseRoundScope，真正保留到 admission/assessor/Plan |
| steps 及 dependencies、kind、parentId、role、refinementState | 模型提交完整新图；不恢复旧叶必填差异声明 |
| targetIds、sourceConstraint、inputResultRefs、evidenceContract、successCriteria | 模型仍需表达的选择继续保留；Runtime 校验目标、授权和完整性 |
| retainedCriterionRefs | 可选精确复用；不隐式继承旧局部标准 |
| basePlanVersion、retainedStepIds、stepReplacements | 新 replan 由 Runtime 绑定/编译；旧局部修订读取和校验路径保留 |
| shape | 新 replan 由现有 parser/compiler 采用 recovery_patch；旧提案读取保留 |
| contractMode、contractChanges、criterionChanges、additionalInputResultRefs | 旧局部替换协议的读取/差异声明；不复制回新 replan；新图自行选择 inputResultRefs 和标准 |
| criterion basis.intentId/requirement、执行身份 | Runtime 拥有；不成为新的模型决策 |

没有把旧 schema 整体复制回来；additionalProperties=false 继续保持。普通 replan 不增加必填项。公开 PlanProposal/RecoveryDecision 已包含 temporalScopeRevision 和 roundScope，无需另造类型或状态。

## 3. 契约、回放和兼容验证

最终候选实际 dist 的定向回归 **167/167 通过**，见 [final-candidate-regressions.log](../verification/temporal-replan-20261215/final-candidate-regressions.log)。其中有：

- 完整年/月/日、缺 single/缺 basis、范围一致旧输入、错误 rolling_year、冲突边界、无效日期、跨年、闰日、DST；相对/复合表达不被字面解析器裁成单日。
- resolver 首次正确和一次字段修正路径；错误时间不先正式生效。
- 从实际 ModelRecoveryPlanner 取出的 tools schema 经独立 JSON schema 校验；普通 replan 无需新字段，字符串化 plan 和未知字段不能作为合法 schema 输入。
- 模型工具参数 → parser → decision → admitted candidate → 独立 assessor → 正式提交保留相同 temporalScopeRevision；roundScope 到正式 Plan 保持。
- 评估拒绝、取消、过期 expectedVersion、伪造表达、事务故障、评估后 Skill 撤权不采用新范围；批准提交后后续执行消费新版本。
- Chat Completions、Responses 实际 HTTP tools，动态尾部权威、前缀布局、旧接口和 Local 配置/代理路径。

另有 `v1-on-v2.log` 的 **1/1**：固定 v1 的 Run 关闭数据库后在 v2 宿主恢复，保留已解析意图、协议及授权重试；`scope-revision-compat.log` 的 **2/2**：相同范围重述、冻结时钟和旧修订重建。没有重标旧 Result 的时间范围，也没有增加工具 replay 豁免。

真实历史提案回放见 [historical-replay.json](../verification/temporal-replan-20261215/historical-replay.json)。使用 eb98 保存的最后 planRevision，剥离 Runtime-owned 字段投影为模型合法输入；不是丢失原响应的复原。原提案无时间修订，新 schema 允许添加同一结构，parser 保留，canonical 候选变为正确单日，旧正式对象及 clock 未变；新图标准没有隐式混入旧叶标准。**此回放只验证 schema/parser/candidate state，不代表原 Run 重新提交或原 assessor 通过**。批准/拒绝/撤权/原子提交证据来自上述独立契约测试。

已知基线失败没有隐藏：

- 改前 runtime-clock、contract-continuity、recovery-replan 三文件基线 39/43；4 个失败保留在 baseline.log，包含旧工具假设和旧错误文本断言等。
- 扩展源码回归 160/174；Plan Draft 的 14 个失败在修改前源码隔离重跑中完全复现（21/35），见 baseline-plan-draft.log。没有以修改无关约束来刷绿。
- Local/Desktop 会话消费测试 55/57，原依赖同样 55/57；两个既有失败分别为展示投影快照不同步、standalone host 请求计数断言。不能宣称应用全部验收。

| 消费方 | 实际验证和边界 |
| --- | --- |
| 内核 | 隔离 tsc 构建通过；最终包的定向回归通过；完整仓库测试并非全绿 |
| Local Runtime | 最终候选类型检查通过；配置回归通过；会话测试有上述既有失败；已安装应用未替换/重启 |
| Desktop | 最终候选构建类型检查通过；会话测试有上述既有失败；未做实际 UI 安装验收 |
| Multi Runtime | 候选 src 类型检查、双协议代理消费测试通过；原依赖完整 typecheck 通过。全测试树直接映射候选 types 会与 attachment-xlsx 测试硬编码的根 dist 产生 SourceRepository 私有成员双身份冲突；没有把这条检查称为通过 |
| Data Agent | 最终候选 typecheck 通过；真实隔离模型/SQL Run 已执行，但完整业务验收失败；正在运行的服务未替换 |

没有新 transport 参数、默认布局、权限或持久化版本迁移。旧宿主继续使用其自身 schema，只有支持本次解析器的宿主发出 expression-only 新简写；不能把新 schema 单独复制给旧 parser。

## 4. 真实模型：全样本、配置和业务边界

首轮保留了“拦截冲突但仍要求模型声明 basis”的候选：3 组配对中候选 3 个 completed、基线 1 个 completed；两侧首次时间选择均 0/3，候选均经过 1 次时间修正。正因为这些数据不支持首次准确率收益，才进一步消除完整字面的冗余 basis 决策。该轮不与最终候选混计，详见 live-summary.json、candidate-manifest.json（首轮包 SHA `8ba7239c1a69d1a007462faa25044ba88c4551bcbfe6dc73bba9c3d9f784c223`）。

最终候选另做完整 3 组配对，所有样本保留于 `live-expression-only/`、[live-expression-only-summary.json](../verification/temporal-replan-20261215/live-expression-only-summary.json)。

固定条件：原题、Asia/Shanghai、冻结时钟 `2026-12-15T00:21:43.229Z`、modelKey `deepseek-v4-flash`，实际完成事件所有请求均为 Chat Completions / `deepseek-v4.1-flash`，所有 Run 固定 planDraft/v2。两侧 promptLayout=history-prefix-v1、assessmentMode=auto_approve、queryCompilerMode=off，新建隔离会话；未调用用户服务写接口。

成功取得语义目录的样本 revision 均为 `50290675c8d59349e69f14d1916ecfb09469bbc2de1c95a671f2ef731c4fcc7a`。连接设置 hash 记录于各 started.json；连接凭据副本在样本结束后已移除。

**限制**：没有冻结远端数据库事务快照/数据版本；两侧关闭 query-memory，未复制生产历史，而运行服务的 memory capture/recall 配置为开。因此这是同条件隔离配对，不是生产配置和数据版本均完全冻结的严格 A/B。clock 固定由验证 loader 注入，对两侧相同；没有改变产品默认 clock。

以下表由全部最终样本生成。首次正确指首次 resolver 提案即可采用正确范围，不能把修正后结果计入；时间范围正确也不等于领域时间字段选对。

| 样本 | Run | 首次时间 | 正式时间 | Run 状态 | 答案/业务检查 |
| --- | --- | --- | --- | --- | --- |
| pair-1-baseline | 353920a6-6288-4791-9baa-5b843ae7e68d | 错误 | 错误 | failed | 未取得答案；Recovery 拒绝 |
| pair-1-candidate | 6bf6dc7b-07a1-45a1-93d4-00d715df1fac | 正确 | 正确 | failed | 上下文超预算；没有完成查询 |
| pair-2-baseline | f848e333-d928-4a8e-a492-e08e62550ca0 | 错误 | 错误 | failed | 未取得答案；重复目标/方法标准错误 |
| pair-2-candidate | 13689189-2bab-462f-9bae-4f0349dd9cf2 | 正确 | 正确 | completed | 733 条 / 60 家，与实际 SELECT 结果一致；尚非整体业务批准 |
| pair-3-baseline | 0cf73c28-8df6-4aa7-9b99-e08c2f835b72 | 错误 | 错误 | failed | 未取得答案；Recovery 拒绝 |
| pair-3-candidate | ecb8bd31-c2a4-42c3-b5e1-8d4087aefc58 | 正确 | 正确 | completed | 错误报告 0；额外元数据日期条件导致空集，业务检查失败 |

| 样本 | 时间修正/Plan拒绝/SQL拒绝 | 模型/工具调用 | 总时延秒 | input token | output token | cache read token |
| --- | --- | --- | --- | --- | --- | --- |
| pair-1-baseline | 0/3/5 | 24/18 | 98.371 | 1396887 | 16974 | 696960 |
| pair-1-candidate | 0/0/0 | 16/13 | 51.384 | 784988 | 8361 | 259712 |
| pair-2-baseline | 0/3/6 | 26/19 | 83.278 | 1534733 | 14483 | 852736 |
| pair-2-candidate | 0/0/3 | 17/14 | 40.503 | 945254 | 5105 | 523008 |
| pair-3-baseline | 0/3/6 | 26/17 | 94.351 | 1418000 | 15719 | 718464 |
| pair-3-candidate | 0/0/4 | 17/15 | 59.077 | 1049229 | 6682 | 528128 |

SQL 拒绝按持久化 SQL 产物 status=rejected 统计；未生成 SQL 产物的工具参数拒绝另存各 metrics.failures，不能将两者混算。缓存读 token 来自原始报告投影 cacheReadInputTokens；这 126 次完成请求均报告该字段，覆盖率 100%，没有把未报告当零。所有原题样本未观察到 429，没有替换失败样本。

候选累计模型/工具调用为 50/42，基线为 76/54；候选 input/output/cache 为 2,779,471 / 20,148 / 1,310,848，基线为 4,349,620 / 47,176 / 2,268,160。基线大部分在反复失败后结束，候选也有失败，且样本只有三组；这些数量不能推广为普遍性能收益。

最终候选第 3 条（ecb8bd31-c2a4-42c3-b5e1-8d4087aefc58）的 SQL 同时限制 d.data_date 和 i.data_date，均为该单日；第 2 条的成功查询只按历史观测 d.data_date 过滤。第 3 条把附加过滤后的 JOIN 空集进一步表述成“当天该数据源整体没有记录”，证据不支持这一推广，且与同题 733 条历史观测证据冲突。业务时间角色/语义选择留在应用与语义来源，没有为迎合结果修改内核或数据库定义。该 completed Run 必须按业务检查失败记录。

昨天、上月和“今年每月2日”的真实 resolver-only 对照另见 resolver-countercases/summary.json；每题两侧各一次，共 6 条，全部保留。昨天/上月两侧均错误选择 rolling_year，周期表达两侧均在 resolver 三次拒绝后停止。它们没有被新增完整字面解析裁成单日，但真实语义质量仍未通过，不能把组件反例通过等同真实模型反例通过。resolver-only 的停止点由验证 loader 在 Planner 边界注入，不是产品新增模型审查链。

当前真实 Run 没有触发“模型主动提交新时间修订→真实独立 assessor 批准”的成功实例；该完整链的通过证据来自确定性模型契约测试。原 eb98 assessor 对旧 criterion/待获取证据的异议没有完整原输入可以重建，本轮未强迫新模型保留旧局部标准或固定探查清单，也不宣称已经解决该评估质量问题。

## 5. 提示和 schema 开销

共享时间 schema JSON 字符数 3,966 → 4,357（+391）；模型可少做完整字面的 basis/alignment/shape/边界选择。实际 replan schema 字符数 7,901 → 13,587（+5,686），增加的主体是恢复原有时间修订能力及有效 roundScope 定义；replan 的实际系统说明 3,047 → 3,304（+257）。计数来自同一 factory/实际 ModelRecoveryPlanner invocation，见 historical-replay.json；不把字符数直接换算成 provider token 或缓存收益。

没有新增每题固定模型调用。首轮候选每题时间修正 1 次；最终三题无需时间修正。最终真实模型的工具、Token、总时延和失败见全样本表。传输回归核对实际 Chat Completions/Responses 请求，新增内部错误标志不作为供应商参数发送。

## 6. 候选包、来源和交付状态

最终包：[zhujun-agentloop-0.1.0-temporal-replan-e9af89487924.tgz](../verification/temporal-replan-20261215/zhujun-agentloop-0.1.0-temporal-replan-e9af89487924.tgz)。

`SHA-256: e9af89487924b89b00d388915b0d6f47517f11d4fb976e0afbc63cf496b565aa`

底座为 Data Agent 当前完整包 `vendor/zhujun-agentloop-0.1.0-local-b3996e4c9b20.tgz`，SHA `b3996e4c9b208390d304ffa23dace8cf083685585cd0039e9254e167d05e7624`。其 540 个成员在本轮开始时与实际安装目录全部一致。相对底座，仅以下 4 个成员变化，其余 536 个成员逐字节不变：

- `dist/runtime/runtime-clock.js`
- `dist/runtime/run-service.js`
- `dist/runtime/runtime-clock.d.ts`
- `dist/runtime/recovery-planning.js`

打包方法：隔离重建修改前/后工作区，先证明受影响模块的修改前编译输出与安装底座完全一致，再仅覆盖增量模块；最终 tgz 解包逐成员与 manifest 复核。没有用当前整个 dist 替换安装整包，没有继承首轮包或其他包的测试结论。Git HEAD 为 4d51db29a521cbe364b0820040fb635ab23ce330，但工作区有大量原有未提交变化；此候选不宣称是该 clean commit 的直接构建。详见 final-manifest.json、source-increment.patch、before/、final-source/、build-before/、build-final-frozen.log 和 rebuild-proof.json。

早期打包后的比对记录在 versions-before.json/versions-after.json；最后核对发现根仓库 dist 已被并发重新构建，不能再称其与初始一致。本轮只执行隔离构建，Data Agent 实际安装的相关模块仍与初始 SHA 相同，见 versions-final-check.json。进程只读检查发现原有 Node/Local Runtime 进程仍在；没有给历史 Run 取得内存构建 attestation，所以不能从当前源码或磁盘哈希推断 eb98 实际内存版本。

安装建议：保持运行服务现状；若后续决定试装，使用已哈希的完整候选包按 Data Agent 既有 vendor/lock 交接流程切换，并先确认安装底座没有漂移。不要把新 schema 单独放入旧运行时，也不要执行从当前源码全量重建整包的更新脚本来替代这份已审计候选。安装、重启和扩大范围不在本轮指令内；当前业务反例未解决，不建议推广。

| 事项 | 状态 |
| --- | --- |
| 源码实施 | 已完成上述范围；原有未提交改动保留 |
| 定向契约验证 | 最终候选 167/167，另有历史 v1/v2 和范围修订 3/3 |
| 更广源码/消费方测试 | 存在已复现基线失败，详见第 3 节 |
| 构建/候选类型检查 | 内核与四类消费方上述范围完成 |
| 打包与成员审计 | 完成，540 成员中仅 4 个变化 |
| 真实模型 | 首轮 6 个原题 Run、最终 6 个原题 Run、6 个 resolver 反例，全部保留 |
| 安装/重启/部署/发布 | 均未执行 |
| 完整业务验收 | 未通过：超预算、时间角色误绑/错误零答案、相对时间反例仍有问题 |

剩余工作应分别处理：相对表达首次选择的协议/模型质量，领域时间角色与空集结论的证据验收，语义上下文容量，以及 Recovery 独立评估的真实案例收敛。不能用本次固定字面修复替代这些专题，不能把答案数值碰巧正确或 Run completed 当作全部要求通过。

## 7. 共享工作区并发来源核对

最后发现 run-service.ts 在候选构建后被并发加入 Runtime Executor 相关实现；本轮时间修复仍在，未覆盖或回退这些改动。最终包的三份源码从 before/ + source-increment.patch 精确重建，逐文件匹配 final-manifest.json 中构建时的 SHA，再隔离 tsc 重建，四个增量编译成员与交付包逐字节一致，见 rebuild-proof.json。final-source/ 已替换为这份经证明的冻结源码；concurrent-workspace-snapshot/ 和 concurrent-run-service.ts.patch 记录核对边界。当前整个工作区不能直接当作这份候选包的源码版本，额外并发 Executor 变化不继承本轮测试结论。
