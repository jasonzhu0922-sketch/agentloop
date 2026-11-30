# Runtime 证据状态与建议收敛（2026-11-30）

## 首次错误边界与修复契约

生产 Run `8341785e-e650-4286-821a-0eec4f9c064b` 的 seq 128 command 已成功生成 PNG，seq 157 物理检查 accepted，但 `tool-progress-policy.nextActionForEvidenceGap` 无条件把旧 `missing_inputs` 诊断提升为 `repair_command_contract`。同一输入的 CurrentDecisionView 又允许候选评估。首次语义错误发生在执行事实到下一步建议的归约边界，属于解释/边界错误，不是执行失败或文件损坏。

现在将未经认证诊断与当前证据前置缺口分开：

- 保留原始 exitCode、fileChanges、missing_inputs、unverified observation 和 Result 引用，不改写历史，不认证 stdout 自报来源。
- 建议不再由旧 command 声明错误优先触发。生成后复用当前文件做既有物理检查；accepted 且无必要前置缺口时提交独立语义候选。该资格不等于语义批准或正式交付。
- `deriveRuntimeStepEvidenceState` 派生可选 `evidenceDecision`，记录诊断及前置阻塞的目标、证据义务、调用/Result、当前产物范围/hash、准入 producer、缺失项、必要性和预期动作。它只解释既有 policy/receipt/pending 状态，不新增持久化完成权威。
- `candidateReadiness`、nextAction、instruction、progress hint 和紧凑阶段投影消费同一归约结果；显式必要计算尚未修复且无后续 source edit 时也不会建议提交。原有 canonical assessment gaps、绑定 Result 授权/窗口/版本、目标绑定仍由原权威控制。
- 计算相关性不能结构化确定时保留 unknown，不按关键词、PNG 类型或 stdout `sourceResultId` 猜测。缺少必要来源的结论仍交独立评估拒绝；明确存在的工具证据/必要计算前置缺口仍阻塞。
- 评估证据选择与执行 working set 保留计算诊断，即使旧交换已被 carry/reconcile。来源绑定修复说明不再把 stdout inputRefs 当成授权输入。

没有修改文件版本身份、跨版本验收缓存、command 自动跳过、工具次数限制、授权目录或业务 Skill 步骤。没有修改 StepResultCommitter 的提交门槛。

## 公共契约与兼容

`RuntimeStepEvidenceState.evidenceDecision` 和对应 prompt projection 字段为可选增量字段。保留现有 schema v1、工具名、参数、Result ID、事件状态、数据库格式和 nextAction 枚举（旧 repair_command_contract 值仍保留类型兼容）。旧历史不需要回写或虚构认证；新派生状态仍可从原回执重建。未带新字段的嵌入式调用继续使用原缺口字段。

影响路径：RunService → runAgentLoop → CurrentDecisionView/StepExecutionStrategy → 独立 Assessor → StepResultCommitter → terminal delivery；Desktop/Local Runtime 和 Multi Runtime 通过 RunService 消费；data-agent/report-agent 精确依赖构建包。

## 先失败回归与实际验证

日志、事件、真实模型脚本和包位于忽略目录 `outputs/runtime-evidence-repair-20261130/`。

- `before.log`：三条新增回归在原实现失败；`tests/fixtures/runtime-evidence/chart-first-accepted.json` 保留原 seq 99/128/157 和准入 binding。
- 定向 175/175 通过：生产回放、额外无效计算声明、必要来源/计算、多个目标、新文件 hash、部分证据、旧诊断、未知副作用、取消/超时/非零退出、readiness/建议/阶段一致、诊断投影、Result 授权/跨用户跨步骤/完整性、提交与重开。
- 新增回归 8/8；物理 accepted 的错误数值仍被独立评估协议拒绝。
- 内核 build/TypeScript 通过；unit 513 项（512 passed、1 原有失败）；kernel 976 项（971 passed、3 原有失败、2 skipped）。失败均在修改前隔离基线复现：TiDB fixture 期望旧查询、no_progress 错误码断言、两条缺本地自定义 Skill 路径。
- Desktop、Local Runtime、Multi Runtime typecheck 均通过；56/56 消费契约测试通过，含真实 Kernel/Supervisor、SQLite/Redis 切换、目录授权重开、对话与产物投影。未安装或操作用户 Desktop 二进制，未对生产 Multi Runtime 新发 Run。
- 隔离 data-agent：typecheck；22/22 Result/产物/用户隔离/历史测试；最终包下生产旧历史只读回放与真实 DataAgent Matplotlib 3/3，通过无效声明保留、一次生成/检查、错误候选拒绝、修正交付、正式 Result inputs、跨用户跨步骤拒绝及重开。此组执行模型为确定性夹具，独立协议回归不冒充真实模型。
- 隔离 report-agent：typecheck；81 项（79 passed、2 live TiDB/Redis migration skipped）；真实模型 HR Run `b06ba24d-8043-42c3-a2b1-0fab16add9ee` 完成 HTML 正式交付并重开，合成人事来源查询 1 次，语义评估 2 次、拒绝修复 1 次，132.104 秒。真实业务源未验收。

## 三次固定真实模型验证

任务、来源和配置相同：受控正式 Result `Orders=7200`、日期 2026-11-30；固定 Matplotlib 单柱脚本附带无 computationInputs 的计算声明；消费者真实 DataAgent，独立新 SQLite/工作区/会话，默认 `deepseek-v4-flash`（provider model `deepseek-v4.1-flash`），真实 resolver/execution/Assessment。来源 Run 用受控模型提交，后续绘图均真实模型。为隔离该缺陷，任务明确提供脚本并要求保留诊断；不宣称任意未约束任务的统计保证。

| Run | 生成/物理检查/语义评估 | 拒绝/修复 | 模型调用 | 输入 tokens | 输出 tokens | 时长 | 交付/重开 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ca3db88e-5452-4dd4-938c-548f70605e42 | 1/1/1 | 0/0 | 7 | 226427 | 3561 | 23.205 s | 完成/通过 |
| 8b9a6821-7e18-499d-aec0-b26b920441b6 | 1/1/1 | 0/0 | 6 | 149033 | 3294 | 20.547 s | 完成/通过 |
| eb5d728c-9c59-45ac-bb68-403a1fb91c8d | 1/1/1 | 0/0 | 7 | 226662 | 3568 | 22.921 s | 完成/通过 |

每次 missing_inputs/unverified 都保留，未补造计算回执。tokens 是 provider 跨调用 usage 总计，不等于费用或独立文本长度。沙箱内先前 3 次尝试因 ENOTFOUND 在调用模型前失败（0 模型完成），另存 live-1/2/3，不抹去失败记录。

两个真实模型负例：物理 accepted、数值 99999 与来源 7200 冲突，被拒绝（5.157 s）；数值 50 与 30+20 相符，但用户要求必要计算来源认证、声明 unverified，被拒绝（10.682 s）。反例早期探针出现 Python 路径错误和缺版本上下文的评估协议错误；修正为消费者配置 Python 与真实 WorkProductContext 后完成，未改内核或伪造版本。

## 源码范围

本次增量只涉及 tool-progress-policy、current-decision-view、step-execution-strategy、decision-working-set、decision-evidence-projection、回归与测试注册。工作区开始时已有绑定 Result、评估投影、产物交接等未提交修改，已快照到 `preexisting.patch`，本次提交不吞入这些内容；打包来源需如实列出其基线差异，不能宣称工作区为 clean HEAD。

生产发布与清理结果另记 data-agent `docs/production-demo-3002.md`，报告应用不部署生产。

## 发布后补充（2026-11-30）

首次打包时未及时核对最后一次构建退出结果：instruction 已在前置分支 return，switch 中残留 repair_computation_binding/repair_artifact_source 导致两个 TS2678；tsc 输出了部分 dist，但没有执行后续 assets 复制。首次包 426 文件仍通过已有消费者和生产镜像回归，但不满足完整可复现构建。已删除两个不可达重复 case、重新完整构建，再打包替换；不改变执行逻辑或认证门槛。此前“最终构建通过”的记录仅适用于早期检查，不覆盖该中间打包，纠正于此。

生产中间版本 Run `00349d3e-282a-46e6-896f-e48440beb48b` 已交付、实时预览/下载及刷新通过，但仍出现 5 次生成/5 次物理检查。只读内部事件确认 seq 158 首次 accepted 后 seq 163 起每轮 `step_execution.policy_applied.currentDecision.nextAction=submit_completion_candidate`，不再出现原 repair_command_contract 矛盾，missing_inputs/unverified 保留。普通任务下模型仍重复操作，不能把三次固定脚本隔离成功外推成所有自然任务无重复；本期完成状态/建议收敛，不通过禁用工具或次数上限掩盖此边界。生产重复的后续语义上下文/模型行为需独立追踪。

验证期间仓库有外部并行提交 `0f0b570` 收录原有基线修改；本任务未操作该提交，不改写其历史。后续完整构建包来源可固定为当前已提交源码，单独登记摘要。
