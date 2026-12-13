# Run f07c68a3：查询成功后卡在评估结构修复

只读诊断，复核于 2026-12-05 09:27（Asia/Shanghai）。完整 Run：f07c68a3-a0cb-4ae3-8c3f-6b864b41527c，问题“今年的营收多少”，模型 qwen3.8-flash。

## 结论

SQL 在约 79.5 秒成功返回 revenue=21,787,485.28；约 90.5 秒形成候选答案。随后真实调用评估模型 7 次，6 次因评估 JSON 根结构错误未通过解析。一次评估重试仍沿错误修复路径执行，最终保留评估未完成检查点，未正式交付。09:27 复核仍为 running / output=null，事件停在 seq 309，没有新的模型执行证据。

## 为什么有 assessment

内核 RunService 缺省 assessmentMode=auto_approve，CanonicalRunState 创建时固定该模式；但 data-agent/src/agent.ts 显式传入 assessmentMode="model"。本 Run 的 state_json 也明确为 model，因此不是内核忽略 auto_approve，而是消费方覆盖默认。

git blame 显示应用这项覆盖来自提交 ccf0eda7（2026-12-02 19:30:44 +0800），不是本次 reasoning 证据优化新加的。应用当时的代码注释说明其意图是核查已准入来源契约，避免仅来源动作失败后仍自动接受回答；这是历史代码说明，不等于本次重新决定评估策略。

auto_approve 会生成 assessmentMethod=rule 的自动批准记录，Skill 标为 not_assessed，可能仍有 skill.compliance.assessed / candidate.approved 等内部事件；这些事件本身不等于评估模型调用。本例存在 phase=assessment 的 model.request.completed 和实际用量，确实是模型评估。

模式固定于 Run；只删除应用对新 Run 的覆盖，不会自动迁移这条已经持久化为 model、且有未完成评估检查点的历史 Run。

## 已发生的链路

| 相对启动时间 | 事件 | 含义 |
|---|---|---|
| 33.4s / seq 82 | retrieve-knowledge 成功 | 选择 confirmed 营收术语，不以订单额替代财务口径 |
| 48.6s / seq 117 | get-query-context 成功 | 已选依赖交付，并给出 DATE 编码依据 |
| 57.3s、65.2s | 两次文件读取 | 获取 query_packet 定义与时间/关系；未见值省略 |
| 79.5s / seq 210 | execute-inline 成功 | 1 行，dataset_complete=true，revenue=21787485.28 |
| 90.5s / seq 228 | 候选答案 | “2026年（1月1日至12月5日），主营业务收入（科目6001贷方发生额）合计为 21,787,485.28 元。” |
| 124.5s | 评估读回失败两次 | 用 /dataset、/plan_verification/status 读取命令 Result 外壳，均 BAD_REQUEST |
| 194.4s / seq 257 | 首次评估结构拒绝 | 根节点 keys=[arguments]；完整评估被作为 JSON 字符串放在 arguments 中 |
| 214.3s、257.1s | repair_assessment 两次 | 补 /criteria 后根节点变为 [arguments,criteria]，skills 仍不在根节点 |
| 257.1s / seq 276 | assessment.incomplete | 保存候选、证据和草稿，不发布正式答案 |
| 296.6s / seq 277 | assessment.retry.started | 有一次重试；事件本身不证明由人工点击还是其他调用方发起 |
| 323.5s、340.9s、357.3s | 再修复三次 | 同一错误、同一不完整根结构；未再执行查询 |
| 357.3s / seq 309 | assessment.retry.interrupted | 保留评估未完成状态，提示可以再重试 |

模型累计计时（包括传输、解析等，不能称纯推理时间）：解析 1 次/8.711 秒；执行 7 次/76.498 秒；评估 7 次/226.687 秒。评估累计输入 456,127 token，输出 16,726；输入含重放和缓存，不能直接推算账单。

## 已复现的通用内核缺陷

第一处错误是评估提交形状：本应根节点是 criteria、skills、claimDependencies 等字段，实际草稿是 {arguments: "包含这些字段的JSON字符串"}。这是语法/协议结构错误，不是评估判断答案不正确。保存草稿中的 arguments 字符串可以按 JSON 解析，但不能因此跳过既有评估验证或直接批准。

第二处错误是修复器的路径选择：parseAssessment 将 criteria/skills 缺失合并为“criteria and skills must be arrays”；assessmentRepairPath 从错误文本提取第一个字段 criteria，强制模型只能修 /criteria。补出 criteria 后，skills 仍缺失；完整校验仍返回同一句错误，修复器又选择 /criteria。因此有效动作空间无法修正真正剩下的结构错误。

直接导入 data-agent 已安装的 assessment-repair.js，用保存草稿做只读回放：

1. 初始根 keys=[arguments] → 选择 /criteria → 根 keys=[arguments,criteria]，skills 仍缺失。
2. 对修复后草稿再运行 → 仍选择 /criteria → skills 仍缺失，合并错误必然继续存在。

这解释了两轮共 6 次结构拒绝与重复重试。应区分根容器形状错误和合法评估中的局部字段错误：前者提供根结构纠正能力，后者才约束精确字段修复；校验应返回当前真实失败字段，不能依赖含糊错误文本选择补丁路径。同一草稿/错误/允许修复路径未发生实质变化时，应明确停止无进展重试。不能通过兜底批准、丢弃证据或固定模型特判来消除此问题。

此前两次 read_result 失败是附加成本：命令 Result 是含 stdout 的执行外壳，业务 dataset 位于 stdout JSON 中，不能把业务 JSON 指针当作外壳指针。具体错误为 pointer does not exist；这两次读取失败不代表 SQL 查询失败，也不是后续根结构修复循环的直接原因。

## 上轮优化在本例的实际状态

- DATE 修复已在本例消费：entry_date 的区间为 [2026-01-01,2026-12-06)，time_checks.binding_semantics.status=matched，并保留 Runtime 时刻、时区和 DATE 粒度编码说明。
- 已选语义依赖交付生效：dependency_delivery.status=delivered，missing=[]；两次文件读取后直接执行，未追加 get-columns / get-metrics。本题不同于前例，不能据此量化跨题提速。
- reasoning 解耦代码已安装且事件记录了 transport 诊断；但运行配置没有 reasoningHistoryPolicy，默认 retain。全部 6 个原生交换仍保留，currentEvidenceCount=0，保留原因是 reasoning_continuation_required。这是尚未启用服务释放能力，不是本轮语义候选仍被 reasoning 阻断。
- 应用当前依赖 local-0a5d5fb625ac 包；安装版 decision-working-set、assessment-repair、assessor 与本次检查时仓库 dist 摘要一致。源码仍可能被其他任务继续修改，后续修复应再核对。

## 验证边界

本次未重跑业务 SQL，未独立验收营收业务真值，未修改内核/应用代码、评估模式、Run 状态或模型配置，未触发评估重试。确认的是保存的定义、查询回执、候选答案和具体故障位置。

脱敏证据：packages/agentloop/verification/run-f07c68a3-20261205/summary.json、repair-path-replay.json。原始事件、Action 和草稿仅保存在权限受限的 /private/tmp/run-f07c68a3-analysis/，未将私有思考正文复制到仓库。
