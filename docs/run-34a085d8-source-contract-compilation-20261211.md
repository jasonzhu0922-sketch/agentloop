# 34a085d8 首轮 Skill 来源契约编译缺口

日期：2026-12-11。目标继续是已有输入充分时首轮得到正确可执行计划，不增加 retry 掩盖编译缺口。

## 原失败链

只读获取 `report-03` 的 Run 归档并核对快照和事件段 SHA-256。原任务是生成指定账套、月份的预付账款报告。本样本为 `34a085d8-2197-4b2a-a0b8-f5dca9c88408`，116 条事件。

- seq 11：会话解析为 `source_grounded`，明确能力要求为空；Canonical 的 `requiredToolSourceIds` 已为空，前一轮来源别名误绑定在这条路径不再出现。
- seq 46：原首轮 PlanDraft v2 已绑定 `discovered:prepay-overdue-report`，单交付叶、原文件目标和代码均保留。
- seq 49：首轮在 Admission 因缺少来源取证要求被拒。更准确地说，`capabilitiesRequiredBySkill` 已自动加入 Skill 的来源 capability；缺失的是 `evidenceContract.requiredKinds` 中的来源取证要求，而非该能力本身。
- seq 67：模型纠正将 Skill 绑定替换成裸来源 capability，并填写不合法 requiredFacts 字段。
- seq 91/94：字段格式纠正后，裸来源 capability 因没有声明它的 Skill 绑定被拒。
- seq 111/113/116：再次生成时退化为 conversation，文件目标仍在，被 `Conversation-only execution cannot produce a workspace artifact` 拒绝并失败。末尾报错不是首个断点。

上一轮只回放 `evidenceDemand=none`，没有覆盖这条来源依据路径；源码构建/旧草稿回放通过不能代表该组合已经业务验收。切换实例只能改变加载组合，不能修复协议缺口。

## 固定编译规则

修改共同 Admission 边界，ModelPlanner 预检、自定义 Planner 正式准入及应用消费共用这条规则：

1. 任务正式要求来源依据。
2. 当前执行叶已经绑定 Skill，该 Skill 明确声明 `source_summary`，且授权能力目录中存在该 Skill 同来源能力及其 `source_summary` 生产声明。
3. 原叶尚未声明来源取证要求，没有正式可复用来源证据，也没有提供来源的上游依赖。

满足上述条件时，由 Runtime 编译最小 `source_summary` 取证要求。后续原有 capability 展开和 execution binding 将它映射到声明 Skill 和实际执行工具。没有新增领域字段、业务事实或别名特例；没有把所有可提供证据自动升级为必取项。依赖来源沿真实依赖链判断，避免强迫下游重新获取同一来源。

该编译只表示执行与评估仍需取得证据，不表示证据已取得。Skill 正文加载不等于取数，目录可见不等于授权扩张，receipt 不替代结果正确性。原必需来源、撤权、能力可执行性、来源生产者、文件目标、独立评估与发布准入继续生效。原已持久化 Plan、保留 Step、历史失败 Run 不重写；新元数据和供应商字段没有变化。

## 验证与交付边界

有界摘要：[validation-summary.json](../verification/34a085d8-first-plan-20261211/validation-summary.json)。

- 同一首轮草稿覆盖 none、lookup_lite、source_grounded、strict_user_source：修改前后三条来源路径均可复现失败；修改后四条均在一次提案内通过。保留 Skill、目标和文件能力；无指定来源时不造 MCP 前置工作。
- 补测无绑定 Skill 和只有 caveat 的声明不能满足来源要求；不会自动加入可用但非必需的 record_counts，也不会编造 requiredFacts；上游来源可供下游复用。
- 真实模块离线回放：使用本 Run seq 11 解析和 seq 46 草稿、report-03 实际模块 `local-latest-20261209081323768-53385`、原已核验 Skill 包，经 RunService 初始化和平台完整授权目录/所选能力闭包，1 次解析、1 次提案通过准入；0 次业务工具调用。取证要求为 artifact_path、artifact_non_empty、source_summary，后者生产者是绑定预付报告 Skill 的 computer_run_command。没有修改原草稿来获得通过。
- 规划回归 85 项，80 通过、5 失败；五个失败名称在只撤销本次 Admission 修改的隔离副本复现。其中两项缺少兄弟工程 Skill 目录，另外三项为前次已记录的 namespace/Recovery 请求形状失败。
- 执行、评估、Skill 动作及交付消费回归 116/116；首次嵌套 OS 沙箱受限项在授予本地合成测试相应能力后通过。统一上下文与 Prefix 契约 58/58。
- kernel 构建通过；Local Runtime、Multi Runtime、Desktop 类型检查通过。Data Agent 独立工程未检查，不能宣称所有下游兼容验收完成。

当前仅源码及工作区 dist 已更新。没有重启 report-03，没有将候选发布到 report-04 固定内核，没有运行新的外部模型请求或真实报告取数、评估、发布、下载验收。前次自动审批对私有 Skill/Run 上下文发送外部模型的拒绝仍有效，未通过离线回放绕过。不得宣称运行应用已修好。
