# Run 21a5c84f 内部状态进入最终答复的诊断与修复

2026-12-06。源码修复与本地构建已完成；未重启 Router / Runtime Host，未修改原 Run，未发起真实模型新 Run。

## 结论与事件证据

Run `21a5c84f-a4f7-4bee-b8e8-4afcf01fcc4d` 的请求是“把文件合并”。最终模型答复输出了 `current_turn_state` / `agentloop.currentTurnState/v1` 格式的内部状态，包含工作集指令、证据引用、工具历史和产物状态。该内容随后被自动批准并正式提交，前端展示的是已保存的最终输出。

证据来自本机 Redis 的原 Run 424 条持久化事件，读取后导出到临时文件分析，没有修改线上存储。关键顺序如下：

| seq | 事件 | 观察 |
| --- | --- | --- |
| 208 | tool.completed | 合并命令 exitCode=0，报告输入 1 页 + 3 页，输出 4 页，283,866 字节 |
| 240 | tool.completed | verify_artifact_acceptance 对 merged-pdf.pdf 返回 accepted |
| 273 / 304 / 334 / 364 | tool.completed | register_artifacts 返回同一文件的登记回执；重复登记另见后续排查边界 |
| 372 | model.request.started | 最后执行请求为 qwen3.8-flash、Chat Completions、history-prefix-v1 |
| 414–416 | assistant.streaming / model.request.completed / assistant.committed | 响应 finishReason=stop、toolCallCount=0、contentLength=9811；正文为内部状态 |
| 419–420 | skill.compliance.assessed / candidate.approved | rule 评估放行；理由明确为 Run 固定的自动批准模式 |
| 421–424 | loop.completed / plan.step.completed / terminal.delivery_committed / run.completed | 同一份 9811 字符正文进入最终交付 |

没有捕获当时完整的供应商 HTTP 请求与响应原文，因此不把“逐字复制输入”和“模型重构内部状态”混为已证实事实。持久化流式和模型完成边界足以确认，这段内容来自模型答复路径，并非前端主动拼接 server state。

## 第一个失效边界与修复

既有 `isInternalEvidenceMarkupCandidate` 识别旧 Runtime evidence、provider reasoning 和展示占位标记，但没有识别 `current_turn_state` 及其 schema。模型答复因此绕过候选修复，进入允许自动批准的评估路径。仅增加模型保密提示、关闭自动批准或在页面上删除文字，都不能恢复完整契约。

契约是：保留内部执行事实和原始日志；用户答复只交付面向任务的内容；内部协议正文必须在候选评估前退回模型重写，即使采用 auto_approve 也不能直接提交。

本次改动：

- 将内部协议识别与公开文本投影集中到 `internal-runtime-markup.ts`，补齐 current-turn state 标签及 schema。
- 继续使用已有有界候选修复和失败路径；发现内部状态后要求模型基于现有证据重写，不裁剪后冒充合格完成答复。
- 流式输出在发布前隐藏完整和未闭合的内部包络，保留原始 ModelResponse 供候选拒绝、诊断与恢复。逐字符拆包覆盖标签和 JSON schema。
- 公开事件回放覆盖 `output`、`partialOutput`、`candidateOutput`，Run/Host Outcome、Host Plan 步骤、Round 输出与待评估候选的展示也应用边界。
- 为宿主缓存新增导出 `publicRuntimeDeliveryText`；Router 会话历史读取已有 assistant_output 时应用同一边界。原始存储不做批量改写。
- 历史已污染的最终答复明确显示“本次答复包含内部运行信息，已隐藏。”；完成状态和产物回执继续沿原协议交付。

## 兼容性与验证

公共类型、工具名称和参数、事件名称、Run 状态、持久化 schema、产物身份和交付协议保持原契约。新增导出供 Router 缓存读取使用。公开文本的变化仅针对保留的内部执行 / provider 协议标记；普通业务 JSON、HTML、正常答复继续展示。该识别不构成任意私密信息、任意编码变体的通用防泄漏保证。

本次没有改 Prompt 构造、布局默认值、消息角色、工具目录、Token 预算或 usage 语义；工作区中已有的 internal-information-policy 改动并非本次新增。

实际执行：

- 内核构建成功；Multi Runtime、Local Runtime、Desktop 类型检查通过。
- AgentLoop 完整测试文件 128 项：121 通过、7 失败。临时副本保留原有工作区改动，只恢复本次改动前的候选识别和流式发布逻辑，同样复现这 7 项失败；增加的 3 项状态泄漏断言在旧逻辑下失败，在修复后通过。既有失败涉及失败恢复、Planner schema、结构化候选投影与证据进展，不在本次修改范围。
- prefix-cache 与 history-prefix 实际 SDK 请求体、事件查询、Host 投影及云端会话展示回归通过；RunService 的真实 auto_approve 路径另有回归，确认内部候选先被拒绝并重写，旧 Run/Outcome 读取被隐藏且原始数据库记录不变。
- 新旧代理协商、两协议 HTTP 路径、Local 模型配置持久化 / 重开：25 项通过。测试需要本机临时监听端口；沙箱内 EPERM 后在获准环境中重跑通过。
- 云端 Web、Desktop 投影和 Router 历史缓存新增回归通过。原 Run 全部 424 条真实事件分别经过当前公开事件边界与两端实际投影函数回放，均保持 Run=completed、merge-pdfs=completed，最终答复替换为隐藏提示，不包含 current-turn state。

Report Agent、HR Agent、Data Agent 的 RunService / 事件消费入口已做源码范围检查；未安装本次构建，未运行它们的新业务 Run，不宣称这些应用完成兼容验收。云端 Web / Desktop 此处完成的是实际持久化事件的离线投影回放与消费路径测试，未进行重启后的浏览器验收或真实供应商新 Run。

## 生效与剩余边界

当前运行进程尚未重启，源码和 dist 更新不等于已加载新代码。需在可重启窗口使 Router 和 Runtime Hosts 加载新构建，再验证旧会话重开及新的文件合并 Run。原 Run 和文件保持原样，不能把旧污染答复直接改写成一条未经模型 / 评估的新成功说明。

原 Run 在首次登记后仍重复 register_artifacts，本次没有复现和修复其状态消费原因。文件成功生成和基础验收回执，也不等于本次重新完成了 PDF 渲染与内容质量验收。
