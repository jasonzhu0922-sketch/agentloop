# 管理端 Run 跟踪（2026-12-06）

管理端新增“运行记录”，入口 `/admin/runs`。覆盖当前云端 Router 接收的所有用户任务，每个 Assignment 独立展示，包含派发失败、已接收的 Run 及 checkpoint 恢复产生的子 Run。独立 Desktop 本地执行未接入这条上报链路。

## 页面与数据

- 列表展示用户/租户、Agent、实际模型与请求模型、Runtime、提问和回复摘要、运行/终态、单 Run 输入/输出/合计 Token。
- 支持 Run、用户、租户、会话、提问搜索，状态、Runtime ID、实际模型 Key 筛选，每页 25 条。
- 详情展示完整提问与已保存的终态回复，更多信息包括会话、分配 ID、时间、错误、缓存明细和用量覆盖。进行中的 Run 尚无终态回复时明确显示未记录。
- 列表读取 Router 持久化快照，不批量联系 Host。详情尝试刷新单个 Host；Host 不可达时保留已记录的终态、回复与用量，标注数据来源。页面通过刷新获取最新列表。
- 旧终态记录沿用已有 `mr_turns`；旧 Host 没有用量字段时显示“用量未上报”。详情联系升级后的 Host 时可补充用量与模型，而不重新提交任务。
- 会话删除仍按原规则删除任务树及其 Run 观测记录；此入口不是永久保留审计库。严格本地历史内容不在平台展示或参与提问搜索。

## 用量口径与契约

Host 在原有 Run 状态响应中添加可选 `usage`，汇总 `model.request.completed`，覆盖使用同一请求遥测链路的意图、规划、执行、评估、压缩等阶段。不再次累加 `assistant.message`、`assessment.*`、`context.compaction.model.completed` 等重复阶段事件。首轮读取已有事件，后续按事件游标增量读取；内存最多保留 100 个 Run 的请求计数/用量回执，不缓存正文或工具载荷。

`inputTokens`、`outputTokens` 及合计表示已上报调用的累计值，缺失字段保留未知。供应商没有显式 total 时，只有某次调用输入、输出均已报告才计算该次 total。缓存读取已经包含在输入 Token 中，不再次相加。缓存明细只接受 `cacheUsageReporting=reported` 的字段，保留明确的 0，旧事件或未报告明细维持未知。

页面展示完整用量调用数/总调用数，以及缓存明细覆盖率。失败、取消或进行中的调用可能没有用量回执，已知合计不代表完整账单；底层供应商重试若没有独立回执，也不能从这些事件还原其费用。

新增 Router `0009` 迁移创建 `mr_run_observations` 并添加开始时间索引。持久化实际模型、用量及观测时间；原有任务、会话与终态表及写入语义保持不变。观测必须匹配已接收 Run 身份，迟到 running 观测不能覆盖终态用量。模型字段与 usage 均可选，旧 Router/Host 的读取兼容保留。

API：

- `GET /v1/platform/admin/runs?limit=25&offset=0&q=...&status=completed&runtimeId=...&modelKey=...`
- `GET /v1/platform/admin/runs/:assignmentId`

均先验证部署配置中的平台管理员身份，普通用户与服务 Token 不能通过。每次最多 100 条，筛选参数校验、搜索字面量转义、页面文本 HTML 转义保留。

## 实际验证

- `npm run typecheck --workspace agentloop-multi-runtime`：通过。
- 新增 `tests/admin-run-tracking.test.ts`：4 项通过。覆盖重复事件去重、用量部分缺失、缓存 0/未知、失败调用覆盖、旧库升级、checkpoint 子 Run、派发失败、筛选分页、严格本地保护、删除级联和终态防回退。
- 合成模型通过真实 RunService → Host HTTP → Router reconciliation → 管理 API 链路，验证提问、实际模型、Runtime、回复和 Token。验证非管理员拒绝、Router 数据库重开、Host 离线读取。该项是集成验证，不是真实供应商业务验收。
- 扩大回归共 151 项：150 通过，1 项失败。失败为现有 `Router preserves Host round-limit failures for browser replay and recovery` 的中文提示断言：期望“本轮达到可用轮次上限，尚未形成最终结果。”，实际“本轮处理次数已达上限，任务尚未完成。”。通过只读 Node 加载钩子将本次涉及的已跟踪 TS 模块替换成 Git HEAD 内容后，同一测试仍以相同断言失败，确认是原有差异。
- 最后对 Host 增量汇总及迁移调整重跑新增跟踪、既有 Host HTTP、权限边界和运行设置测试：13/13 通过。
- Playwright 使用独立内存数据库与合成记录，验证真实 Web/Router 页面：列表、详情、首尾翻页按钮、状态/模型筛选、空结果、390px 视口、无浏览器脚本异常。已逐张查看截图；手机页面无整体横向溢出，宽表在卡片内滚动。

截图：

- [列表](verification/admin-run-tracking-20261206/runs-list.png)
- [详情](verification/admin-run-tracking-20261206/run-detail.png)
- [手机](verification/admin-run-tracking-20261206/runs-mobile.png)

## 验证与生效边界

本次只修改 multi-runtime 应用的 Host 投影、Router 持久化/管理 API 与 Web 管理端；未修改内核、模型请求、Prompt 布局、工具协议或现有用户 API 路由。Runtime、Router 与 Web 消费链路已按上述范围验证。Desktop、data-agent、report-agent、hr-agent 不消费这次新增管理端 API，未进行它们的业务验收。

未连接生产、未重启现有服务、未推送或部署。更新 Router 后会执行新增迁移；更新 Host 才会上报用量，Web 更新后出现入口。未在真实 PostgreSQL/TiDB、生产 Redis、真实供应商及历史归档清理后的 Host 上执行验收；已被 Host 清理且 Router 从未观测到的旧用量无法保证补齐。迁移和查询按现有三种 SQL 方言生成，需要部署环境验证。
