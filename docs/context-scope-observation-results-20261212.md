# 决策上下文作用域：首批旁路观测实现与验证

2026-12-12，依据[增量提案](context-scope-and-refresh-design-20261212.md)。本次只落实解析与正式规划的 HIL/来源旁路计数，不代表提案的观测准入、首个模型闭环或跨阶段扩展已经验收。

## 实现与事实边界

- 在 RunService 的既有模型 Action dispatch 后、调用适配器前读取 HIL 请求、已接受回答和当前 Run 来源。解析使用已有 telemetry purpose，正式规划使用 `plannerRequest`；不解析 Prompt、不虚构 Plan/Step、不新增 request/attempt/checkpoint 身份。
- `observeDecisionInputs` 从正式请求状态判断开放项；回答须匹配请求、revision 和 Plan/Step scope，歧义及旧记录缺口保持 unknown。只对类型化 `source_files` 识别文件选择，不比较自由文本问题，不因已有附件阻止第二份文件请求。旧 `file_ref` 另计覆盖边界。
- 文件选择保留请求→字段→来源的关系数量。相同字节、相同来源在不同请求中的选择不合并；阶段目录与当前来源按 ID/sha256/status 比较，记录 ready metadata、未就绪、版本不符或未知。
- 目录是**阶段装配输入**。本次没有为它建立逐来源 presentation 映射，字段纠错请求也可能不重发目录，因此明确记录 `presentation=unknown`、`transport=not_observed`、`authorization=not_observed`、正文未观测、恢复能力 unknown。ready metadata 不证明接受时的完整版本凭据、实际读取、权限、供应商收取、模型理解或正式决策提交。
- `context.decision_inputs.observed` 持久化固定大小的计数、阶段、耗时与既有 requestId/actionId；不存问题、文件名、字段值、source ID/hash、正文、错误原文或推理。读取来自独立拥有者，记录 `independent_owner_reads`，不能作为一致快照。
- 旁路失败只记 `context.decision_inputs.unavailable`，不伪装为零值，不改变主模型调用或 HIL 控制结果。当前观测读取发生在模型调用前，有额外数据库及事件开销；真实负载下的 CPU、存储和尾延迟尚未测量。

## 兼容影响

生产代码范围为内核 RunService 的内部模型包装及内部观测函数。公共 API、模型/工具输入输出、Plan/HIL 状态机、来源授权、持久化 schema、产物交付及默认策略保持既有契约；新增事件沿已有开放字符串事件通道传递。未添加供应商参数、Prompt 内容、角色、正文释放或布局切换。

实际消费者包括 Local Runtime（Desktop 与云端 Host 的内核消费）、Router/Host HTTP 上传和模型代理、Desktop 会话事件投影。新增事件不关闭 Desktop 的等待卡、不成为 assistant 正文，原有技术事件页脚仍会显示最新事件名称。观测没有加入独立 Assessment、Recovery 或恢复专用模型的视图，不声称这些入口已覆盖。

## 已执行的验证

| 边界 | 结果 |
| --- | --- |
| 内核定向回归：decision-input-observation、planning-prerequisites、human-loop-uploads、runtime-actions、context-projection、context-presentation、prefix-cache-contract、history-prefix-contract | 94/94 通过 |
| 新观测回归 | 覆盖开放/已答、revision/scope 歧义、旧记录、第二份输入、同字节不同身份、版本变化、来源删除、重复/乱序重算、畸形值、有界隐私输出、旁路失败不阻塞 |
| 正式 RunService 链路 | intent/plan 两种前提等待后关闭并重开 Runtime；同 Run 接受补传、恢复规划、实际读取两份文件、写入并登记交付；观测关联持久 Action。模型为确定性 fixture |
| 内核候选产物 | 内核 TypeScript 检查及 `npm run build:kernel` 通过；消费方使用本次构建的 workspace 包 |
| Local Runtime、Desktop、Multi Runtime | 三者类型检查通过 |
| Local evaluation-contract/model-settings、云端 planning-input-attachments/prompt-prefix-proxy | 34/34 通过，包含实际本机 HTTP；首次沙箱拒绝监听端口，授权沙箱外重试后通过 |
| Desktop conversation | 45/46 通过；本次新增的旁路事件/HIL 卡回归通过 |

Desktop 剩余失败为 `pure presentation snapshots remain exactly aligned with Multi Runtime, not its transport`：`projections/assistant-event-projection.js` 的复制文件与云端原文件已有差异，包括 candidate.approved 的提示和已有 Plan 状态逻辑。本次未修改这两份实现，也未放宽对齐断言；不将整份 Desktop 套件报告为通过。

内核新增测试已加入默认 unit suite。上述 94 项是定向回归，不是完整测试套件。既有协议回归检查 Chat Completions/Responses 的实际 SDK 请求体及稳定前缀；本次未取得新增旁路在真实供应商请求中的专用前后字节对照，不能从无 Prompt 修改推导完整业务验收。

## 尚未达到的门槛

未安装发布包或重启 Desktop/云端服务；未使用真实模型复跑原始私有资料，未修改失败 Run `4d9d3aca`。没有收集到提案要求的 HIL、用户纠正、换叶、撤权四类真实供应商样本。当前确定性结果不能证明模型首次继续规划率、重复索要率、正文实际使用率或质量收益。

下一步先将这些旁路事件与既有实际请求边界、正文增长/重复量、原始 usage、读取和交付记录关联，并补齐真实样本。解析/规划计数也不含完整当前约束、仍缺精确范围、可信 reader/grant 或正式提交前版本复核；这些是首个闭环及执行→评估→恢复扩展的后续工作。旧 Run 固定 v1 在 v2 宿主恢复的专项验收尚未在本次新增覆盖，不因旧记录 unknown 测试通过而宣称完成。

在上述证据具备前，继续保持 shadow，不切换当前视图、默认布局或生命周期策略。移除旁路 observer 即可停止新增计数；原 HIL、来源、授权与历史继续由已有拥有者管理。
