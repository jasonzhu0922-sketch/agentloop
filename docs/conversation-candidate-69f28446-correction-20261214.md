# 69f28446：评估入口之前的交付契约断裂

日期：2026-12-14。源码修复、隔离模型验证完成；没有安装或重启应用，没有修改历史 Run。

## 1. 统一结果上下文是否已经实现

已实现首期。`planning/result-context-assessment.ts` 从当前 CanonicalRunState、已准入契约、候选结果和实际提供的证据生成临时 `agentloop.assessmentResultContext/v1`。`assessor.ts:assessmentView` 在新协议下装配 canonicalIntent、userAuthority、resultContext、当前 assessmentGaps；模型按语义条件顺序返回判断，Runtime 回填 criterion/Skill 身份并执行确定性检查。评估和发布仍走既有 canonical/StepResultCommitter 链，没有第二份正式运行状态。

这并不意味着旧证据都已变成纯业务字段：resultContext.observations 仍携带工具结果、提供的 Result 内容、文件审阅窗口和登记快照。身份和范围由 Runtime 处理，模型按明确需求判断语义，不要求它重建内部 ID。精确内容缺失仍不能凭引用或成功回执获批。

`69f28446-9abc-4bcf-98b9-bfb98629abc9` 的正式协议已经是 result-context-v1；但它从未发出 Assessment 请求，故本次循环不能归因于该评估协议的语义判断。

## 2. 原始证据与首个失败边界

从本机 Redis 原生记录只读提取目标 Run、CanonicalRunState 与 326 条事件。原始正文保留在本机临时文件，仓库证据仅保存计数、类型、状态和有界诊断。

- 正式目标 `reimbursement-json-extraction` 的 surface=conversation、kind=none，归属 response；步骤没有 artifactTargets。
- seq 94 已成功写入 JSON，seq 123 已成功登记文件。
- seq 147、169、195、214、234、259、282、304 共 8 次候选拒绝，均为 `/deliveries/0/targetId: target is not admitted for this step`。
- 模型填入的 targetId 正是会话目标，artifactRef 也来自成功登记回执。错误不是文件句柄拼错，而是会话目标被当成文件目标提交。
- Assessment 请求为 0；用户最后取消。11 次已完成模型调用的已知输入/输出 Token 为 442,293 / 4,485。

接口仅依据 Run 的 artifact-ref-v1 开关展示 deliveries，没有检查当前叶步骤是否拥有文件目标。其描述要求映射“每个拥有的目标”，但解析器只接受 artifactTargets。旧拒绝提示既未列合法文件目标，也未明确会话答案应进入 output，随后模型在同一非法选择上反复。

## 3. 修复与契约

- `agent-loop.ts` 依据当前步骤的正式文件目标决定是否展示 deliveries；文件 targetId schema 枚举合法逻辑目标与实例 ID。Run 开关继续决定读取协议，不能独立创造可交付目标。
- 会话步骤的 output 描述明确要求完整请求结果，不能用文件名或登记摘要替代。文件与旧协议的输出说明保留各自语义。
- 旧模型若仍向会话候选提交非空 deliveries，明确拒绝并要求删除该字段、把完整结果放进 output。没有丢弃字段后自动批准，也没有把登记文件提升成新目标。
- 文件目标错误会列出合法选择；当前决策视图同步区分文件目标与会话结果。
- 登记回执、文件快照、工具结果不重放、不删除；候选修正后的评估和发布复用原链。已有 Run 的 pinned v1/legacy 协议不迁移。

## 4. 验证结果

证据目录：[有界诊断与验证汇总](../verification/conversation-candidate-69f28446-20261214/diagnosis.json)。

| 边界 | 实际结果 |
| --- | --- |
| 候选交付回归 | 28/28，包含会话登记文件后的提交/修正、三文件目标、集合、身份、重开和 SDK 实际发送体 |
| 新增坏路径控制 | 临时副本仅反转本轮增量：新增 6 项全失败；修复源码 6/6 通过 |
| Prefix Cache 与 SDK | Chat Completions/Responses × stable/history 两布局，检查 schema、动态修正、稳定规则前缀及 history 尾部原生权威 |
| 相关较宽内核回归 | 100/106；6 项旧 conversation-read-tools fixture 发出 outcomePlan/v2，在执行之前被 planDraft/v2 准入拒绝；反转本轮增量仍同样 6 项失败 |
| Recovery 回归 | 6/7；alternate 路径尝试继承失败来源 Result，被 source_action_not_successful 拒绝；反转本轮增量仍复现 |
| Local 配置与云端代理 | 25/25；需本机端口监听权限 |
| 内核类型与候选构建 | 通过，候选只生成到 /tmp |
| Desktop、Local、云端源码消费候选类型 | 通过 |
| Data Agent 消费候选类型 | 未通过：agent.ts:210、runtime-prompt-layout.test.ts:40 两处 retainUnconsumedReads 字段仍不兼容；未修改下游 |

两次有效真实模型验证均使用完整原始用户输入、当前模型目录 revision 8 的同一 model-74da0574；输出目录和 SQLite 与应用隔离。

1. [历史解析分支](../verification/conversation-candidate-69f28446-20261214/recorded-resolution.json)：固定原 resolver 决定，仅执行/评估/发布使用真实模型。36.827 秒，5 条模型完成事件（含 1 条固定解析），写文件和登记各 1 次，评估 1 次、候选拒绝 0 次，canonical 会话目标 accepted、Run completed。
2. [完整新 Run](../verification/conversation-candidate-69f28446-20261214/full-run.json)：resolver、v2 规划、执行、评估和正式发布均为真实模型。56.790 秒，7 次模型请求，写文件/校验/登记各 1 次，评估 1 次、候选拒绝 0 次，canonical 文件目标 accepted、Run completed。模型这次选择了文件交付路径；不能拿它替代前一条原失败分支的验证。

两次产物抽查通过 schema、行程城市与日期、项目号/类型、没有编造发票、没有套用模板总金额。该抽查没有逐字段业务审计，不能据此宣称所有业务字段或所有应用验收通过。前两次探索脚本误传简短 effectiveGoal、遗漏模板原文，结果无效，排除在有效样本之外；脚本已修正为强制要求 --run 原文导出。

## 5. 发布与剩余边界

没有重启正在使用的 Runtime，没有安装候选包，也没有把原取消 Run 标记完成。Report/HR/Data Agent 的完整业务链路未执行；Data Agent 候选类型检查仍未通过。源码验证、隔离模型验证与应用安装后的验收是不同边界。

复验脚本：`packages/agentloop/scripts/verify-conversation-candidate-live.mjs`，读取私有临时 Run/事件导出，凭现有 Host 授权读取模型配置，只输出有界验证结果；不写线上状态、不输出凭据或业务正文。
