# 执行收敛与来源证据连续性：实施记录

日期：2026-11-30，Asia/Shanghai。状态：源码实施及隔离验证完成；未提交 Git、未发布、未替换应用安装依赖、未重启共享服务。

设计依据：[执行链路设计](./EXECUTION-LIFECYCLE-CONVERGENCE-DESIGN-20261130.md)。原业务 Run `038a130c-e373-44b2-acc6-78b630841b2d` 仅用于诊断，没有修改、重跑或补写成功状态。

## 1. 实际修复的契约

保留 **Goal → Plan → Action → Assessment → TerminalCommitter**。此次把“停止无收益执行并转交审查/恢复”的责任落实到 Runtime，既不要求执行模型主动停止工具调用才能接受审查，也不把已有文件、通用检查或诊断文字当成完成。

来源证据的首个断点在修复计划的执行绑定：上传约束保留了，读取能力和证据生产者却换成工作区工具。成功的 `read_source` 回执因方法不匹配被清除。另一个断点是重复校验保护直接中止，没有向既有 Recovery 提供可处理的边界。

本次直接统一当前规则。没有新增 Run 策略版本、历史兼容模式、双轨开关或迁移框架。快照的 schema、Plan 的 version、文件的 versionId 用于数据身份与并发正确性，不用于选择旧版执行策略。

## 2. 代码改动及责任边界

### 2.1 来源约束、读取能力与证据接纳闭合

- `planning/admission.ts`：带具体上传来源约束的步骤补齐可用的 `uploaded_source_read`；没有授权读取路径则在准入拒绝。任意 `inputResultRefs` 不能替代指定来源的读取能力证明。有效已绑定结果仍可复用，无需强制重读。
- `tools/source-tools.ts`：`read_source` 回执增加 `sourceSha256`，绑定实际上传版本；原工具名称及输入保持不变。
- 新增 `runtime/source-evidence.ts`：识别内核上传读取、物化及表格提取的来源观察，核对来源 ID、版本、回执关系；文本读取还核对 chunk 内容摘要、索引及返回数量。
- `runtime/tool-progress-policy.ts`、`execution-context-policy.ts`、`current-decision-view.ts`：传入当前授权上传材料及 required IDs，允许经过核对的中性上传观察跨构建方法贡献 `source_summary`。所有明确要求的上传来源都必须有当前观察；错来源、旧版本、内容摘要不符、伪装的其他工具均不能代替。
- 指定 Skill/工作流的生产者约束继续有效。这里没有把任意工具自报的 `evidenceKinds` 作为可信证据，也没有重写所有连接器的来源模型。

`sourceEvidence` 投影说明 observed/missing/version_mismatch 及贡献调用。observed 表示取得了可追溯的观察窗口，不等于全文已读、更不等于业务事实已被证实；语义充分性仍由 Assessment 判断。当前 version_mismatch 也包含回执完整性不成立，详细原因没有扩成通用诊断枚举体系。

### 2.2 Recovery 保留已取得的来源，消费时重新授权

- `runtime/recovery-result-selection.ts`：在原产物、计算结果选择之外，按修复步骤实际要求的上传来源选择已提交 Tool Result。不同读取窗口分别保留，不继承失败步骤的全部无关命令输出。
- `run-service.ts`：修订计划时继承必要输入；开始消费时通过既有 Result 仓库重新核对访问范围和 payload 完整性，并核对当前上传版本。恢复使用原 producer、原 Result 身份和原调用 ID，未伪造新步骤重新执行过来源读取。
- `bound-result-preparation.ts`：单独投影上传 chunk 覆盖。Result payload 完整性与上游来源覆盖继续分开，不因一个结果完整存储就宣称全文覆盖。

回归实际经历：初始步骤读取上传材料 → 构建失败 → 改用工作区工具的修复计划 → 消费原已提交来源 → 文件生成 → Runtime 审查 → 正式交付。读取次数保持为 1。

### 2.3 无进展由 Runtime 接管，沿现有评估/恢复推进

新增内部 `runtime/step-lifecycle.ts`，从既有 CurrentDecisionView 冻结 `StepReviewSnapshot`。它不是 published Result，不增加一种正式交付物。

`agent-loop.ts` 将重复同版本验收、交付选择停滞、修复停滞、重复参数拒绝及已有工具事实下的预算出口汇入同一处理：

1. 经过既有输入 checkpoint，重新派生当前工作产品和证据。
2. 文件目标已具备审查条件，且该步骤没有未完成的对话交付时，形成 delivery_review，调用原候选评估入口。
3. 来源缺口、对话答案缺失或其他条件不足时，形成 execution_diagnostic 和 FailedBoundary，交给既有 Recovery。

不强制在第一个文件检查成功时结束合法构建；触发点仍是已有停滞/预算边界。低层宿主自管调用保留已有控制权；没有托管决策上下文时不会凭空制造独立评估。完全没有工具事实时保留原预算失败语义。

`canonical-run-state.ts` 复用现有 GoalGap，增加 origin 区分评估与执行诊断。已有 Gap 身份、修复次数、未满足项及证据 concerns 得以保留。`run-service.ts/repairFailedExecution` 记录诊断，再沿原恢复、计划准入及预算路径推进。删除了把参数失败包装为 deterministic assessment 的 RunService 回调；没有调用 Assessor 的诊断不再生成虚构语义判决。

### 2.4 审查使用实际内容，提交绑定已批准快照

- `run-service.ts` 使用现有产物预览解析器读取当前文件，并先核对快照 SHA-256。可向 Assessor 提供文本、DOCX 段落、XLSX 表格和 PPTX 文本，合计最多 48,000 字符，明确截断范围。
- 当前文件正文不可取得、文件在快照后变化、外部副作用尚未确认时，转为执行诊断；不能只凭路径清单进入成功评估。
- Runtime 触发的审查使用实际语义 Assessor，绕过低成本规则评估捷径。`planning/assessor.ts` 明确 Runtime 提取的正文是有效评估依据，无需执行模型再重复提取；解析文本不证明实际版式或数值正确。
- `assessment-evidence-references.ts` 注册 `reviewContents`、`reviewSnapshot` 引用；`contracts.ts` 增加可选审查上下文及 Runtime 绑定信息。
- `StepResultCommitter` 核对当前 run/plan/version/step、评估快照身份、候选摘要及真实批准，随后才发布 Step Result。
- `TerminalCommitter` 再核对当前意图、原发布对应评估、目标绑定及文件版本，RunService 在提交时核对实际字节。既有输入排空、criteria、bound Result、事务和唯一终态提交路径继续生效。
- 已完成步骤在同一 Plan 后续修订中被原样保留时，其先前批准仍有效；PlanRepository 禁止改变该步骤定义，终态仍核对当前意图和文件绑定。不能只因其他步骤修复而强制重复评估或拒绝交付；未来版本、错误 run/step/plan 仍不能通过。

快照稳定身份不依赖纯审计 viewId/eventWatermark；评估签名纳入快照身份。这里只改此次相关出口，没有宣称全库所有生命周期判断、提示与重试计数已经全面统一。

## 3. API、事件、存储与消费影响

| 边界 | 实际变化及调用方影响 |
| --- | --- |
| 公共类型 | StepEvidence、StepAssessmentInput、SkillComplianceAssessment 和候选上下文增加可选审查字段；未删除、重命名既有 API 或导出 |
| 工具协议 | `read_source` 增加 sourceSha256；不新增必须由 Skill 调用的完成工具，不要求业务 Skill 编排内核工具 |
| 默认行为 | 托管 Run 的停滞进入审查/诊断；带具体上传约束但没有合法读取路径的计划在准入拒绝，不再执行到内部证据死结 |
| 事件 | 增加 `runtime.review_snapshot.created`、`execution.diagnostic_recorded`；参数拒绝的恢复事件由真实诊断替代虚构的 `skill.compliance.assessed`，对应测试已同步 |
| 状态 | 既有 Run 状态枚举不变；canonical Gap 增加 origin，不增加第二套状态真相 |
| 持久化 | 使用已有 evidence_json、inspection_json、canonical state JSON、事件及 Action；未新增表/列。PlanRepository 保存并恢复 reviewBinding；SQLite 关闭重开已验证 |
| 交付协议 | 仍由已批准 Step Result 和 TerminalCommitter 形成正式交付；过程文件和失败总结不能冒充完成 |
| 消费方 | 检查 Local Runtime、Multi Runtime、Desktop 及 hr-agent/report-agent/data-agent；下游无需增加新策略配置。候选包声明类型检查及相关消费测试见下表 |

## 4. 实际验证

日志及隔离夹具位于 `.workspace/execution-lifecycle-20261130/`，此目录为本地验证材料，未纳入正式源码交付。

| 验证 | 结果与范围 |
| --- | --- |
| 内核构建、工作区类型检查 | 通过 |
| 三个应用对候选 dist 声明的类型检查 | hr-agent、report-agent、data-agent 均通过；未改安装依赖 |
| 最终定向回归 | 162/162；涵盖来源绑定、Result 复用、持续工具调用、真实评估入口、拒绝/提交、评估后改文件、复合目标、持久化、保留完成步骤后的计划修订、诊断保留既有语义缺口等 |
| 补充来源/对话回归 | 95/95 |
| 完整 unit | 541 通过 / 542，1 失败；见下方失败记录 |
| 完整 kernel | 971 通过 / 976，3 失败、2 跳过；见下方失败记录 |
| Local Runtime | 127/127 |
| Desktop | 225/225 |
| Multi Runtime 合同 | 18/18（11 + 5 + 2） |
| 系统隔离、Action、历史、记录专项 | 87 通过、2 跳过，共 89；系统沙箱/本地 HTTP 相关测试需获准在 Codex 沙箱外执行 |
| hr-agent 消费路径 | 7/7；Skill 包、真实 HTTP 上传/归属权限、来源绑定、预算等受控测试 |
| report-agent 消费路径 | 18/18；实际 Python DOCX、HIL、幂等、重开、历史/交接等，模型受控 |
| data-agent 消费路径 | 文件/JSON/交接 13 项通过；另用临时 esbuild loader 跑实际 Python matplotlib 的前次 Result → 图表 → 绑定/交付/重开，3/3。首次直接 Node 执行该文件因参数属性语法不支持失败，已保留日志；未为此修改应用源码 |

完整测试没有全绿。TiDB profile migration mock 仍期待 information_schema 查询，实际实现已使用 SHOW CREATE TABLE；no_progress 用例仍期待 RUN_LIMIT_EXCEEDED，实际为 STEP_NOT_COMPLETED。这两项在冻结 HEAD 上独立复现。另两项 Skill 回归需要缺失的 `apps/agentloop-multi-runtime/custom-skills/hr-report-data`；当前路径确实不存在，基线也不能运行其相应夹具。这些失败未通过改断言或补业务规则掩盖。

收尾期间一次 kernel 全量还出现 1 项计时阈值失败：`runtime-performance-diagnostics.test.ts` 的 `headersToFirstRawChunkMs >= 5` 未成立。随后该文件在当前代码和 HEAD 基线分别独立运行，均为 7/7；最后补齐诊断保留逻辑后的全量也通过了该项。现象符合计时敏感波动，但没有证明全部成因，保留该轮全量日志 `agentloop-kernel-with-timing-flake.log`。

另行选跑、未列入默认套件的旧 agent-loop/planner 用例有 3 项失败（严格 schema 属性顺序、结构化候选投影），也已在 HEAD 基线复现。它们不作为此次全绿结论的一部分。

### 4.1 隔离真实模型：验证成功与拒绝两条路径

使用 hr-agent 已配置的 `deepseek-v4-flash` 模型、合成简历/JD、复制的 Skills、独立 SQLite 和文件目录；没有连接真实人事数据，也没有重启在用服务。

| 场景 | Run 及证据 |
| --- | --- |
| 正常执行模型 | `6b9fceab-dfc7-4c35-af45-cb2587b3a599` completed；DOCX 39,087 bytes，1 次评估、1 次正式交付。证明普通消费链路可运行；不能仅凭其输出宣称所有业务字段均经过人工验收 |
| 强制不交候选、反复请求同版本校验 | `c88df699-e650-42f0-bbff-5b3613f058f2` completed；2 次复用校验后，Runtime 形成 1 个快照、调用 1 次真实语义评估、提交 1 次正式交付，DOCX 39,087 bytes。仅在文件已有真实路径/版本/hash 后注入重复工具响应，Planner、生成和 Assessor 使用真实模型 |
| 评估上下文修正后的内容不合格负例 | `44019122-a582-4362-af46-f30edb7a37d8` failed / STEP_NOT_COMPLETED；正文没有面试核实问题，把 Redis 写成缺失而非待核实，且有 A级/强烈推荐等违背要求的内容。发生 2 次有效语义评估、2 次计划修订、3 个 Runtime 快照；无正式交付，文件保留为 process/uncommitted。这里不宣称跨计划修订后仍只评估一次 |

负例最终复测中，Assessor 使用 Runtime 提取正文，没有再以“执行模型未亲自提取”作为缺口。较早负例 `c9abe24c-5537-49dc-9c08-4e43fb5a6220` 曾出现该误判，随后已修正评估上下文并复测；其真实正文缺陷也仍存在。

最终负例第一次沙箱内调用因 DNS 限制失败在模型连接阶段；获准联网后的 Run 才是上表验收依据。最初另一个强制重复夹具在未绑定真实文件时错误注入检查，已修正夹具并保留原记录，不拿它作为内核成功或回归的证据。

## 5. 明确的未覆盖与剩余工作

- 原始 Run 的文件只通过过通用检查，未补作语义批准或正式提交。新链路通过不等于原报告合格。
- hr-agent 简历 Skill 的表格经历解析、年限不明时继续输出待核实、补充年限参数仍属于应用/Skill 修复，此次没有修改。真实负例还揭示当前 Skill 的评分/推荐模板可能不符合用户具体要求；内核现在会拒绝这类不合格成果，不能替 Skill 改写业务正文。
- 本次自动审查的 PDF/图片缺少对应正文提取路径，会进入诊断，不能盲批。PPTX/XLSX/DOCX 解析正文也不能替代视觉版式验证；用户强制要求的实际检查仍应通过原检查契约提供。
- 验证了 SQLite 保存关闭重开，以及既有恢复/幂等消费测试；没有在真实模型请求已发出、尚未提交的每个瞬间实施进程强杀。不能承诺任意断点下模型只调用一次。
- report-agent/data-agent 通过候选类型检查及受控应用链路，没有重跑其真实模型端到端验收；也没有安装候选包到运行中的应用。
- JSON 持久化及既有存储合同已回归，未针对本次新字段在实际 Redis/TiDB 部署完成重启验收。
- 文件系统不受数据库事务锁定。保留提交前字节校验，不能宣称完全消除了校验到下载间的所有外部文件竞态。

后续如需应用生效，应另行构建并升级应用依赖、按部署流程启动验收；本记录不代表已发布或已安装。
