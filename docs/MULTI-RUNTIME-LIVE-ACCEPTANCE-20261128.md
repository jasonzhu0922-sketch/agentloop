# Multi Runtime 真实运行验收（2026-11-28）

日期和时间均为 Asia/Shanghai。结论：**云端应用主链路可运行；CSV + HTML 混合文件正式交付未通过，不能宣称完整业务验收通过。**

## 环境和范围

使用当前工作区源码，重新构建 kernel、identity、artifact-preview、skills 和 plan-template。基线提交 `9327a5e`，含原有未提交工作及旧 Local Agent 退役修改，不等同于已发布发行版。

- 真实 Chrome Web → Router → 两台 Cloud Runtime Host，独立 Account Service。Web/Router/Hosts/Accounts 使用 19774/19888/19891、19892/19795 隔离端口。
- 实际模型配置键 `deepseek-v4-flash`，Provider 事件上游模型为 `deepseek-v4.1-flash`；使用既有 DashScope compatible endpoint。没有模拟模型、Router、Host 或事件。
- Router 控制面为独立 SQLite；执行状态为本机 Redis 独立 namespace；历史使用核实过的本机 Colima TiDB 容器内新建专用测试库。
- 只加载 9 个内置 Skill，显式空 MCP 配置；使用自造 CSV，不查询业务数据库、不调用业务 Connector、不发送外部消息。
- 现有 Desktop 和共享账号服务未重启。测试配置、凭据、事件、产物与截图位于 Git 忽略的 `.workspace/multi-runtime-live-20261128/`，其中 `private/` 不应提交或分发。

## 真实任务结果

| 场景 | Run | Host | 耗时 | 结论 |
| --- | --- | --- | ---: | --- |
| 上传 CSV，生成 summary.csv + report.html | `ee55e4bb-1c23-4e63-8590-0ed1194f092d` | general-01 | 141.641 秒 | failed / PLAN_NOT_ADMITTED；阶段产物，未正式提交 |
| 并发新会话：1–1000 平方和 | `dcf1ef90-9174-47f4-ad47-1dc3481d0505` | general-02 | 7.797 秒 | completed，333833500 正确 |
| 重启后同会话跨 Host 追问：除以 1000 | `1fef0849-3f01-40aa-af2f-da772cb99c82` | general-01 | 11.653 秒 | completed，333833.5 正确 |
| 单 HTML 正式交付对照 | `b9be0523-0302-41f6-a3ca-5d4c727aafb2` | general-02 | 21.982 秒 | completed，verify.html 为 final / committed |
| Web 停止已准入任务 | `549db46d-400c-4818-a9ad-0291edad0b2e` | general-01 | 约 52 毫秒 | cancelled，刷新后保持 |
| 修正测试脚本后重复停止验证 | `039fa483-ae2e-4aea-b80f-e1ccf604a989` | general-01 | 约 54 毫秒 | cancelled，刷新后保持 |

首轮两个任务于 07:27:57 开始；跨 Host 追问和单 HTML 对照于 07:39:53 开始。耗时来自持久 run.started 和终态事件。取消发生在任务准入后、模型任务深入执行前，不代表已验证任意外部工具执行中的取消和副作用恢复。

## 通过的应用检查

1. 实际注册、登录、云端模型加载、上传、提交、SSE、回复展示通过；没有旧 devices/local-agent/strict-local 请求。并发会话实际分配给两台 Host。
2. 运行中刷新恢复原 Assignment/SSE，未制造重复任务；重复 clientMessageId 复用原 Assignment 和 remoteRunId。
3. 停止并重启本轮 Web、Router 和两台 Host，独立账号服务继续运行。原 completed/failed 状态、输出和完整事件不变，产物 SHA-256 不变；新浏览器重新登录可恢复历史及产物。
4. 失败任务 826 条、计算任务 68 条事件有序且无重复，末条事件与权威终态一致。
5. 真实 Web 下载按钮取得 summary.csv、report.html 和正式 verify.html，字节数和 SHA-256 与回执一致；预览通过。匿名下载 401，另一真实测试账号下载 404。
6. 当前运行服务的旧设备 API 返回 404；local_device 任务返回 409，未派发。
7. 独立 TiDB 历史库包含上述六个 Run 的对应终态及 plans、results、artifacts、archives 等记录。

这些检查不是多机器部署、容量压测或活动 Run 崩溃接管的验收。

## 混合文件失败证据

CSV 依据附件六行数据独立复算通过：销售 300/200/100/33.33%，研发 300/190/110/36.67%，运营 200/130/70/35.00%，总计收入 800、成本 520、利润 280、利润率 35.00%。

外部真实 Chrome 可打开报告，标题、表格和三条结论可见，390px 视口没有页面横向溢出。第三条结论说“销售收入最高”却未说明与研发并列，因此不宣称所有文字都完善。外部打开文件不等于 Runtime 已完成浏览器验收。

直接失败链：

- CSV 被分为 `generic_file`，回执只有 path/non_empty/integrity/openable，没有 `format_matches_request`。
- admitted step 要求每个 artifact target 都有格式回执；HTML 满足，CSV 不满足。
- #411、#759 是 assessment.failed_boundary，明确缺少该 evidence kind；#778 再次拒绝完成候选。
- GoalGap 修复规划随后准入失败，#826 以 `PLAN_NOT_ADMITTED` / `A GoalGap revision must replace its failed Step and bind an admitted continuation` 结束。
- Web 正确显示“阶段产物 · 尚非成功交付”，两文件 `delivery=uncommitted`。本次未放松评估、补造回执或改写成功状态。

CSV 回执和 artifact-target 合同不匹配属于内核 acceptance/plan admission 边界；后续 GoalGap 修复失败也需单独处理并真实重跑，不能归因于 Router 下载或旧 Agent 退役。

独立宿主缺口：`src/runtime-host/main.ts` 没有为 RunService 注入浏览器验收 Provider。HTML 的 rendered_open 为 skipped_unavailable；单 HTML 对照虽然正式提交，仍明确保留静态验收限制。本次外部 Chrome 截图没有补写成内核验收，也未顺带修改内核或装配 Provider。

混合任务有 33 次成功模型响应、2 次工具参数拒绝、2 次评估失败，存在反复验收和修复开销。日志另有一次 `Runtime read snapshot changed`，最终读取与重启核对通过，未做故障注入归因。部分流式事件没有 usage，不能当零用量，也不能据不完整累计值推算账单。

## 本次修正和回归

- 原有忽略的 .env 缺少 Redis 必需历史 URL，两台 Host 初次启动均退出。用专用测试库补齐后启动通过。启动器新增创建状态和安装工具前的明确检查，不自动换后端；README/.env.example 同步说明，未把测试库写入用户现有配置。
- 原 RUNTIME_DATA_ROOT 没覆盖 Host catalogue、Skill 包、可选 SQLite 状态和归档。新增统一路径解析：显式 root 时完整隔离，未指定时保留原 `data/<runtimeId>/` 默认位置；创建父目录并尊重明确路径覆盖。
- 后端配置读取考虑 Provider env file，环境变量仍优先，避免启动检查与子进程后端选择不一致。
- 新增 local-deployment-paths.test.mjs，并加入默认合同测试链。合同 10/10、退役边界 5/5、启动配置和路径 2/2 通过。mock Web 冒烟另行通过，不替代上述真实任务。

## 证据位置

私有目录中的 evidence.json/browser.log 保存初轮 Web 请求与终态；assignment_*-events.json 保存完整事件；verification.json/numeric-check.json 保存下载、哈希、数值和取消核对；restart-check.json 保存重启一致性及对照任务；final-check.json 保存正式文件下载、账号隔离、重复消息幂等与历史核对；topology.log 保留初次失败、运行和重启。report-rendered.png、report-mobile.png、web-artifact-preview.png、committed-delivery.png 为实际浏览器截图。

实测后停止本轮隔离进程，保留测试数据和日志。不提交、不推送、不部署、不卸载现有客户端。
