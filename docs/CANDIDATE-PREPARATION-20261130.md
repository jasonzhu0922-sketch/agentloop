# 候选准备阶段与执行前后证据投影（2026-11-30）

本轮仅实施优化 1、2：证据就绪后显式准备候选；区分执行前模型解释与执行后提交事实。按用户后续要求提交内核实现，并已更新本地 data-agent 依赖；未推送或部署生产。已有无关文件未修改。

## 首次错误边界与实现

生产 Run `00349d3e-282a-46e6-896f-e48440beb48b` 首次 accepted 后，Runtime 已建议 `submit_completion_candidate`，但模型仍处在普通 `current_to_next` 阶段，`currentDecision.remaining=完成产物验收` 又呈现为当前进度。后续五次 PNG 相同、五次物理检查 accepted；不能据此推断中途发生语义拒绝。

- `DefaultLoopStepPolicy` 从同一 `CurrentDecisionView.candidateReadiness` 与 `nextAction` 派生 `currentStage.phase=candidate_preparation`。阶段目标要求比较用户范围、授权来源与当前文件，然后提交候选。发现具体新缺口仍可调用工具；不提前启用预算收敛、不缩减工具目录、不自动完成或批准。
- `projectDecisionWorkingSetForPrompt` 将原 `currentDecision/parallelDecisions` 投影为 `actionHistory.beforeExecution/afterExecution`。执行、独立评估、恢复规划共用此投影。保留原文、已提交回执、未知副作用、语义 items 与诊断；执行成功不会自动关闭语义问题。
- 普通动作可以引用 Runtime 当前已授权、已准备的跨 Run 输入 Result。执行前冻结其来源、内容版本和作用域，提交 checkpoint 的可选 `contextInputResults`；模型文字和 stdout 不能创建该记录。验证 Run、Plan、版本、Step、用户、会话、binding digest、完整性和可用窗口。输入来源单列为 `inputResults`，不伪造本地 Tool observation 或 `read_result`。
- 恢复规划复用当前 Plan 的正式 Result bindings，保留有来源的历史判断；不重新授予来源权限。

## 公共契约与兼容

新增字段均可选：`LoopStepFrame.currentStage.phase`、`ExecutionHistoryBasis.contextInputResults`、`DecisionWorkingSet.currentDecision.inputResults`。`mode`、预算、工具名及业务输入输出、Result 授权和正式交付契约保持原有行为。内核对外审计视图的 `currentDecision/parallelDecisions` 保持兼容；**模型提示 JSON** 改为 `actionHistory`，三条内核消费路径同步调整。旧历史没有新增 checkpoint 字段时不补造输入证明；旧回执和原文保留。不增加数据库完成状态或第二套持久化权威。

## 回归与真实消费验证

先增加生产 accepted 边界回放回归，原实现失败记录：`outputs/candidate-preparation-20261130/before.log`。新增 13 项回归覆盖阶段与预算、生成后验收、执行前后投影、评估/恢复一致、语义错误拒绝、必要补证据、跨 Run 输入与用户/步骤/版本/完整性/窗口隔离。生产夹具只包含截至首次 accepted 的真实提交事件；不重放副作用。

- 最终相关内核回归 **305/305 通过**；最后恢复 binding 调整的专项 **67/67 通过**。
- 内核完整 build 成功（包含 assets），打包后检查真实消费。
- Desktop、Local Runtime、Multi Runtime 类型检查通过；Local 执行/重开、Desktop 产物与 Multi 流式消费测试 **40/40 通过**。
- 隔离 data-agent 使用打包内核，Result 复用、真实 matplotlib、产物交付、排除工具、跨用户 HTTP/Run/SSE/历史/重开测试 **20/20 通过**。最初未指定 Python 的绘图测试失败，使用应用配置的 Python 后通过；未隐藏失败。
- 隔离 report-agent 类型检查与相关消费回归 **12/12 通过**。真实模型通过实际应用、真实声明脚本和模拟业务接口生成 HTML、物理检查、独立评估、正式交付及重开读取。Run `09e91223-5881-4ae4-8de9-bea0e544edb5`，1 次业务查询，1 次语义评估，46.376 秒，模型 input/output tokens 为 586680/7896。业务源为 fixture，非生产业务数据。
- 全量 unit：526 通过、1 失败（TiDB migration mock 预期与现有 SHOW CREATE TABLE 行为不一致）；全量 kernel：902 通过、7 失败。沙箱外重跑涉及的四份文件：87 通过、2 跳过、0 失败。剩余为缺失 data-analysis Skill 目录的两个 Planner 测试和已有 failure-report 断言。额外 agent-loop 相关运行的 3 个失败（schema required 顺序、旧候选 raw projection 断言）在独立 HEAD 源副本同样复现。TiDB 和 failure-report 也在 HEAD 源副本复现。本轮未修无关基线失败，未宣称全量通过。

日志、模型事件、Plan、候选阶段和工具预算、交付与重开证据在 `outputs/candidate-preparation-20261130/`。消费者隔离副本位于 `outputs/runtime-evidence-repair-20261130/consumers/`。后续已将包 `dafc35d3c752` 安装到本地 data-agent，类型检查及 41 项消费回归通过；实际应用真实模型 Run `b39e5547-ce3a-4c8e-ba01-4193e371ab3e` 生成、物理检查、语义评估各 1 次并完成正式交付和重开，详见 data-agent `docs/kernel-candidate-preparation-20261130.md`。report-agent 实际安装未改动。

## 三次相同自然语言真实模型复验

模型 `deepseek-v4-flash`，相同来源和配置，每次新 SQLite、工作区、会话。来源 Run 使用受控完整 Result（Orders=7200、2026-11-30）；后续解析、执行、独立 Assessment 使用真实模型。请求只说明复用上轮、单柱 Orders、PNG 预览下载；未提供绘图脚本、固定工具顺序或次数限制。以下 tokens 为后续 Run provider usage 汇总（input 已包含缓存，不能再加 cache 项）。

| Run | PNG 写入 | 物理检查 | 语义评估 | 失败动作/修复 | input/output tokens | 时长 | 交付/重开 |
|---|---:|---:|---:|---|---:|---:|---|
| `0b706802-3db1-48c9-81e6-3840244623c3` | 1 | 1 | 1 | 1 次错误 cwd，修正 1 次 | 260536 / 3715 | 21.083 s | 通过 |
| `1a8ef214-e2df-4b1d-92de-b297fe8f7bdd` | 1 | 1 | 1 | 0 | 221518 / 3703 | 20.567 s | 通过 |
| `7f1b2182-50b9-4d6e-8614-5bd347ba9355` | 1 | 1 | 1 | 1 次错误 cwd，修正 1 次 | 259783 / 3805 | 21.745 s | 通过 |

三次首次 accepted 后的下一次模型执行请求均进入候选准备，保留 17 个工具与 16384 输出预算；验收后额外 command 为 0，候选拒绝为 0。`final-live-1..3/verification.json` 保存实际阶段与 `actionHistory`。三次无未认证声明，诊断保留由生产回放和独立评估回归验证，不能把这三次当作真实模型 unverified 场景验收。

此前同一普通任务的探索批次也全部保留：`live-1..3` 中第一次绘图/检查各 1 次；第二次为补计算声明多执行 1 个只输出回执的脚本，没有重绘；第三次为补声明重绘同内容 PNG 1 次、再次检查。其错误仍属于模型对声明诊断的过度修复，不能因最后三次成功而删去。指标以 PNG 实际 fileChanges 统计生成，不能把所有 command 都当作重绘。

最后打包另补了恢复规划 Result binding 投影，三次模型运行的执行/阶段/评估实现相同；该末次恢复改动通过专项测试，未追加真实模型恢复 Run。包摘要和逐次数据见 `summary.json`。

## 仍待解决与未验证

- **待解决：生产自然语言绘图出现 5 次重绘。** 本轮消除已定位的阶段与解释投影问题，隔离验证表现改善，尚未部署复验；探索批次仍有 1 次无必要相同内容重绘，不能关闭此事项。
- 另记 `computer_run_command.cwd=@workspace` 别名路径失败：最终三次中两次出现，随后修正有效路径；本轮不扩展修复范围。
- 未实施重复动作诊断优化、文件版本身份/跨版本验收缓存、自动跳过 command、次数限制或业务 Skill 固定工具步骤。
- 未运行已安装 Desktop GUI 实际模型会话、Multi 跨设备真实模型会话、生产模型 Run 或生产业务源；上述类型与消费测试不能替代这些验收。report-agent 真实业务源、最终补充的恢复绑定真实模型恢复流程未验证。
