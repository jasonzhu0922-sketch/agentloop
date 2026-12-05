# 多 Agent 平台实施记录

## 范围与状态（2026-12-04）

目标是在既有 `apps/agentloop-multi-runtime` 上完成显式选择 Agent、统一注册/授权/调度、独立 Host 执行。Assignment 只作分发与投影，Kernel Run 仍是执行权威。本文持续记录实际结果；源码、合成验证、真实业务验收和生产部署分别记录。

## P0：实际基线

- 已先阅读根 AGENTS.md 和 root-cause-engineering 技能。
- `git fetch origin` 后 local main / origin/main 均为 `cb42306604573c1ac695bcc101d024e3340ba15e`。从该 main 创建 `codex/multi-agent-platform`。不修改远端旧 feature 分支。
- AgentLoop 无已跟踪修改；原有未跟踪文件全部保留，不读取其内容、不提交。
- Report 实际 HEAD：`b43d05fcadd6b276bef34a6da2685ee41d96e0f6`；有大量未提交源码和未跟踪文件，HEAD 不能代表迁移输入的完整版本。
- Report 当前 package 指向 `zhujun-agentloop-0.1.0-context-budget-61db397cf895.tgz`；HR 指向 `zhujun-agentloop-0.1.0-local-3e5fbac6f225.tgz`。HR 目录无 Git 元数据。两者均 private、Node >=26。两个源目录只读，不访问配置密钥、数据库、员工数据、历史输出。
- Report 五个 Skill；HR 八个 Skill。保留每用户可见性、规划重新解析授权目录、工具执行前鉴权、HR 可信身份/来源完整性与薪资 revision/HIL。
- Apache-2.0 公共仓库只提交通用平台与合成 fixture。企业模块走本地私有/外部包；用户确认最终形态为标准协议模块或外部包，共用前端与内核。

## P0：验证

- Node `v26.0.0`。
- `npm run typecheck --workspace agentloop-multi-runtime`：通过。
- `npm run typecheck --prefix ../report-agent`、`../hr-agent`：通过，使用各自现有依赖（不代表新内核兼容）。
- 初次完整测试受 sandbox 本地 listen EPERM 影响；随后在允许本地监听的环境重跑，仍有既有失败，结果见后续补充。没有运行生产服务。

## 已确认的首批契约缺口

1. HTTP 恢复/HIL/产物/事件等先调用 Host 再校验归属，必须在持久归属查询后才访问远端。
2. Router 任务幂等只按键取原任务，未比较附件、模型、选项；reservation 过期可重派，存在未知接单重复窗口。
3. Host dispatch ledger 只存 user 和 Run，未绑定 tenant/Agent/Release/存储域或请求摘要。
4. Assignment endpoint 来自可变 runtime node join；需为新协议持久快照，控制调用不得取最新部署猜测。
5. Host composition root 已有 RunService/SkillService/Archive/History/维护，需要公共装配而非第二套内核；Kernel 已提供 action policy、command sandbox、ownerScopedWorkspace，可复用。

## 实施决策

- 新协议显式版本化；旧任务入口只映射 general-agent。
- 首版每个 Host 只装配一个模块/Release；业务模块不启动登录、UI 或业务 server。
- Release 固定内容引用；实时授权和凭据轮换独立于 Release。旧 Run 不迁移，不自动迁移/删除旧业务数据。
- 独立进程的测试只能证明进程边界；生产文件/网络/凭据/资源隔离必须另有容器部署约束和验证。

## 后续阶段

P1 模块/公共装配/注册；P2 持久调度/授权/协议/UI；P3 Report 私有适配；P4 HR 私有适配；P5 管理/审计/排空；P6 跨边界验收。未完成前不标记通过。

## 用户暂停（2026-12-04）

用户要求暂停并切回 main 修内核。当前增量作为 WIP 保存到功能分支，不代表 P1/P2 完成：已起草模块中立契约、SQL 注册/会话/分发绑定、v3 任务入口与 Assignment 前置鉴权。修改后的 Multi Runtime 类型检查通过；新增行为尚无回归验收，Host 新协议/公共工厂/UI/业务迁移均未完成。恢复时必须先审查 WIP 并补齐真实消费路径，不得据此部署。无推送、合并或生产重启。

## 恢复与 main 合并（2026-12-05）

- 用户要求恢复；工作区仍只有原有未跟踪文件。切回 `codex/multi-agent-platform`，将本地 main `950a1fe81449d5f068b4144431a910d661ab4ea5` 合并为 `529f61e`，无冲突、无推送。
- 继续遵守最新 Prompt/Prefix Cache 契约。公共工厂保留 Runtime `promptLayout`，代理能力协商没有改成模型编辑项；新旧代理回归实际经过 HTTP/SSE。
- WIP 含 Node strip-only 不支持的参数属性，已改为显式字段；新增嵌套 JSON 持久化验证。先前进度中将 JSON 序列化称为缺陷不准确：运行检查确认 JSON 本身有效，实际阻断启动的是参数属性语法。

## P1/P2 已实现增量（尚非整体验收）

- `src/platform/agent-module.ts` 定义 Manifest/Module/Contribution SPI；`runtime-factory.ts` 统一 SkillService、RunService、Archive、History、维护、Host Port、启动要求检查、排空与关闭。原 Host main 改为调用该工厂。
- 一个 Host 装配一个受信任模块/Release。部署路径来自 Host 本地配置，客户端无法选择模块、Release、主体、凭据或资源路径。模块入口完整性检查已接入；整个依赖树/镜像完整性仍须部署制品引用，不能仅凭入口哈希声称可复现。
- 注册/Release/grant/会话/Assignment 存 SQL；`task/v3`、`runtimeDispatch/v2` 显式升级。旧入口明确 general 适配。Release 不可变，已有会话保留版本，原绑定 endpoint 快照不会被 runtime node 修改覆盖。
- 新调度匹配 Agent/Release/授权存储域/模型/能力/健康/容量，容量取注册与 Host 声明的较小值；管理排空可以覆盖 ready 心跳。
- 新 dispatch 记录完整 envelope 的摘要及绑定。请求正文、附件、模型和选项冲突拒绝；不因租约超时将活跃/未知任务重派。Host 原子接单回执参与 Kernel 创建事务；starting 不因过期夺取，保留不确定状态等待对账。此处不提供业务写操作 exactly-once。
- Host API 验证服务凭据和原接单绑定；租户/Agent/存储域组成 Runtime 内部 actor，业务模块按每次调用解析可信 subject，避免用户凭据缓存到实例。
- HTTP 全 Assignment 路径持久归属预检；SSE 轮询再次验证登录与授权。Host 每次控制调用和模块工具执行前重新授权，撤权失败关闭；Checkpoint 继承原控制绑定。
- UI 已新增 Agent 选择、v3 提交、Agent 会话过滤和模型目录过滤；尚待浏览器验收。授权管理新增后台 API，受配置的 tenant/user 管理员名单控制，包含激活/回退、禁用、授权和实例排空及审计。
- 命令采用模块动作授权和 required OS sandbox。浏览器的 dangerous-tools 字段不产生授权。外部模块仍须提供领域动作策略；禁止以此声称已迁移 Report/HR。

## 已运行验证（2026-12-05）

- `npm run typecheck --workspace agentloop-multi-runtime`：通过。
- `node --test .../agent-platform.test.ts .../agent-platform-http.test.ts .../agent-runtime-factory.test.ts .../prompt-prefix-proxy.test.ts`：15/15 通过。
- 持久化覆盖：多实例容量、跨 Agent/Release 拒绝、请求冲突、会话版本、撤权和丢确认重试沿原实例。
- HTTP 覆盖：18 条 Assignment 路径跨用户无远端调用；Host 重启后仍校验绑定、拒绝错误服务绑定和已撤销权限。
- 工厂测试使用真实 Kernel + 合成模型完成两租户不同 actor 的两个 Run，验证第三模块贡献和排空。不是实际供应商/真实业务验收。
- 完整 Multi Runtime 对照在 `/tmp/agentloop-platform-main-baseline-20261205`（main detached checkout）与当前分支分别执行。首轮 main 33 项失败，当前 36 项失败；3 项新增为旧测试适配/云边界校验顺序，已修正并复测。精确最终统计后续补充。main 的既有失败不作为本任务通过证据。

## 当前未完成/未验证

Report/HR 外部业务包装配与正式文件/HIL、浏览器选择及产物流程、跨进程并行与故障测试、生产容器权限/网络/资源隔离、完整发布/回退操作说明、真实供应商与企业接口验收仍未完成。没有发布制品、修改原业务项目、读取生产配置、推送或重启生产。
