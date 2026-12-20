# P0 外部模型复验边界

2026-12-16。P0 影子运行使用了旧版 Planner prompt，8 个请求完成，首次工具决策无修正且交付通过。随后在本地 Planner prompt 中加入“按叶选择具体操作 capability，不用 `authorized_tool_use` 兜底”的约束，并通过本地 Chat/Responses provider wire fixture 回归。

首次尝试用同一隔离任务向配置的 DeepSeek provider 复验修改后的 Planner prompt 时，自动审查拒绝了请求：该调用会向配置 provider 发送 AgentLoop 内部 Planner prompt 与工具 schema。当时用户随后明确授权外发，于是按授权重跑。

获授权的 Run 完成，9 个请求，artifact 已注册且符合任务，但首次决策未通过：出现一次 recurringTime 修正。Plan 声明 workspace_file_read、workspace_command_computation、workspace_artifact_write 与 artifact_acceptance，没有 authorized_tool_use；实际使用 search、write、verify 与 register 工具。[候选集合分析](capability-plan-authorized-review.json)显示一个任务里的 schema 影子约减少 4.5–4.7K 字符，并保留本次所有调用。模型实际仍收到完整工具目录，所以减 schema 后是否仍能正确决策尚未验证。

本地结果：[Planner v2 Chat/Responses 测试](plan-draft-capability-prompt.log)2/2 通过；[工具影子可调用回归](shadow-contract-test.log)1/1 通过。完整 `planner-source-constraints.test.ts` 当前为 6/32 通过、26 项失败；多处 fixture 仍提交旧 `agentloop.outcomePlan/v2`，而当前 Planner 要求 `agentloop.planDraft/v2`，整组测试迁移尚未完成，不能报告 Planner 回归全绿。
