# 规划参数边界修复与验证（2026-12-11）

## 真实失败与首个错误边界

Desktop Run `4e863701-ec9f-4bae-86a9-340212e9ee8e` 的事件账本显示：第一轮 `planning.draft.received` 保留的候选是字符串，包含尾逗号，无法解析为 JSON。内核在确认参数是对象之前检查 v2 schema，把它诊断为 `/schema` 缺失，并提供字段修正工具。第二、三轮因此都无法在字符串上修改字段，最终以 `Correction parent is not an object` 和 repeated_failure 结束。原 Run 仍是失败，未重写历史或宣称交付成功。

## 修复与兼容范围

- `ModelPlanner` 在协议／字段校验前确认候选是 JSON 对象。非对象走既有 `outcome_plan_arguments` 完整重提路径，不产生虚假的字段诊断，不尝试容错解析非法 JSON。
- 字段修正工具只对对象候选开放；旧宿主留下的“字符串候选 + /schema 诊断”checkpoint 在新宿主重开时也走完整重提。
- 影响内核规划→修正→Admission，以及调用 ModelPlanner 的 Local Runtime、Desktop、云端 Runtime。没有修改公开 API、工具名称/schema、默认规划协议、授权、持久化格式、完成判定或 Prompt 布局。v1 读取／恢复和 v2 新 Run 保持既有路径；新增 guard 不升级旧 Run 协议。
- 模型仍必须重新提交结构化计划；不自动补 JSON、改写模型业务选择或放宽验收。

## 已执行验证

- 内核构建通过；候选内核构建后 Desktop 与 Multi Runtime 类型检查通过。
- `plan-draft-continuity.test.ts` 的 34 项通过，其中新增 4 项覆盖 Chat Completions／Responses × stable-prefix／history-prefix 的实际适配器 HTTP 边界、非法 native JSON、完整 v2 重提、稳定系统前缀及旧错误 checkpoint 恢复；HTTP 响应使用受控 fixture，不是真实供应商调用。
- 与 `planner-source-constraints.test.ts`、`recovery-step-identity.test.ts` 合并运行共 72 项，69 项通过。其余 3 项为 ToolSource 的 verifier_unavailable 和两个旧恢复测试失败；通过进程内去除本次两个 guard 的基线运行，同样复现这 3 项。未扩大本次修复去修改它们。
- context-projection、context-presentation、prefix-cache-contract、history-prefix-contract 共 58 项通过。
- Local Runtime evaluation-contract 的 3 项通过；Desktop HTTP 消费路径 5 项通过，覆盖 v2 首次规划与精确源读取、写入文件与完整修订、工具准入及 HTTP 会话边界。Desktop 测试需监听 loopback，沙箱首次 EPERM 后在批准的执行环境重跑通过。

## 验证边界

未安装或重启用户当前 Desktop，未重放失败 Run，未使用真实模型重新生成周报，未做应用业务交付验收；云端完成类型检查与共用适配器验证，未启动云端业务链路。源码测试、候选包构建及类型检查不代表安装重启或真实模型验收。

紧随失败后的 `POST /api/presence → 403` 属独立的会话校验／云端在线状态上报接口。没有证据显示它触发规划失败；仅凭该行无法区分具体鉴权／上报拒绝原因，本次未修改其行为。
