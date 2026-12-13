# 云端任务默认工具权限修复（2026-12-05）

## 复现与根因

截图中的失败事件 #218 属于 Run `29432a4d-033f-4f87-bc46-a8a2f8d5beb1`，原始输入为“帮我写一份清晰的项目周报”。原始事件保存在本机 `data/platform-local-verification/general-01/runtime.db`。

- 意图识别将交付目标设为 `workspace_artifact/document`，规划选中 `docx` 和 `pdf` 两个 Skill。
- Router 的 `taskFromRequest` 将每个云端任务的 `allowDangerousTools` 写死为 `false`。该值经调度、Host 传入 RunService，导致文件写入、转换及命令工具在规划前被移除；当时规划可用工具为 29 个。
- 6 次规划提交均因缺少文件生产工具被拒绝。后续提议改为对话文本也无法改变已锁定的文档交付目标，最终第 218 个事件记录 `PLANNING_ERROR`。模型请求正常返回，不是接口超时或 Skill 未发现。

首先断裂的是应用入口的授权契约：通用助手必须能使用工作区写入与执行能力完成文档任务。

## 修复与兼容边界

按用户要求，Router 新任务统一设置 `allowDangerousTools: true`；浏览器字段不覆盖服务端策略。文件/命令执行仍经过既有工作区约束和 Host/模块授权。明确的业务模块策略继续有效，不修改旧 Run、历史 dispatch 或恢复快照。

只修改 Multi Runtime 应用入口、说明及测试；没有修改 AgentLoop 内核、Prompt、工具 schema、公共导出、持久化结构或代理协议。Desktop、Data、Report、HR 的入口行为未更改，本轮未对这些应用另做业务验收。

新增 `cloud-task-tool-authorization.test.ts` 并加入标准 `test:contracts`：请求解析 → 持久 Router 调度 → Runtime Host → 实际内核 ModelPlanner/Admission → 写入周报 Markdown → 运行命令 → 文件交付。模型响应固定，文件、命令及交付链路真实执行；断言一次规划通过、Run 权限值、落盘内容、工具完成事件和可读取的产物目录。

## 实际验证

- Multi Runtime 类型检查通过。
- 标准 `test:contracts` 19/19 通过（11 项核心契约、5 项云端边界、2 项部署路径、1 项新增实际工具交付链路）。
- 新回归及相关任务/调度/工厂用例 5/5；HTTP 身份、Host 绑定及云端边界用例 7/7。
- 初次较宽回归 134 项中 129 通过：4 项受沙箱回环监听限制，提升权限重跑后通过；剩余 1 项为既有轮次上限提示文案不一致（`Router preserves Host round-limit failures for browser replay and recovery`），不在此次修改链路内。未宣称全量通过。
- 使用已配置的 `deepseek-v4-flash`、相同原始输入、已安装 Skill 和 action-aware 策略，在独立 SQLite/工作区通过真实 Router/Host/内核链路验证。Run `55605eb3-8c7e-4be5-8e44-f96bfebb1b1b` 一次规划通过，`docx` Skill 成功加载，文件写入、命令执行、产物验证与注册成功，记录 `terminal.delivery_committed` 和 `run.completed`。
- 真实模型生成 `项目周报.docx`（10,928 字节）。请求没有项目事实，因此内容为带待补充项的模板；没有人工排版/内容质量验收。沿用原失败 Run 的 `auto_approve` 评估方式，完成状态不代表独立质量评审。
- 私有验证脚本、事件摘要及日志位于 `outputs/cloud-default-tools-20261205/`，未写入模型凭据。

检查两个本机 Host 均无运行任务后，重启原 `start-local.mjs --runtimes 2` 验证栈，保留 `AGENTLOOP_RUNTIME_STATE_BACKEND=sqlite`、`RUNTIME_DATA_ROOT=./data/platform-local-verification` 及原数据库/工作区。Router 8788、Host 8791/8792 的 `/healthz` 和 Web 5174 均返回 200；此项仅确认重启恢复，业务链路证据来自上面的独立真实模型 Run。新提交任务采用新默认值；原失败 Run 未改写。未推送、未操作生产服务。
