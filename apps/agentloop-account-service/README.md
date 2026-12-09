# AgentLoop Account Service

Desktop 产品的独立云端账号服务，复用原 Multi Runtime 账号实现，**不需要启动 Router 或 Runtime Host**。源码位于本仓库，部署位置应为我们运营的云端服务；本机运行仅用于开发联调，不意味着正式服务已上线。

`@zhujun/agentloop-identity` 提供账号权威、HTTP 客户端和 Router 适配器。此服务只保存账号、个人 tenant、membership、会话凭据摘要、账号状态及操作审计，不接受对话、Plan、Run、Evidence、文件、Connector 凭据或本机路径。

## 本机启动

需要 Node.js 26+ 和仓库依赖。首次检出先运行根目录 `npm install`、`npm run build:kernel`、`npm run build:identity`。

```sh
cd /Users/zhujun/coding/agentloop
npm run start:accounts
```

默认只监听 `127.0.0.1:8795`，数据库默认在此 workspace 的 `data/accounts.db`。根目录 `npm run start:accounts` 由本机管理器以前台方式启动；`npm run start:desktop` 会先安全重启该管理器登记的实例、等待 `/healthz` 就绪，再启动 Desktop。后台重启日志写入 `apps/agentloop-account-service/data/local-account-service.log`。启动不会载入 Multi Runtime 业务数据库或初始化 Kernel 业务表。可在此目录使用被 git 忽略的 `.env`（参考 `.env.example`），或注入环境变量：

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `ACCOUNT_SERVICE_HOST` | `127.0.0.1` | 监听地址；默认只允许同机代理访问 |
| `ACCOUNT_SERVICE_PORT` | `8795` | 端口 |
| `ACCOUNT_SERVICE_DATABASE_DRIVER` | `sqlite` | 开发可用 SQLite；生产部署固定为 `postgres`，连接失败不回退 |
| `ACCOUNT_SERVICE_DATABASE_PATH` | `data/accounts.db` | 仅 SQLite 开发模式使用的本地文件路径 |
| `ACCOUNT_SERVICE_DATABASE_URL` | 无 | PostgreSQL 连接串；使用独立账号数据库和专用角色 |
| `ACCOUNT_SERVICE_DATABASE_POOL_SIZE` | `5` | 每个账号服务进程的 PG 连接池上限，1 至 50 |
| `ACCOUNT_ADMIN_SERVICE_TOKEN` | 无 | 用户管理及服务端主体状态校验；与 Router 相同的独立凭据，至少 32 字符 |
| `PLATFORM_ADMIN_SUBJECTS` | `[]` | 受信任的 `{tenantId,userId}` 数组；与 Router 一致，不能由浏览器授予 |

另一个终端启动 Desktop（根目录脚本已固定指向 `127.0.0.1:8795`）：

```sh
npm run start:desktop
```

## API 与凭据

| 方法与路径 | 能力 |
| --- | --- |
| `POST /v1/auth/register` | `{email,password}` 注册并签发会话，201 |
| `POST /v1/auth/login` | `{email,password}` 登录，200 |
| `GET /v1/auth/me` | Bearer 身份查询，200 |
| `POST /v1/auth/logout` | 撤销当前 Bearer 会话，204 |
| `POST /v1/auth/presence` | Bearer 会话上报 `{clientId,clientType:"web"\|"desktop",online:boolean}`，204 |
| `GET /healthz` | 进程健康，非数据库/业务端到端验收 |

注册/登录返回 `{token,expiresAt,user:{id,email},tenant:{id}}`，邮箱规范化，密码 12 至 256 位，scrypt 哈希；服务仅保存 Token 的 SHA-256 哈希，会话默认 7 天。没有用户自助资料编辑、邮箱验证、找回密码、OAuth/PKCE 或刷新 Token 接口；管理员姓名编辑见下文。

不开放 CORS，不发浏览器 cookie，不记录请求正文或凭据。Desktop 通过本机宿主转发认证，云端 Token 仅保留在宿主内存。不要把 Token/密码放在 URL、日志或仓库中。已有的会话撤销不撤销同账号其他独立会话。

## Multi Runtime 共用一个权威

客户端在线状态也以 Account Service 为唯一权威。服务将每个页面的心跳租约保存在账号数据库 `ac_client_presence`，通过有效登录会话汇总 Web、Desktop 状态；Router 不复制在线状态。Web（含管理页面）通过 Router 转发心跳，Desktop 通过本机宿主持有的云端会话直接上报；Desktop 聊天和记忆页面均覆盖。两端可以同时在线，多标签页独立计时。在线表示客户端最近可达，不表示用户正在操作或某个 Run 正在执行。

客户端每 25 秒续约，超过 90 秒未收到心跳视为离线，管理端每 15 秒刷新列表。关闭页面、断网或系统休眠依靠超时收敛；退出、停用、重置密码或撤销会话立即使相应租约失效。服务重启和多副本读取同一账号数据库；SQLite 到 PostgreSQL 迁移包含该可选表，旧库无需预先补表。启动自动创建新增表和索引，既有账号及会话保持不变。

管理端用户列表与用户详情分别展示 Web 和 Desktop 的在线状态，保留原有效登录会话数。旧服务响应缺少 `presence` 时显示“未知”；旧客户端不发送心跳，更新后打开已登录页面才会显示在线。部署须同步更新 Account Service、Router/Web 和 Desktop（以及所用的 identity 构建包）。回归入口：`node --test apps/agentloop-multi-runtime/tests/client-presence.test.ts`，覆盖真实 Web/Router/Account Service/Desktop 链路和浏览器展示；PostgreSQL 迁移验收需设置专用测试库 `ACCOUNT_SERVICE_TEST_DATABASE_URL`。

Router 可设置 `IDENTITY_SERVICE_URL=https://accounts.your-domain.example`，然后重启 Router；Desktop 设置同一个基址。Router 的注册、登录、身份查询、退出将转发到独立服务，业务授权继续使用服务返回的 tenantId/userId，不接受用户伪造的身份。

Multi Runtime Router 现在必须配置此服务，不再回退到本地身份库。旧 Router 数据库中的身份行须在切换前停止 Router，并使用仓库提供的迁移命令复制到本服务；迁移保持用户 ID、密码哈希、租户、关系和会话不变，源库不删除，目标库冲突会失败。不要将 Router 业务库直接当成账号服务的数据文件，也不要重新注册同邮箱后声称旧会话与资源已迁移。

迁移 SQLite Router 身份库（先停止 Router 和 Account Service，并保留命令输出的备份路径）：

```sh
npm run migrate:router-identity --workspace agentloop-account-service -- \
  --source /absolute/path/to/apps/agentloop-multi-runtime/data/local/agentloop.db \
  --target /absolute/path/to/apps/agentloop-account-service/data/accounts.db
```

迁移完成后启动 Account Service，再启动 Router。迁移支持重复执行：目标库已有相同 ID 的账号/租户会复用，同邮箱账号会映射到目标账号；不兼容的 ID/会话冲突仍会 fail-closed。Router 会在启动迁移阶段确认本地 `mr_identity_*` 表已为空并移除它们；如果仍有本地账号，会 fail-closed，避免账号分叉。

## 云端部署边界

生产使用 PostgreSQL：在现有生产 PG 实例中创建独立的 `agentloop_accounts` 数据库和专用角色，不复用 Router/Runtime 的业务库。生产 Compose 要求显式提供连接串，账号容器不挂载 SQLite 数据目录；开发仍可显式选择 SQLite。公开接口通过 HTTPS ingress；数据库连接串和密码只保存在服务器权限受限的配置中。

SQLite 到 PG 的切换必须先停止账号服务写入并制作一致快照，再在空目标库执行下列命令。迁移支持四表的原账号 schema 和增加 profiles 的五表 schema，逐值保留身份、密码哈希、租户、成员关系和会话；拒绝合并账号或重映射 ID。目标非空、约束失败或指纹不一致均失败并回滚；源库只读。切换完成后仅 PG 接受新写入，SQLite 快照只作归档。

```sh
ACCOUNT_SERVICE_DATABASE_DRIVER=postgres npm run migrate:postgres --workspace agentloop-account-service -- --source /absolute/path/to/frozen-accounts.db
# 在服务开始接收新写入前，可重复执行严格验证
ACCOUNT_SERVICE_DATABASE_DRIVER=postgres npm run migrate:postgres --workspace agentloop-account-service -- --source /absolute/path/to/frozen-accounts.db --verify-only
```

连接串通过服务器私有 env 提供，不写入命令行。迁移验收包括逐表数量和全部字段指纹、切换前 token 在切换后仍可验证、密码登录、重复注册、退出和重启后会话连续性。PG 开始接受新写入后，不得回退到旧 SQLite 快照，否则会丢失切换后的账号和会话。

服务有请求体、超时、连接数、并发及进程级认证总量限制；这不是按账号/IP 的完整防滥用体系。正式开放注册前必须在 ingress 配置共享限流、请求体/连接超时、TLS 与滥用防护；当前不宣称多副本/HA、密码找回、邮箱验证或生产安全验收已完成。不要为联调把明文账号接口暴露到公网。

## 平台用户管理

Multi Runtime 管理端 `/admin/users` 经 Router 调用本服务。`GET/POST /v1/admin/users` 提供分页查询和创建账号，`POST /v1/admin/users/:userId` 编辑姓名/启停，`POST /v1/admin/users/:userId/revoke-sessions` 撤销该账号全部会话，`POST /v1/admin/users/:userId/reset-password` 管理员设置新密码并撤销旧会话，`GET /v1/admin/users/audit` 返回有界操作审计。

这些接口同时要求服务凭据（`x-agentloop-account-service-token`）和当前管理员 Bearer，会在账号服务重新认证和授权。管理员创建账号不签发新用户 Token；列表不包含密码、哈希或 Token。配置中的平台管理员不可停用。账号的 Agent/Skill/存储域授权由 Router 平台管理，账号服务不复制业务授权。

`ac_user_states` 和 `ac_user_audit` 为账号服务独占的新增表，旧用户没有状态记录时保持启用；不改共享历史身份表定义，不迁移或删除旧数据。停用事务会保存状态、撤销全部会话和审计；登录和每次身份验证检查当前状态。Router 还通过服务端 `/v1/internal/subjects/authorize` 在 Host 模块/执行授权时重新核对账号，账号服务不可用时拒绝继续授权。已经发出的外部调用不会被追溯撤销。

新版本启动会幂等创建新增空表；未设置服务凭据时管理接口不可用，但账号状态检查仍生效。数据库备份必须包含两个新表。SQLite→PG 工具同时保留状态和审计，旧四/五表快照仍兼容。**存在停用用户后不能直接回退到不支持状态检查的旧账号服务版本**；否则旧版本会绕过禁用状态。应保留支持状态检查的账号服务，仅回退 Router/Web 或 Agent Release。没有提供账号删除、用户自助找回密码或邮箱变更接口。管理员重置沿用统一密码校验/scrypt；哈希更新、旧会话撤销和审计在同一事务提交。

## 本机独立 PostgreSQL 库

当前开发配置将统一账号切换到 `127.0.0.1:5432/agentloop_accounts`，平台控制面使用独立的 `agentloop_platform`。两者有独立的非超级用户应用角色，撤销 PUBLIC 数据库连接权限并验证相互不能连接。连接串只保存在各自 Git ignore 的 `.env`，不得复制到 Web 或业务 Host。

账号从一致 SQLite 快照逐字段验证迁移，旧 SQLite 和配置备份保留在本机 `data/migration-backups/`；启用 PG 后的新密码、账号和会话以 PG 为准，禁止直接切回旧快照。平台库只初始化 Router schema；旧业务执行/历史数据没有自动导入。管理界面本身不保存第二份用户数据库。

本批只完成源码及本机隔离验收，没有指定或部署真实云域名。测试：

```sh
npm run test:accounts
npm run test --workspace @zhujun/agentloop-identity
npm run test:desktop
node --test apps/agentloop-multi-runtime/tests/identity-account-service.test.ts
```
