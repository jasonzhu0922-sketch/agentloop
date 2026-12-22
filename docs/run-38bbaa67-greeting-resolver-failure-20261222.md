# “你好”在 Resolver 阶段失败：38bbaa67

## 正式记录

Run `38bbaa67-4fa0-4238-809b-6cf00f09ecfa` 来自本机运行中的 Multi Runtime；输入只有“你好”。以本机 Redis 正式 Run 和事件记录核对，未修改原 Run。2026-12-22 12:42:03.977–12:42:09.174 UTC，模型为 `qwen3.8-flash`，布局为 `history-prefix-v2`。

三次请求均正常返回工具调用，累计 inputTokens=33209、outputTokens=240、cacheReadInputTokens=7168。尚未进入 Execution 即失败，不能归因为工具执行失败或供应商请求失败。

| 尝试 | 控制与正式拒绝 | 丢失边界 |
| --- | --- | --- |
| 1 | `submit_first_decision` 的 `taskIntent` 和 `memoryIntents` 都为 JSON 字符串；只报告 `/taskIntent` 类型错误 | 独立记忆字段错误未同时形成诊断 |
| 2 | 局部修正使 `taskIntent` 成为对象；`memoryIntents` 仍为字符串 | 记忆校验仅返回文字反馈，没有字段诊断；`conversation-resolution.ts` 因此清空草案 |
| 3 | 重回 `submit_first_decision`，两字段再次成为字符串 | 已修正字段重新生成并退化，三次预算耗尽 |

首次输出的结构错误属于模型提案错误；内核放大失败的根因是同一绑定校验中的独立错误未汇总，且记忆错误无法沿既有草案局部修正。不能通过解析任意嵌套字符串、放宽类型、问候关键词短路或增加重试次数来证明契约恢复。

## 源码修复

`resolver-binding.ts` 将记忆数组形状及 action/intents 一致性错误并入正式字段诊断，与交付字段一起返回。`resolver-edits.ts` 将记忆字段诊断纳入现有局部修正契约。保留当前候选，只允许修正对应字段；合并后执行完整校验，不重新生成有效目标和交付字段。不增加状态账本、工具或兼容分支。

公共 API、事件名、Run 状态、工具名和持久化形状未变；改变的是非法记忆提案的拒绝诊断与修正选项。Multi Runtime、Local Runtime、Desktop 和其他 RunService 消费方共享此绑定路径。

## 验证与边界

- 新增真实失败形状的 RunService 回归：两个字符串字段同时报告，先只修交付，下一轮保留交付并只修记忆，最终正式完成。修复前测试失败，修复后通过。
- 新增记忆 action/intents 冲突回归：两个字段可局部修正，整份候选替换被拒，目标与交付保持原值。
- 首次决策、字段继承/重开、候选替换、会话重建、记忆及 Multi Runtime 模块契约/打包测试共 98 项通过。日志：`/tmp/agentloop-greeting-regressions.log`。
- 内核、Multi Runtime、Local Runtime、Desktop 的 TypeScript 检查通过；后两者未运行完整应用业务流程。未检查 data-agent 的完整消费流程。
- 同配置 `qwen3.8-flash`、`history-prefix-v2`、默认 Resolver/Planner，在隔离内存 RunService 中真实输入“你好”，无业务工具，最终 `completed`，回复“你好！有什么我可以帮你的吗？”。该次有一次交付结构拒绝、两次 planning 与两次 execution 请求，共四次模型调用；只证明隔离场景可交付，不能证明首次决策效率或原应用完整目录下验收通过。
- 未重启本机 Runtime，未发布或修改生产部署，未重放原 Run。正在运行的宿主仍需加载候选构建后单独验收；源码测试和隔离真实模型验证不代表部署生效。
