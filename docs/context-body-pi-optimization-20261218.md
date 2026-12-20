# 对照 Pi/Hermes 的执行正文收敛

2026-12-18。状态：隔离对照完成；正文改写候选未通过问数验收，已撤回该源码改动，未安装/重启。System 原文与逐项审查见[后续审查](system-injection-review-20261218.md)。

本轮目标是减少执行正文中的重复操作说明，保持当前要求、精确输入、正式结果、来源/权限、失败和交付边界。Pi 固定版本 `364f058ce42eadf1c50bf198ae6799829ef09466` 的 system-prompt 按当前工具加入规则，并对相同规则去重；Skill 只先提供短目录。Hermes 固定版本 `aa772f003209b6154b3612687aa4eb3e10ff7bc1` 按实际工具及配置加入指导，并区分稳定/动态内容。来源和限制见[既有比较](pi-hermes-tool-context-comparison-20261216.md)。本轮重新校验所用 Git blob；GitHub HEAD 探测失败，不宣称固定版本是最新版本，不执行上游代码。

范围澄清：这是 AgentLoop 通用内核标准化，PDF、路线和问数均是验证样本，不引入问数特例。最终会话答复与工作区交付能力可以并存；按正式当前动作、权限与交付义务决定相关指导，不以最终展示面限制合法工作区使用。先前将 workspace/document 指导画像直接判为会话交付错误的结论已撤销。

## 当前发送项到目标

| 当前说明载体 | 正式事实来源 | 收敛后的责任 | 保持的精确信息/消费路径 |
| --- | --- | --- | --- |
| toolSelectionPolicy 多段长说明 | 当前工作/注册工具/正式输入绑定 | 只保留局部方法选择与一次共同 Result 使用规则 | currentPlanStep、resultBindings、当前工具范围保持原字节 |
| evidenceProductionPolicy | executionBinding.evidenceProducers | 保留真实生产者事实和显式方法义务 | 不把相似证据种类当作已执行 Skill 方法 |
| decisionAuthority 常驻解释 | 正式 decisionLedger | 有已接受选择时才发送其规则 | decisionLedger 与当前授权不改变 |
| stepDependencyContexts 与 conversationReuseContext 的通用重复说明 | 正式 ResultBinding、原 Plan 进展与会话候选 | 保留各自事实及特有的历史/候选边界，共同规则由 toolSelectionPolicy 拥有 | 输入只来自 Runtime 准备；摘要不冒充正文，候选不获得 reader 权限 |
| stageEvidencePrecedence | 与共同 Result 规则重复 | 合入共同规则，删除独立重复载体及只按 data_analysis 分支 | 当前成功同范围证据与历史冲突的处理、来源与 caveat 保持 |
| evidenceAcquisitionDiscipline | 正式获取工作与当前工具 | 保留读到精确来源、范围和缺口的规则；只对当前存在的工具给导航 | 不要求寻找未暴露的 visible/source/web 操作；独立读取仍可批量 |
| Skill artifact workflow 说明 | 当前精确 Skill、执行根与当前证据契约 | 缩短重复操作教程，保留受保护脚本、路径、QA 与完成边界 | 命名动作与命令授权保持，警告不变成新强制 QA |

实施入口限制在 `execution-context-policy.ts` 与对应消费回归，不修改工具 schema、事实类型、授权策略、正文生命周期、默认布局或未知效果保护。类型化字段仍通过既有 stage assembly 与 promptSections 发送，不解析最终 Prompt 反推来源。

## 对照与应用边界

以先前验收包 `015bf02c952a` 为冻结内核基线；目标源码与该包的源指纹一致。编译目标文件后仅把其 JS/d.ts 覆盖进隔离候选，其余归档文件必须与基线相同。共享工作区其他内核改动不混入这次因果比较，也不回退它们。该包组装方式仅用于隔离改动实验，不是新的产品兼容分支或安装流程。

先用实际阶段构造器测完整正文，核对精确事实相等、条件指导、依赖与跨 Run 输入、撤权和两种供应商最终发送；再用同输入和配置的新 Run 对照交付、首次选择、调用/修正、正文首轮/峰值及总 Token。若正文减少但新增补读、修正或业务降级，不能判为通过。源码/候选、安装重启和真实业务分别记录。

## 实际结果与回撤

| 观测 | 基线 | 正文改写候选 | 结论 |
| --- | ---: | ---: | --- |
| PDF 首轮 Runtime 字符 | 32,277 | 30,802 | 减少 1,475（4.6%） |
| PDF 执行 Runtime 峰值 | 59,236 | 57,774 | 减少 1,462（2.5%） |
| PDF 总输入 Token | 185,062 | 183,372 | 样本少 1,690（0.9%） |
| PDF 模型调用 | 8 | 8 | 均无工具失败，20 页顺序/内容流/尺寸核对通过 |
| PDF Run 用时 | 38.395 s | 44.938 s | 候选更慢，不能宣称加速 |
| 明确类别问数调用（相同前置回执修正） | 13 | 31 | 基线完成，候选 failed / STEP_NOT_COMPLETED；不能接受 |

原问法的基线与候选还选择了不同分组，不作为同业务净收益对照；失败均保留。补充题明确要求“按原料类别分别汇总”，期间仍为用户已确认的完整自然日。发现的 Native MCP 局部前置检查错误分类已单独修复：明确的 context/discovery 作用域和不可变目标检查用 PreparationRequestError 返回具体参数路径，保留 not_started；后效果未知不变。最终配对两组共同使用该修正，不能把它的收益归给正文改写。

候选源文件与测试已经恢复到本轮开始前快照；未覆盖共享工作区其他内核改动。隔离包、[撤回状态](../verification/context-body-pi-20261218/body-proposal-status.json)、[候选补丁](../verification/context-body-pi-20261218/body-proposal.patch)和失败 Run 均保留。离线投影四组检查的非说明事实一致，正文减少约 3.6%–10.0%，仍不能代替实模业务验收。

验证：隔离候选聚焦结构回归 81 通过，Local/Multi/Connector 消费 25 通过，Data Agent 消费 60 通过及类型检查通过；撤回后当前源码的两个目标回归文件通过。共享工作区新增 aa952fb7 结果承接测试在冻结基线和候选均失败，属于旧冻结内核未包含后续正式结果承接改动的边界，未据此宣称完整当前内核通过。下一轮必须以完整当前源码重新建立基线。
