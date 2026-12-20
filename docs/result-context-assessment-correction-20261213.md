# 结果上下文驱动的评估与提交：设计修正

日期：2026-12-13。状态：首期源码实施完成；未安装、重启线上应用，真实失败 Run 的逐事件回放尚未完成。

2026-12-14 续查：[69f28446 候选交付契约修复与真实模型验证](conversation-candidate-69f28446-correction-20261214.md)。该 Run 已采用 result-context-v1，但 8 次拒绝全部发生在 Assessment 之前；本次修正会话/文件候选边界，未将此样本归因于评估判断。

后续修复：[结果集评估职责修复](result-set-assessment-fix-20261216.md)。原失败记录继续保留；结果评估不再接收执行过程，也不承担 QA。

## 1. 定位与证据边界

评估应判断当前结果是否满足用户要求，Runtime 应核对身份、权限、版本和正式发布条件。让评估模型重新填写 criterionId、skillId、stepId、artifactRef、版本及穷举 claimDependencies，把机械关联变成了模型输出任务。评估格式错误与内容缺口混在一起，会让已有产物反复进入修复。

`bfd9c428-3274-47dc-a926-7fc6e5ac3b02` 管理台显示 57 次调用、3 次失败、累计已知 2,226,722 Token，最终取消。用户报告 `790944f4` 同样已出结果但因 ID 反复。尚未取得两轮完整原始提交/错误账本，因此这些 Run 是待回放样本，不能声称某一种 artifact ID 混用已经被实证定位或修复。

本次实质契约：一次生成的正式结果可直接进入评估和提交；评估模型只给判断，不再转录内部身份和重建执行证明。内容确实不满足用户要求时仍拒绝；结构可解析或文件已登记不等于业务正确。

## 2. 统一结果上下文

增加 `agentloop.assessmentResultContext/v1`，作为现有来源的派生 JSON 视图，复用 Run/Plan/Step 身份，不引入第二个事实库或授权系统。包含：

- 用户原始要求、有效约束和当前 Step 的责任范围；
- 当前候选结果及明确限制；
- 按固定顺序排列的语义条件，以及 Runtime 已解析的确定性条件/校验结果；
- 规范交付目标、候选已绑定文件与目标覆盖状态、授权登记快照完整性；
- 已提供的相关来源窗口、候选工具结果、文件内容观察及完整/截断边界；
- 未决失败与未知效果。旧失败仅是历史事实，不自动成为当前内容缺陷。

内部身份保留在 Runtime，不要求模型返回它们。局部数组位置只用于同一次评估的判断配对，不能作持久 Result 地址或读取授权。结果与来源仍不可信，JSON 中的指令不得执行。精确业务要求必须有精确内容；只有摘要、hash、引用或部分窗口时不能假定其余内容正确。

**CanonicalRunState 是唯一正式运行状态。** resultContext 不拥有状态机、不单独持久化、不维护自己的通过/失败、目标账本或待修复队列；它的 canonicalBasis 只引用既有 stateId/revision/Plan/Step。构造和解析判断前，必须验证 canonical 的当前 Plan、活动 Step、targetIds 和准入契约摘要。文件关联复用 CanonicalRunState 的现有绑定和匹配函数，不能从结果 JSON 或模型回传 ID 另建权威。Assessment 仍进入原有 `recordCanonicalAssessment → CanonicalRunStateRepository.commit`；StepResultCommitter、recordCanonicalStepResult、TerminalCommitter 仍是唯一正式发布链。禁止新增独立 approve/complete 旁路。

所选文件内容沿原有授权产物 reader/preview 读取登记快照，总正文预算 48,000 字符，保留每文件 hash 与截断状态；不建立新的内容存储或假造 review snapshot。持久化仍由登记产物和已有 Result repository 负责。

## 3. 判断协议与验收职责

新 Run 固定 `executionProtocol.assessment = result-context-v1`。模型输入从上述结果上下文出发；输出保持 `submit_assessment` 工具，但使用独立版本的结构：按顺序返回语义条件的 satisfied/rationale/contractCheck，加总反馈和 existing_evidence/new_observation/external_change 修复前提。不提交 ID、evidenceRefs、Skill QA、版本或 claim inventory。Runtime 精确检查行数和字段类型，再映射到原有 SkillComplianceAssessment、criterion/target 身份。

Runtime 独立计算已准入的确定性文件条件，并继续执行授权、目标覆盖、Result 输入准备和内容版本检查；模型不能用 satisfied=true 绕开它们。Skill QA 默认记录 not_assessed。历史 concern 保留，不凭空标 resolved。必要条件是否超出用户要求仍由语义判断决定，明确用户要求不能被降格。

JSON 分两层：结果上下文本身的结构和身份由内核负责；业务 JSON 的字段、类型、枚举和跨字段关系由用户/应用/Skill 的显式契约负责。此次不新增通用报支字段或自动推断 schema。没有这类声明时，不伪造“业务 schema 已验证”。普通评估仅检查请求匹配和明确缺口，不要求独立审计、穷举逐条主张、额外搜索。确实需要具体内容时可受控读取已有结果，禁止重新执行生产工具来补评估引用。

## 4. 提交与收敛

复用上一轮已加入的 publicationIdentityDigest，绑定获评候选、交付声明和文件版本，在发布前核对。摘要不替代 Result 授权或文件完整性检查；新字段可选以兼容旧记录。

技术格式错误仅修正评估稿，并沿用现有有限尝试、checkpoint 和无进展停止机制；不得回到业务生成。实质内容拒绝才进入现有 Recovery。真实缺失观察、外部条件受阻与现有结果修订继续独立，不把无法获取的结果误当可重写解决的问题。旧 Run 的旧协议修正和恢复不转换成新协议。

## 5. 兼容、布局与影响面

影响 ModelStepAssessor、assessmentView、RunService 新 Run 协议固定及 CanonicalRunState 解析。保留自定义 StepAssessor 输入和 SkillComplianceAssessment 公共结果类型；auto_approve 行为不改。旧 Run 未携带新协议字段时走完整 legacy 评估，旧 checkpoint 不迁移。工具名称不变，模型 schema 按 Run 固定版本选择；协议字段不发给供应商作为额外参数。

用户本次明确授权改造后的新 Run 默认使用结果上下文协议；需要继续生产旧评估请求的宿主可显式设置 `RunService.assessmentProtocol=legacy`。该配置只影响新 Run 初始化，活动 Run 一律以 CanonicalRunState 中已固定的协议为准，宿主重启不能覆盖它。默认 assessmentMode 仍为 auto_approve，本次不改成 model。

Desktop/Local/云端 Runtime 经 RunService 消费；Data Agent 等直接调用 ModelStepAssessor 的旧宿主继续 legacy。实际发送仍经现有布局编码器与 stage-context 来源映射；动态结果不能前置到稳定规则之前。分别验证 Chat Completions、Responses、stable/history-prefix 和新旧恢复。安装、重启、真实模型、下游业务验收分别报告，不能以源码测试代替。

## 6. 验证计划与实施记录

回归覆盖：模型不回传 ID 即可评估/提交；登记回执 id/artifactRef 映射；确定性失败不能被模型通过覆盖；内容不符仍拒绝；零/false/null/缺失与截断边界；非法结构仅技术修正；发布身份变化拒绝；legacy 与 checkpoint 重开；两个供应商协议和 Prefix Cache 实际发送体。

实施前已有身份衔接补丁仅经过类型检查，并没有完成行为验收。此前对话中“按约束不运行测试”的表述不成立，本仓库约定要求有意义的跨边界回归。本次将执行并记录实际结果。

### 6.1 实施结果

- `planning/result-context-assessment.ts` 是纯投影和判断解码器：来源为当前 canonical 责任范围、候选及正式结果；没有数据库、独立状态对象、批准接口或业务工具执行接口。
- ModelStepAssessor 新协议仍复用原来的有限修正、read_result、AssessmentCheckpoint、buildAssessment 和 enforceAdmittedAssessment；旧协议分支只用于已固定的旧 Run 或明确选择 legacy 的新 Run。不是另一套完成状态机。
- 新模式将语义判断与确定性条件拆开，去掉模型必须回传的 criterion/Skill/Step/artifact ID、穷举 claimDependencies；Runtime 回填 formal Assessment，未进行 Skill QA/claim audit 的记录不伪造为通过。必要字段错值仍能拒绝。
- 评估所选文件的读取复用原 review 路径的授权 reader/preview，读取身份来自 canonical 绑定；结果只是带 hash/截断边界的临时内容窗口。正式结果仍存于原登记产物与 Result repository。
- 原 recordCanonicalAssessment 原子更新目标与 gap，StepResultCommitter/recordCanonicalStepResult/TerminalCommitter 正式发布。发布身份摘要保存在原 Assessment 的可选 inspection 元数据内，不建第二张状态表或结果上下文存储。

### 6.2 已执行验证

详细证据：[验证汇总](../verification/result-context-assessment-20261213/verification-summary.json)。

| 验证边界 | 结果 |
| --- | --- |
| 新协议、canonical 归属拒绝、错误内容、确定性失败、格式修正、两协议 wire、发布身份、重开 | 13/13 |
| 既有评估身份/修正/checkpoint、上下文、候选交付、模式、canonical、文件引用 | 105/105 |
| 最终新协议 + 候选身份检查（上述部分用例复验，不重复累计） | 35/35 |
| Goal evaluation / Result / Prefix / Context 较宽回归 | 100/103 |
| 上述三项失败的隔离控制（恢复原 HEAD 提交器） | 同名三项仍失败：Planner v1 fixture 与当前 v2 默认不匹配；两个手写 Assessment 缺当前准入摘要 |
| Local 模型配置/重开 + 云端 Prompt 代理（允许本机临时端口后） | 25/25 |
| 内核源码及候选声明构建 | 通过；候选仅生成到 /tmp，未覆盖应用安装包 |
| Desktop、Local、云端源码针对候选内核的类型检查 | 通过 |
| 云端连测试目录的完整候选类型检查 | 未通过：attachment-xlsx 测试直接引旧 dist 类型，与候选同名私有类型冲突；源码检查单独通过 |
| Data Agent 候选类型检查 | 未通过：src/agent.ts、tests/runtime-prompt-layout.test.ts 的 retainUnconsumedReads 已不在当前 ContextPolicy；本轮未改该接口或应用文件 |

三项较宽失败的控制只用于识别本轮增量，不等于全工作区基线通过。旧模型协议测试显式使用 assessmentProtocol=legacy；新协议另有真实 RunService 生成→登记→评估→canonical 接受→正式提交→产物读取覆盖，不能用修改 fixture 掩盖新协议行为。

### 6.3 真实模型样本

证据：[隔离真实模型汇总](../verification/result-context-assessment-20261213/live-network/summary.json)。使用当前源码、配置的 deepseek-v4-flash（provider model 为 deepseek-v4.1-flash），合成 JSON 测试数据，Run `c5bd8a74-b0a2-4908-85af-d1205187e8ab`，真实 Resolver → PlanDraft/v2 → 文件生成 → 校验/登记 → ModelStepAssessor → canonical/terminal completion。

13.786 秒，7 次总模型请求，独立 Assessment 1 次，候选/评估拒绝 0 次；computer_write_file、verify_artifact_acceptance、register_artifacts 各 1 次。最终只有 result.json，读取登记文件后核对 billId、serialNo、0、false、null 全部与输入一致。已知输入/输出 Token 合计 142,124 / 1,944；单个合成样本不能作为总体性能或全部业务验收结论。

### 6.4 未完成验收与上线边界

没有安装候选包、重启 Desktop/云端/Data Agent，没有改写或强行完成历史 bfd9c428、790944f4；原始失败的完整逐事件回放仍缺失。Data/Report/HR 的完整业务验收未执行，Data Agent 还存在上述当前工作区候选类型不兼容。业务 JSON 约束继续由明确的用户/应用/Skill 契约拥有；未实现自动猜测 schema，未声称正文结构正确即业务正确。
