# 评估首次提交协议与旧草稿恢复

2026-12-05。目标是让模型第一次就按实际评估契约生成结构，并消除错误修复路径造成的重复轮转。实现属于通用内核，不包含业务场景、SQL、合同或模型名称分支。本轮未安装内核到应用、重启服务、修改原 Run、提交或发布。

## 已确认的断点

Run `f07c68a3` 的候选已经形成，首次评估却把完整对象编码在 `arguments` 字符串中。旧错误 `criteria and skills must be arrays` 被当成 `/criteria` 局部问题，后来保存的草稿成为 `{arguments, criteria}`，修复仍停留在错误层级。详细链路见 [原 Run 诊断](run-f07c68a3-assessment-diagnosis-20261205.md)。

原适配器已经发送 `strict: true`；仅增加 strict 或重试次数不能解决这个问题。真实对照还发现另一处首次生成矛盾：旧通用 evidenceRefs 描述允许 Skill 句柄，解析器却只允许对应 Skill 检查行引用自身句柄。模型因此可能生成合法 JSON，但无法通过来源校验。

## 首次生成的契约

- `submit_assessment` 明确根对象就是评估本体，传输层负责 name/arguments。根字段直接包含 criteria、skills、claimDependencies、feedback、failedBoundary、concernResolutions；数组和布尔值必须使用原生类型。
- `assessment_context.submissionContract` 从实际发送的同一份 tool schema 派生根字段、必需行字段、类型和精确 criterion/Skill 身份。没有预填 satisfied、followed 或批准结论。开放 concerns 的身份来自当前 canonical state；没有开放 concerns 时明确返回 `[]`。
- 字段引用说明与现有解析规则对齐：criteria/claims/reusableEvidenceRefs 使用已授权的一般证据；skills 额外允许该行对应 Skill 的自身句柄；concerns/resolutions 仅使用工具观察、已接受的用户权威或当前 gap 继承来源。禁止把 Skill 指令当作结论事实、把候选文字当作矛盾取证。
- 将既有解析器的非空、字符串长度、引用数量和版本数量边界写进生成 schema。合法证据目录仍可包含未在有界示例中展示的来源；未把目录截成枚举，也未放宽来源、所有权、版本或材料性声明检查。

生成指引位于动态评估上下文，不插入稳定系统规则或精确 Skill 正文之前。工具 schema 的变化会正常使对应供应商前缀失效；没有改变 promptLayout 默认策略。Chat Completions/Responses、JSON/SSE 的 SDK 实际发送体均有契约回归。

## 格式错误后的边界

- 字符串、数组、空根及未知根字段先归类为根结构错误，要求完整 `submit_assessment` 重提。Runtime 不自动解包后批准。根上已经保留的类型形状有效字段不得在结构纠正时被改写。
- 有效根上的局部缺陷继续使用 `repair_assessment`，只能替换精确报错字段。分别报告 criteria 和 skills，不再从组合错误中选第一个字段。nullable schema 路径可以定位，未知路径不会获得任意补丁权限。
- 旧检查点按保存草稿重新识别。`f07c68a3` 的 `{arguments, criteria}` 现在归类为 root，下一步不再提供 `/criteria` 补丁；原记录没有被迁移或修改。
- 重复出现相同草稿、诊断和修复范围时发出 `assessment.repair.stalled` 并提前停止。候选和草稿保留，仍未获批准；没有把判断改为通过或丢弃声明依赖。
- 只重试评估继续使用既有检查点/租约和正式交付链路。数据库关闭重开后，旧 model Run 不受新宿主 auto_approve 默认影响，且不会重复执行来源操作。

## 原 Qwen 服务只读对照

用户明确授权后，使用原 profile `model-2e312fa2`（qwen3.8-flash）及原配置，对保存候选和证据做隔离评估。每个样本最多一次真实模型请求，解析器提出第二次请求时立即停止；没有业务工具、SQL 执行或 Run 写入。

这不是原历史出站 prompt 的逐字重放：输入由保存 checkpoint 重建，Skill 仅恢复保存身份元数据，没有提供 history reader。新旧组都受同样限制。原历史偶发包装错误未在旧版样本中再次出现。

“冻结旧版”指本轮修改前的工作区 assessor/repair，已包含上轮局部纠正与仅评估重试能力，不是仓库 HEAD。JSON 与第一组 SSE 对照均在字段引用说明修复之前完成；最终版 SSE 为随后独立复测。

| 阶段 | 传输 | 结构校验 | 完整 Runtime 校验 |
| --- | --- | --- | --- |
| 冻结旧版 | JSON | 3/3 | 3/3 |
| 加入首次生成指引、尚未修正引用说明 | JSON | 3/3 | 3/3 |
| 冻结旧版 | SSE | 3/3 | 3/3 |
| 加入首次生成指引、尚未修正引用说明 | SSE | 3/3 | 2/3 |
| 最终版（字段引用说明及边界对齐） | SSE | 3/3 | 3/3 |

中间版失败样本引用 Skill 句柄到 `criteria[3].evidenceRefs[3]`，被现有 `source_kind_not_allowed` 正确拒绝。保留该失败结果，最终版修复的是生成说明，来源校验没有放宽。

最终三次耗时分别为 **27,974 / 18,202 / 14,984 ms**，每次输入 **54,455 token**、输出 **2,871 / 2,310 / 2,191 token**，均直接提交根对象并通过完整校验，无修复调用。冻结旧版输入为 53,311 token，最终版增加 1,144 token（约 2.15%）。配置未改；最终三次没有返回独立 reasoningContent，这不证明模型未进行推理。

这些结果确认当前样本首次提交可用，不能证明总体成功率提升、速度提升或保证一次正确；缓存、模型波动和样本数均限制了比较。也没有重新验证原业务数据是否正确。

## 兼容性与验证

调用链为 `RunService` → `ModelStepAssessor` → Provider；Local Runtime 和 Multi-Runtime Host 通过 RunService 消费，Desktop 使用 Local Runtime。data-agent 通过 createDataAgent/RunService 和 HTTP assessment-retry 消费；report-agent/hr-agent 也通过 RunService 消费。

本轮没有删除公共 API、修改成功评估字段名称、改变 assessmentMode 默认值、增加数据库表或改历史 Run 状态。生产 schema 更明确，旧注入适配器省略既有可选兼容字段的路径保留。可见行为变化是重复无进展输出可能在第二次而非第三次调用后暂停；相关测试只调整次数，身份、负面判断、证据、版本和交付断言保留。

最终版本实际执行：

- 内核 **213/213**：评估协议、身份/引用/产物、仅评估重试、上下文投影、两种 prefix 布局和 reasoning 连续性。其中新增首次提交协议文件 **21 项**，覆盖多领域、包装/字符串/混合根、局部错误推进、判断保护、无进展早停、旧检查点关闭重开与正式交付，以及两种 API/传输的实际 SDK wire。
- 内核与 Local Runtime build 通过；Multi-Runtime、Desktop，以及针对当前构建声明的 data-agent/report-agent/hr-agent 类型检查通过。
- Local Runtime/代理/Desktop 配置消费路径 **37/37**。
- data-agent 注入当前内核 dist：**20/20**。包含真实 createDataAgent、Skill 样本包、无业务数据库的 Python worker、错误评估暂停和只重试评估、模式配置持久化与重开，以及 HTTP 鉴权/场景/产物路由。样本 worker 仍只启动一次，未连接业务数据库。
- report-agent **13/13** 配置/规划消费检查，hr-agent **4/4** 配置消费检查。它们不等于报告或 HR 真实模型全流程验收。

监听 localhost 的隔离测试最初受沙箱 EPERM 阻止，获得所需执行权限后全数通过；没有修改测试断言来隐藏监听失败。没有运行全仓测试，未验证打包 Desktop、生产 Redis/TiDB、report-agent/hr-agent 的真实模型业务流程。既有应用安装依赖未被替换，须安装并重启后才会使用本轮修复。

脱敏证据、源文件摘要和测试日志见 `packages/agentloop/verification/assessment-submission-protocol-20261205/`。原始业务快照及 reasoning 正文没有入仓库。隔离复测入口为 `packages/agentloop/scripts/verify-assessment-protocol.mjs`；默认仅离线分析，真实请求须显式指定 `--live` 及原服务配置。
