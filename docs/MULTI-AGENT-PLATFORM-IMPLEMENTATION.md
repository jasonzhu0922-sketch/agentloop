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

## P3/P4 外部业务包增量（2026-12-05）

- 私有源文件按明确目录/扩展名白名单物化在 `.private-agent-modules/`，该目录加入 Git ignore。没有修改 Report/HR 原项目。通用物化器拒绝实际 config/secrets、数据库、node_modules、历史和输出，只接受审查文件及独立生成配置；库存逐文件 SHA256 验证整个所列依赖树。
- 私有模块采用 `AgentModule.prepare`，保留原 Prompt、Skill、规划扩展、Python、正式输出合同。用户授权通过标准 module-access 读取，按 Skill 过滤，规划重新读取授权目录，执行时再鉴权。HR 可信身份按平台 tenant/user 解析配置键，不能从聊天代替；原来源校验策略保留。
- 私有适配器修复了 command delegate 第二次鉴权的动作身份解析：Kernel 同时评估 named action 和 underlying command；后者按精确 skill/package/executor/action 重新绑定，未放行任意命令。
- Report 实际 DOCX 场景经过公共工厂 → 真实 Kernel → 受权 Skill action → required OS sandbox → 确定性 Python → 注册/核验/终态提交。使用合成业务 fixture、测试模型与测试 Planner；Run completed，最终 DOCX 已 registered，无 tool.failed。曾遇 Python dylib 被沙箱拒绝，已在私有部署配置声明解释器标准库的只读树，未关闭沙箱。
- 统一 Router 本地验收进程中 Report 与 HR 并行运行，分别固定 `report-qa-host` / `hr-qa-host`；Report 正式 DOCX 注册，HR 本轮仅合成对话（不能称 HR 文件/HIL 迁移验收）。
- Report 私有包原确定性脚本测试 14/14 通过。HR 第一次打包缺少静态 PDF/DOC/XLSX 模板与合成 Connector 字段，补齐后 264 tests + 9 subtests 通过，5 个既有 Python 警告。测试包含薪资 revision、needs_confirmation、上传材料、退休材料集、来源和 mock/live 分离。
- 模块 Prompt wrapper 使用内核已有 `appendDynamicPromptSection` 同步 content/sections/hash；仅新增公共导出，不改 Kernel 语义。保留静态规则和动态追加的配对验证；prefix/history 及模块库存相关 37 项回归通过。
- 新增隔离 Host 产物归档：Router 从原绑定 Host 拉取 registered bytes，校验 version/bytes/hash，保存自有不可变对象。无需挂载各业务 workspace；Host 离线后可读已归档文件，不重跑旧代码。
- 三个独立进程模块通过同一 Router 和真实 Kernel 完成，SSE 终态重连返回原 Run snapshot，测试通过。不是独立容器内业务运行验收。
- 两个一次性 Docker 容器环境测试通过：各自独立只读合成挂载、无对方文件/凭据、非 root、根只读、network none、cap-drop ALL/no-new-privileges、128MiB/0.5 CPU/64 PIDs。该测试只验证容器约束，不等于业务 Runtime 容器验收。
- `npm run build` 全仓构建已通过。第二轮全 Multi Runtime：291 tests，258 pass / 33 fail；与 main 同名 32 failures，另 dev-control 清理 ENOTEMPTY 为波动，单独复测待记录；main 的 scrollbar 失败本轮消失。

## 最新阶段结果与验证边界（2026-12-05）

- Report 与 HR 的私有适配源码已分别物化（各 154 个审查源文件；不含实际业务 config/凭据/历史），最终库存摘要及可复查测试统计见 [验证索引](verification/multi-agent-platform-20261205/validation.json)。私有构建/验证脚本保存在 `.private-agent-modules/`，不提交公开仓库。
- Report DOCX 和 HR 薪资 DOCX 都通过真实 Kernel、原业务脚本、OS sandbox、产物注册与 completed 终态。HR 路径经历 needs_confirmation → Kernel HIL → 拒绝旧 revision → 正确回答 → 原 state/revision complete → 注册交付。
- Report 企业 HTML 脚本生成 11,882 bytes 自包含 HTML 和辅助 JSON，明确 dataMode=mock；该 HTML 尚未走完整 Kernel/工作台链路。用不存在的合成企业名尝试 detail 时，原脚本返回 failed（list/get 类型错误），未产生假报告；这是已发现但未修复的业务空结果边界，原项目未修改。
- 两业务模块通过同一 Router 并行执行已核对：Report 正式 DOCX + HR 合成对话，绑定不同独立 Host。HR 薪资完整文件/HIL 验证另在公共工厂上执行，不能合称为双业务文件端到端验收。
- 新平台同 Agent 新会话按容量分布；业务会话首个 Run 后固定同一实例，保留该实例本地 Kernel 历史。现阶段不支持跨实例的同会话新轮迁移，也不假设多个独立 SQLite 有共享历史；原 Run 控制严格依持久绑定。
- 管理 API/页面已提供 Agent/Release、授权、实例排空与审计；激活必须有已注册且心跳有效的 ready 实例，失败不切 active。页面尚未浏览器验收。
- 新 Host 固定模型语义指纹；重启和热加载时模型/endpoint/策略变化拒绝，apiKey 值轮换不影响指纹。完整 Python lock、镜像 digest 与 Kernel 内容校验仍须私有制品构建补齐，不能把字符串引用当作完整可复现证明。
- SIGTERM 排空保留 HTTP 控制服务，等待活跃 Run/HIL/恢复/未消费 Checkpoint 结清才关闭；未消费 Checkpoint 阻止退役的回归通过。部署编排器必须尊重保留条件，不能依靠超时强杀替代退役验收。
- 公共 Kernel 仅新增 `appendDynamicPromptSection` 导出，已有接口和实现不变；业务 wrapper 使用同一结构化追加维护 sections/hash。未调整默认布局；部署模板默认显式 legacy，非 legacy 需按供应商验证后选择。
- 全仓 `npm run build` 通过；Multi Runtime typecheck 通过；原 Report/HR typecheck 均通过（各自当前依赖，不代表原应用已切换新 Kernel）。
- Desktop 229/229；Local model-settings 17/17；Multi Runtime 指定契约 11+5+2 全通过。初次 sandbox EPERM 后在允许本地监听环境重跑，日志保留在验证目录。
- Kernel 全套当前 1110 tests：1073 pass / 35 fail；main 对照 1071 pass / 37 fail。当前独有失败名称为 0，两个 Redis 用例只在 main 对照失败。共享现有依赖树，这不是独立重装基线。整体 Kernel 套件仍未通过。
- Multi Runtime 全套当前 291 tests：258 pass / 33 fail；main 280 tests：247 pass / 33 fail。32 个共同失败，1 个当前独有 dev-control ENOTEMPTY 单测重跑 3/3 通过；main-only scrollbar 本轮通过。没有把既有失败消音或删除。
- Docker 环境隔离 smoke 通过，Compose 模板通过 `config --no-env-resolution --no-path-resolution` 静态解析；未构建/发布新镜像，未启动完整业务容器。
- 浏览器目前只打开本轮临时统一工作台登录页，尚未完成登录、Agent 切换、上传、HIL、产物或管理后台操作验收；无截图证据，不能据此称界面验收通过。

## 阶段结论

P0 完成；P1/P2 通用平台主要源码及合成协议链路已实现；P3 Report 私有适配和 DOCX Kernel 场景已验证，HTML 完整消费路径与空结果修复未完成；P4 HR 私有适配、全部 Skill Python 回归及薪资 Kernel HIL/DOCX 已验证，上传的完整平台消费路径未完成；P5 管理源码/后端回归已实现，页面和部署发布回退未验收；P6 部分故障/权限/重启/进程/兼容测试完成，仍有上述未验证项。整个平台尚未达到用户全部关键验收条件。

### 后续验证更新

- 最终平台/归档/独立进程/新旧 Prompt 代理集中回归 20/20 通过（新增模型语义固定、排空/未消费 Checkpoint、后台准入检查）。
- 既有 headless 工作台浏览器 smoke 已适配 Agent 列表与 task/v3，1/1 通过，覆盖上传、提交、终态渲染及移动溢出检查；这里的 Router 响应为合成 mock，不冒充实际业务运行。
- 真实本地 Router/Host 工作台的浏览器 E2E 正在核对，首轮定位器命中折叠过程中的文件名导致等待超时，尚不能称业务界面验收完成。
- 两个独立 Runtime 的完整容器业务网络/模型/Connector 流程、真实供应商与企业接口、生产发布均未执行。没有推送或合并 main。

## 用户端/管理端/内部接口职责整理（2026-12-05）

用户指出代码结构不清晰。本轮在同一 multi-runtime 应用中完成源码与接口职责分离：

- 前端改为 `web/user`、`web/admin`、`web/shared`；Node 运维代理与静态服务移至 `web/server/admin`、`web/server/shared`。用户专属状态、投影和样式归 user；登录、HTTP 客户端与品牌资源归 shared。
- Router HTTP 拆为 `api/user`、`api/admin`、`api/internal` 与 `api/shared`；入口只做登录、认证、受众分发和错误响应。已认证用户上下文与 Host 服务上下文有不同类型。管理员用例移出平台中立目录到 `router/admin/service`。
- `router/composition/runtime-services.ts` 统一服务身份与原 Assignment 绑定的 Host 客户端，消除运行控制/产物归档的重复装配。
- `router-api.ts` 保留原导出；旧页面/静态 URL 使用单一兼容映射。部署脚本的模型配置 helper 路径、Desktop 对照引用、应用测试同步更新。Node 服务源码不再经静态服务开放。
- 新增 `CODE-STRUCTURE.md` 说明归属与依赖规则；没有新建另一套账号/执行内核。源码分层完成不代表管理端已独立部署：当前仍共用 Web/Router，原 operator 和平台管理员权限尚未合并。

验证：根 `npm run build`、Multi Runtime typecheck 通过；平台/权限/HTTP/SSE/独立进程/代理 21/21，通过包库存与开发控制器单独复测 5/5，客户端投影 20/20、Desktop 229/229。新增 3 个结构回归覆盖跨受众凭据拒绝和管理越权无副作用、前端依赖方向、旧 URL 及服务文件不可访问。

完整应用回归最终 296 tests：263 pass、32 fail、1 skipped；相对重构前日志无新增失败名称。开发态 Skill 测试在全量中有 ENOTEMPTY 清理竞态，单独 3/3 通过；其余既有失败保留，不声称全量通过。首次重构后有一处仍断言旧资源 URL 的测试失败，已改为验证新源码入口和真实兼容映射，相关 3 项复测通过。

一次性 QA 服务以当前代码启动，三个独立 Host，真实 Chrome 登录、Report/HR Agent 会话切换、正式 DOCX 内容预览、管理页、390px 工作台无溢出均验证通过，pageErrors=[]。Report/HR 并行经过同一 Router，Report DOCX 下载 41966 bytes（ZIP 头验证）、预览 200；HR 本轮仅合成对话。所有模型/企业数据均为合成。首轮移动端定位器要求折叠侧栏中的 select 可见导致超时，按实际折叠行为改为 attached 并保留溢出断言，复测通过。

有界结果和截图见 `docs/verification/multi-agent-platform-20261205/structure-validation.json`、`workbench-report.png`、`report-preview.png`、`platform-admin.png`、`workbench-mobile.png`。本轮没有改 Kernel 实现、任务协议、数据表或生产服务；原 P3/P4/P6 未验证项继续保留。

## 管理端用户管理（2026-12-05）

用户明确要求管理端具备用户管理。本轮完成 `/admin/users` 及平台管理页入口，支持邮箱/姓名分页查询、创建账号、姓名编辑、停用/恢复、退出全部会话、选择用户配置 Agent/Skill/存储域授权，以及账号操作审计。没有增加账号删除、邮箱修改、密码重置或页面授予平台管理员角色。

账号服务是资料、状态和会话的唯一权威，Router 不复制账号表。`router/admin/ports/user-directory.ts` 定义管理端口，infrastructure 使用 AccountUserClient；管理服务经端口转发，浏览器只有普通管理员会话。账号 API 同时校验独立服务凭据和当前受信任管理员；普通用户与 Host 凭据均不能代用。管理员创建账号复用统一 scrypt/邮箱/姓名校验，不签发用户会话；列表不返回密码、哈希或 Token。

共享 identity API 采用新增可选 accessPolicy 和 createAccount 方法保持旧消费方兼容；不修改已有身份表定义或历史迁移摘要。账号服务启动幂等增加 `ac_user_states`/`ac_user_audit`；没有状态行的旧账号保持启用。停用、全会话撤销和审计在事务中提交，登录签发与状态更新在 PostgreSQL 通过账号行锁序列化。登录、认证、Host module-access 与原 dispatch 授权重新核对当前账号；已发出的外部调用不做追溯撤销。配置中的平台管理员不可停用。

部署需 Router 和 Account Service 配置相同 `ACCOUNT_ADMIN_SERVICE_TOKEN`（至少 32 字符）及 `PLATFORM_ADMIN_SUBJECTS`，不注入 Web 或业务 Host。显式平台配置缺少服务凭据时 Router 拒绝启动，旧 general 配置入口保留兼容。SQLite→PG 迁移工具已增加状态/审计保留，兼容旧四/五表快照。新增表只在受信任账号服务初始化，不在 Router 初始化。备份需包含新增表；已有停用状态时不能回退到不理解状态的旧账号服务，须保留状态校验版本而回退 Router/Web 或 Agent Release。未对真实数据执行迁移。

验证：身份库 7/7；账号服务 2 pass、2 PostgreSQL tests skipped；真实 Account Service + Router API/浏览器 2/2，覆盖多 Token 撤销、重新打开数据库/新身份服务后禁用仍生效、Host 后续 Skill 拒绝、保护管理员、分页限制及真实浏览器创建/搜索/编辑/授权/停用/恢复；pageerror=[]，390px 无全页溢出。浏览器无 mock API，全部为隔离临时库与合成账号。初次服务校验误发送 Principal 的额外 email 字段被严格协议拒绝，已改为只发送 tenantId/userId；新增内部执行撤权用例首次缺少合成 Agent 激活，补齐 fixture 后通过。

相关平台/独立 Host/SSE/旧账号消费/Prompt 代理/工作台回归 21/21，Desktop 229/229；根 build 和 identity/account-service/multi-runtime 类型检查通过。完整 Multi Runtime 最终 298 tests：266 pass、31 fail、1 skipped，相对上一结构整理结果无新增失败名称，不宣称全量通过。真实 PG 状态/审计与切换后的禁用语义未执行验证。

结果见 `docs/verification/multi-agent-platform-20261205/user-management-validation.json`、`user-management.png` 及同目录有界测试日志。阶段提交继续保留在功能分支，无推送、上线或生产重启；一次性 QA 服务已停止。原 Report HTML、HR 上传和完整业务容器等未验收事项仍然有效。

## 初始管理员、密码重置与本机 PostgreSQL（2026-12-05）

用户要求初始后台 admin，并说明已有前端账号忘记密码，希望管理库位于本机 PG。已核实本机服务归属与监听，仅操作当前仓库管理器拥有的本地账号服务；创建初始管理员，将可信 tenant/user 加入 Account Service 和 Router 私有配置。随机初始密码/重置密码仅保存 Git ignore 的 0600 文件，不写日志或实施记录；没有覆盖既有账号密码以创建 admin。

补充管理员 `reset-password` 用例、UI 和共享 identity.resetPassword：新密码沿既有校验/scrypt，在事务内保存哈希、撤销旧会话和记录无密码审计。请求必须同时通过 Router 与账号服务管理员校验。用户指定的既有账号经精确邮箱匹配后重置，新密码登录通过，旧会话撤销；保留原 user/tenant 和业务归属，不重新注册。管理员登录及普通用户不能进入管理 API 已验证。

本机 PostgreSQL 16（127.0.0.1:5432）建立独立 `agentloop_accounts` 和 `agentloop_platform` 库，使用非超级用户独立角色，撤销 PUBLIC 连接权限，相互连接实际返回权限拒绝。账号一致快照迁移到 PG，逐字段指纹验证两次，源 SQLite/配置备份保留在账号服务的私有 data/migration-backups。只初始化平台 Router schema；没有扫描或迁移旧 Router 的业务历史、Runtime 库和产物。PG 开始写入后不可直接回退旧 SQLite 快照。

配置只修改各角色私有 .env。Role-specific Router PG 配置不会替换 Runtime 存储。发现本机启动器会把同一 .env 提供给 Host，已抽出 `local-service-environment.mjs`：保留 Node env 文件先后及显式环境优先级，在启动 Web/Host 前剥离 ACCOUNT_ADMIN_SERVICE_TOKEN、PLATFORM_ADMIN_SUBJECTS、账号数据库及 Router 专属 SQL 配置；Router 保留所需值。没有将管理凭据交给业务 Host。

真实 PG 回归 4/4：旧 v1/v2 身份库、带禁用状态/审计 v3 均迁移/回滚/重启验证通过。密码重置 API 和真实浏览器 2/2，identity 7/7、Desktop 229/229，相关账号/工作台/受众/环境兼容 8/8，环境/路径 3/3、启动器源码契约 2/2，根 build、账号与 multi-runtime typecheck 通过。全量 Multi Runtime 未因本轮重置再次运行，前文既有失败不视为已解决。

本机账号服务、Router、Web 已启动，真实 Chrome 验证管理用户页、平台注册页、前端账号登录与普通用户管理越权拒绝，pageErrors=[]。没有保存包含真实用户列表的公开截图，没有启动 Report/HR 或 general Runtime，不声称业务验收或生产部署。结果见 `local-pg-validation.json`、`local-real-pg.log`、`password-reset.log`、`local-pg-compat.log`。

## 用户手工验证环境启动（2026-12-05）

按用户“运行起来验证”的要求，复用本机 PG 账号服务，将先前本聊天启动的 Router/Web 停止后交由 `AGENTLOOP_RUNTIME_STATE_BACKEND=sqlite RUNTIME_DATA_ROOT=./data/platform-local-verification npm run start:local -- --runtimes 2` 统一启动。Router 仍使用 .env 中 role-specific `agentloop_platform` PG 配置；通用 Host 在新验证目录使用各自 SQLite/catalogue/Skill store，不读取或迁移旧 Run。账号服务保持 `agentloop_accounts`。

实际 Web 5174、Router 8788、账号 8795、general-01 8791、general-02 8792 已监听；15 个 Skill/Host、MCP 启动 1 成功/0 失败。已认证前端目录返回 general-agent、2 个模型和 2 个 Runtime。真实浏览器分别验证管理员用户页、前端 Agent/模型目录，无 pageerror。没有代用户提交真实模型任务；Report/HR 不在本次运行栈，不宣称业务迁移验收。控制台启动摘要的 shared-state 路径是 legacy fallback 值，实际 Router role-specific PG 优先；不要据此把 Router 误认成 SQLite。

服务留在运行状态供用户手工验证；有界启动日志为私有 `apps/agentloop-multi-runtime/data/local-platform-stack.log`，未推送或操作生产服务。

## 管理控制台重做与用户端 Agent 体验（2026-12-05）

用户明确要求正式管理后台，并移除用户端平台管理链接；随后要求按单默认助手及 HR/Report 授权后的不同场景设计 Agent 切换。本轮完成实际界面和真实接口接入。

后台：统一固定侧栏/顶栏、当前管理员和退出、面包屑、页面标题与刷新、统计卡、表格/状态标签/筛选、空态/加载/403/请求失败反馈、Toast、模态确认、用户侧滑详情。拆分概览、用户、Agent、Release、Runtime、访问授权和审计七个页面，全部由现有权限入口调用实际数据。危险操作确认中说明影响，提交禁用避免重复；用户详情分基本资料/Agent 授权/登录安全，保留账号创建、资料编辑、Skill/存储域授权、停用/恢复、会话撤销与密码重置。原页面和资源 URL 保留兼容入口。没有提供不生效的业务/图表演示数据。

增加账号服务 summary、服务端状态筛选和可信管理员标识；平台 admin snapshot 追加 currentUser、实际 Runtime 投影和当前采样时间。运行容量读取 ControlPlaneStore 与调度共同使用的进程心跳，过期即离线/容量未知，不能把 SQL 旧 ready 或注册部署当作在线。兼容 general 实例可观察，未注册业务 Agent 的本地环境如实显示空目录；Release 与业务实例仍走受信任部署注册，不允许浏览器提供代码/凭据。审计按时间倒序有界显示并合并账号审计，细节弹窗转义输出。

用户端：移除平台管理入口；只有一个 Agent 时显示安静的工作区标识，无切换箭头/菜单；多个授权 Agent 时点击展开搜索卡片面板，显示名称、描述、稳定图标/颜色和当前项；手机通过顶栏紧凑入口选择。组件只使用后端授权目录，不认识 Report/HR 工具，也不替用户选 Runtime/Release。不同助手切换欢迎语/会话列表，未发送草稿保留在原会话，产物预览先收起，已有运行控制继续使用原 Assignment。无授权显示真实空态并禁用提交。无智能路由、Supervisor 或自动共享会话。

最终集中回归 26/26，助手浏览器 3/3（无/单/三 Agent、过滤、历史/草稿隔离、明确 agentId 提交、移动端）；用户管理 API/真实账号服务与 Router 浏览器 2/2（含全后台导航、详情、实例排空与普通用户 403）；附加边界/模型目录 16/16。根 build、两个应用 typecheck 通过。Desktop 首轮与根 build 同时执行时出现 dist 重建读不到模块及单实例竞态，构建结束串行复测 229/229。

全量 Multi Runtime 303 tests：269 pass、33 fail、1 skipped。相较上一轮 31 fail，多出滚动条超时断言与开发 Skill 的固定等待竞态，两者在更早基线也出现；滚动条单独仍失败，开发控制单独通过。不声称全量通过。曾尝试给滚动测试增加 scrollend 等待，结果无改善，已撤回该测试改动，不以放宽断言掩盖失败。初次后台浏览器因新增确认按钮使旧 selector 不再唯一、审计展示改用中文而旧测试仍匹配原代码导致失败，已同步测试真实操作流程并复测。

本机原验证栈无活跃/未知任务后重载 Account Service、Router/Web 和两个通用 Host；真实 PG 后台概览、两实例就绪心跳、账号统计、用户列表和业务目录真实空态由 Chrome 检查，pageErrors=[]，不保存真实用户截图。当前账号只有通用助手，多 HR/Report 界面证据来自合成授权目录，不冒充业务模块实际部署。未执行真实模型/企业任务，原业务迁移剩余验收继续保留。

源码职责见 `apps/agentloop-multi-runtime/CODE-STRUCTURE.md`。合成界面截图与有界结果位于 `docs/verification/multi-agent-platform-20261205/console-redesign/`。审计目前为每来源最近 100 条，未实现无限历史导出；原云端模型/Skill/MCP 运维页保留原 operator 凭据边界。本轮完成源码和本机验证，不能称生产部署或整个平台业务验收完成。

## 平台模型管理与账号受众划分（2026-12-05）

按用户要求参考 Data Agent 当前 `web/settings.js`、`src/model-settings.ts` 和模型管理测试的交互流程，重建通用平台模型页；未修改 Data Agent，未复制其业务实现、真实配置或密钥。新入口 `/admin/models`：默认卡片、可搜索模型列表、新建/编辑弹窗、接入服务/协议/Base URL/API Key、温度/思考强度、上下文/输出预算、SDK 扩展参数及思考展示、设为默认、删除、密钥轮换。字段复用 Kernel `MODEL_CONFIGURATION_EDITOR_SCHEMA`；`promptLayout` 仍由 Runtime 配置，不能在模型页改动。旧模型 API/适配器和 Kernel 源码未改。

账号沿用统一 account-service，但 `/admin/users` 只展示平台业务用户，`/admin/administrators` 展示可信部署配置中的后台管理员。SQL 在分页/统计前按受信名单过滤，查询参数不能授予管理员权限；旧无 role 请求保留合并列表兼容。管理员页不提供 Agent 授权页签或创建/提权入口。独立管理员角色的增删仍通过受信部署配置完成，尚无细粒度管理 RBAC。

### 配置、凭据与消费路径

- `PLATFORM_MODEL_CATALOG_ENABLED=1` 是显式部署开关，Router/Host/Web 需一致。空目录首次从现有部署文件导入；后续 SQL 目录为权威，不从文件自动覆盖。已启用本机验证环境，导入既有 1 个供应商、2 个模型；没有更改上游模型参数或发起真实模型任务。
- 平台 SQL 复用 `mr_platform_records` 保存不可变 `agentloop.modelCatalog/v1`、当前头、密钥密文及无密钥审计。AES-256-GCM 密钥为独立 32 字节 0600 文件；不存 SQL、不交给 Host/Web。SQL 备份和密钥需分别保管且都可恢复；目录已存在时密钥丢失会拒绝启动，不生成新密钥伪装恢复成功。
- 管理保存使用 expectedRevision CAS；PG 事务锁防止多个 Router 并发覆写。修改连接/执行参数生成新的模型标识；展示名称/默认设置不修改执行身份，旧目录可读。删除只影响新目录，保留旧版本。新业务 Release 可选固定 `modelCatalogRevision`（启用中央目录的业务 Host 必须提供），并按部署 modelKeys 白名单下发。
- 新独立协议 `agentloop.hostModelConfiguration/v1` 经服务身份及部署绑定校验下发，仅包含注册实例需要的配置/凭据。既有 Host/任务 wire 未添加必填项；公开模型摘要新增可选 `isDefault`，无该字段仍走旧选择规则。初次选择尊重平台默认，历史/用户明确模型选择优先。
- Host 继续使用 Kernel 原生 `LlmProviderRegistry`，保留两协议、预算估算、请求诊断、streamComplete、时限与 reasoning continuation。每次模型调用重新解析当前密钥；同配置版本保留 Registry，不因轮换丢失 Responses 内存 continuation。业务 Release 固定配置版本；legacy general 按 Run 首次模型调用写入持久目录版本，重启加载原记录。
- 密钥轮换沿服务身份引用影响旧版本后续调用；连接/执行配置版本不可变。页面/公开目录不回传密钥。启动器开启中央目录时剥离 Host/Web 的部署模型密钥环境变量，保留 Connector 独立依赖；生产应由 Router 私有 secret mount 管理，内部链路需 TLS 或受信任私网。
- 统一开关启用后 `/cloud-models` 跳转新后台，旧文件模型写入接口返回 409，避免两个配置权威；关闭时原运维 operator 入口仍兼容。Skill/MCP 运维权限未改。

### 实际验证与证据

- 根 `npm run build` 完整通过；multi-runtime、account-service typecheck 通过。
- 模型分发/加密/CAS/重启与 Prompt 实际请求、Kernel 两种前缀、HTTP 代理和后台浏览器集中 51 项：50 pass、1 个专用 PG 测试在该命令跳过（下文补跑）。测试覆盖 Chat `messages/tools`、Responses `instructions/input` 高优先级尾部、stale sections 拒绝、旧 Run 保留版本、密钥轮换和 Host 代理流式消费（当前目录删除模型后旧 Run 仍使用原模型），使用真实本机 HTTP 的合成供应商，无真实供应商计费或企业连接。
- 平台/独立进程/受众/模型/后台浏览器聚焦 32 项：31 pass，1 个需 PG 环境的测试在该命令下跳过；专用 `_test` PG 库补跑模型并发 CAS、加密历史重开与账号 v1/v2/v3 迁移，8/8，通过后自建模型 schema 和账号测试表均清理。未读取业务数据。
- 应用既有契约 11+5+2 全通过；本机环境/默认模型补充回归 11/11；Desktop 构建完成后运行 229/229。最终浏览器 3/3，包含平台用户/管理员分页与全后台导航、模型表单完整增删改/默认/轮换、历史版本、390px 无溢出及 pageErrors=[]。
- 首次普通沙箱不能监听本机端口（EPERM），在许可环境重跑通过。初次增强前缀测试的 fixture 未声明固定 system sections，断言错误；补齐类型化 fixture 后两协议验证通过，没有修改 Kernel 或降低断言。
- 本机重载账号服务及双通用 Host 后，内部模型配置接口 200/v1/2 models/1 credential，普通用户登录和公开模型目录 200/2 models；真实工作台初始选择匹配平台默认，普通用户模型管理返回 403，pageErrors=[]，密钥文件为 0600。管理员私有凭据文件登录返回 401 invalid_credentials，因此未重置其当前密码，真实本机管理员页面登录未验收；完整管理交互证据来自隔离账号服务及合成管理员，不能混淆。
- 合成截图与日志：`docs/verification/multi-agent-platform-20261205/model-management/`。不保存真实账号列表、口令、token 或模型密钥。

### 发布、排空、回退与剩余边界

发布先备份 SQL 和独立密钥，准备绑定目录 revision/modelKeys 的新 Release，启动匹配 Host 并确认注册/心跳，再激活新 Release。旧实例排空后仍保留历史 Run/HIL/恢复与归档服务。回退激活原 Release/目录/兼容 Host，只改变新会话；密钥仍取当前值，权限仍实时校验。不要修改旧目录或静默迁移活跃 Run。若退出统一目录兼容模式，应先排空中央目录 Run并提供匹配的旧部署配置；不能只关开关宣称旧 Run 已迁移。

本轮不把整个多 Agent 平台标为完工：legacy general 的目录绑定时点是首次模型调用，尚未上移到 Router 接单/dispatch 原子窗口；尚无凭据单独撤销/供应商连通性检测或模型调用指标面板；历史配置与密钥引用当前保留不做 GC。真实企业 Report/HR 容器并行、旧版本完整依赖制品、业务资源隔离、真实模型及生产发布等前文未验收项继续保留。未再次执行全量 Multi Runtime，前文既有失败不视为已解决。本轮只完成源码、本机/合成消费路径验证和本地提交，不推送、不发布。

## 业务目录注册、玄武品牌与用户界面整理（2026-12-05）

用户要求先注册 HR Agent / Report Agent，并将用户端改为蓝白或清新绿、保留“玄武”中文名及绿色小乌龟形象，精修侧栏历史卡片；同时认为独立 Release 管理栏目不必要。本轮执行范围如下：

- 新增受信部署命令 `scripts/register-platform.ts` 和无私有源码的 `examples/business-agent-directory/platform.json`。实际在当前本机 Router PG 导入 HR Agent（`hr-agent`）和 Report Agent（`report-agent`），读回 2 条 Manifest，Release/部署/激活/授权均为 0。页面刷新即可看到，状态“未发布”、0 实例；没有把历史 QA 模块或假 Host 注册成可执行生产实例，没有授权员工身份或取数权限。原 general-agent 兼容目录继续存在。此步完成目录注册，不是 Report/HR 部署或真实业务验收。
- 命令复用现有平台注册协议/不可变 Manifest，目标库由 Router role-specific 环境解析，打印只含 Agent ID 和数量；重复注册不会产生重复目录。目录记录不需要 Router 重启；后续私有业务包、固定依赖/模型版本、独立 Host/容器和用户授权仍需逐项接入。
- 移除一级“Release 管理”和概览的独立发布链接。版本、依赖详情与切换操作收进 Agent → 详情 → 运行配置，旧 `/admin/releases?agent=...` 兼容跳转到 Agent 详情。界面使用“当前版本/运行配置”，内部 `AgentRelease`、持久会话与 Run 版本绑定、就绪实例准入、回退 API 保留。没有因简化管理界面删除旧任务、HIL、恢复的执行归属。真实账号/Router 浏览器回归验证 r1→r2→r1 的切换与回退。
- 用户端默认蓝白（白色内容区、浅蓝背景、蓝色主按钮），可切换清新绿/深色；旧 localStorage 的 purple 值迁到 light，避免刷新仍回紫色。登录/注册也改为蓝白，产品称“玄武 · AgentLoop”。保留现有绿色小乌龟图片，只调整背景/边框色；用户明确要求记住的品牌偏好另存个人记忆增量，不提交个人记忆到公共仓库。
- 历史卡片改为统一整行宽度、细选中线、轮廓对话图标、标题/时间/简短摘要分层。未加载历史只显示已知轮数，空白新会话显示“开始一个新话题”，不编造内容；摘要使用当前已加载用户消息并转义。删除按钮不占卡片横向布局，悬停/键盘聚焦可见，触屏保持可见。保留选取、历史加载、删除与按 Agent 隔离行为。

验证：集中 16/16（Agent 0/1/3 授权切换、平台版本固定/回退/撤权/超时原实例、目录 CLI 重复与无授权、注册目录真实浏览器、上传/提交、真实账号管理与模型页、主题迁移与持久化、历史卡片等宽/键盘聚焦、桌面/390px 无溢出）；附加受众/旧资源/环境/路径 7/7。所有截图使用合成身份/历史，`pageErrors=[]`。有一个早期主题测试仍引用不存在的关闭按钮 ID，修正为实际可访问按钮后复测通过；没有放宽产品断言。自动审批服务间歇 503 时命令未执行，恢复后通过原审批路径完成注册/读回及测试，没有绕过审批。

收尾共享工作区同时出现其他任务的账号密码变更、Steer 和 smoke 测试改动；本轮保留这些修改，不将其纳入提交。它们引入 IdentityService 的新类型后，消费方首次 typecheck 因已构建声明未同步失败；执行 `npm run build:identity` 后 multi-runtime typecheck 通过。没有修改这些公共身份源码以迁就本轮 UI。未运行根全量构建/全量 Multi Runtime 或真实供应商业务任务；先前全量失败及业务隔离验收待办仍保留。

证据：`verification/multi-agent-platform-20261205/business-directory/`（真实本机 PG 目录读回、合成管理页面）与 `user-blue-theme/`（登录/注册/蓝白/清新绿/Agent 面板/历史卡片/手机截图和回归日志）。注册命令及 UI 改动只在本地开发分支提交，无推送、main 合并或生产发布。


用户随后反馈历史卡片删除无效，又确认已可删除。本轮没有复现持续失效，也没有据截图推定后端缺陷。补充真实 Router SQL + 真实 Web/Chrome 的删除链路回归：已完成会话点击删除返回 204、任务树与列表移除；活跃会话依据当时是否已加载执行状态由前端拦截或后端 409 拒绝，数据均保持不变。成功和受阻/失败均增加可见 toast，不用强制删除绕过运行保护。删除实际用户历史未经执行，测试只用合成数据；回归见 `user-blue-theme/delete-regression.log`。
