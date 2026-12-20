# AgentLoop Multi Runtime

Multi Runtime 是云端应用，提供 Web、Router 和可独立扩缩容的 Runtime Host。Desktop 是唯一的设备端应用，持有本机账号数据、目录授权、Skills、模型、Connector、Memory 和本机 Runtime 生命周期。

```text
Browser Web → Router → Cloud Runtime Host A / B / N
Desktop → @zhujun/agentloop-local-runtime → 本机 Runtime
```

当前两个应用各自管理会话、配置、执行状态和文件。Multi Runtime 不再启动、发现、配对、发布或调用旧 Local Agent；Web 不再提供本机执行和设备设置。一个云端 Run 始终由一个 Host 完整执行，不拆分 Step，也不迁移活动 Run。后续会话轮次可按容量选择其他共享状态域内的云端 Host。

未来远程能力的方向是 **Multi Runtime Router → 已授权接入的 Desktop → 本机 Runtime**。这条连接尚未实现；开启、授权范围、撤销、账号绑定和任务准入均须由 Desktop 明确控制。不会另建第三种设备宿主，也不会恢复浏览器直连旧 Agent 的路径。

原始 [真实运行验收（2026-11-28）](../../docs/MULTI-RUNTIME-LIVE-ACCEPTANCE-20261128.md) 暴露 CSV/HTML 契约不一致；后续 [实施与复验](../../docs/GOAL-EVALUATION-CONTRACT-IMPLEMENTATION-20261128.md) 已打通正式文件交付，但内容语义与最终版本发布验收仍有缺口。

## 执行与升级边界

HIL 补传统一覆盖规划、执行与恢复阶段，沿用同一上传和资源导入协议；旧 `file_ref` 问题保留引用输入。兼容范围与验证结果见 [HIL 上传记录](../../docs/hil-upload-unification-results-20261212.md)。

- `/v1/tasks` 和 `/v2/tasks` 只接受 `cloud_pool` 与 `dataPolicy.mode=cloud`；新任务不接受本机目录 scope、设备上传源、个人 Connector 或 `local:` 模型。
- 上传文件通过 Router 的 `attachmentIds` 管理，由获分配的 Host 受控导入；浏览器不能提供文件绝对路径或自造 `resourceRefs`。
- 新的 v2 规划可在会话解析或规划阶段通过 `run.waiting_user` 请求必要输入、决定或授权。`source_files` 控件可在等待期间补传文件；Router 按当前 HIL 请求校验用户和会话，并以短期导入授权交给原 Host，导入完成后关闭授权，不改写原始派发。Runtime 接受实际来源身份后继续同一 Run。此功能需同时更新 Router、Host 和 Web；旧客户端的普通 HIL 控件保持原协议，新文件控件需升级客户端。新迁移 `router/0010_human_loop_resource_imports` 在 Router 启动时应用。
- Router 不再装配设备注册、配对、反向 WebSocket、Local Agent 发布目录和管理 API。旧 Agent 客户端无法继续连接。
- 历史数据库迁移定义及旧任务、设备记录保留，不删除运行数据、不把旧本机会话改写为云端会话。旧本机会话不可继续派发；本机文件和任务请在 Desktop 中处理。两个应用之间没有自动数据迁移。
- 旧本机安装目录和设备数据由操作人备份后自行处置；本次源码清理不会卸载设备上的旧版本，也不会更改生产服务。

详情见 [应用边界与退役说明](../../docs/MULTI-RUNTIME-DESKTOP-BOUNDARY.md)。生产部署见 [生产配置、容量与发布手册](deploy/production/OPERATIONS.md) 和 [生产操作脚本](deploy/production/README.md)。

## 代码分层

```text
web/user/                   用户工作台、会话状态、事件投影、运行操作、样式
web/admin/                  平台管理、云端模型/Skill/MCP 配置页面
web/shared/                 登录、HTTP 客户端、品牌资源及公共样式
web/server/admin/           服务端运维代理、开发控制器、Skill 上传校验
web/server/shared/          静态 URL 兼容映射与安装包下载
web/server.mjs              Web 服务装配入口
src/router/api/user/        用户任务、会话、附件、SSE 与 Run 控制接口
src/router/api/admin/       平台管理 HTTP 接口
src/router/api/internal/    Host 心跳、模块授权与内部附件接口
src/router/admin/service/   管理员授权、Release/授权/排空操作
src/router/composition/     服务身份与绑定 Host 客户端装配
src/router/service/         调度、容量、任务准入和状态观察
src/router/persistence/     控制面与不可变历史迁移
src/router/runtime-control/ Host HTTP 适配器
src/platform/               模块协议、注册、Release 与公共 Runtime 工厂
src/runtime-host/           独立执行宿主、资源导入与 dispatch ledger
src/shared/                 Router/Host wire 契约、配置及基础设施
```

Router 与 Host 通过 `src/shared/contracts.ts` 交互，不能互相导入实现。MCP 是 Host-owned 集成：每个 Host 从部署配置加载工具，内核统一执行授权、Evidence、Assessment 与 Outcome。Provider 密钥只提供给 Host。

云端任务由 Router 默认开启完整工具集（`allowDangerousTools: true`），包括工作区文件写入、文件转换和命令执行，供 Skill 完成实际产物交付。此值由服务端设置，浏览器字段不能覆盖。Host/业务模块的执行授权、工作区边界和显式部署限制继续生效；不修改历史 Run 的权限快照。修改此策略后需重启 Router，新提交的任务才会采用新值。

用户端与管理端的源码及 API 入口已分开，当前仍由同一 Web/Router 进程托管；独立执行隔离由 Runtime Host 部署负责。目录、路由、依赖规则及扩展位置见 [代码结构与职责](CODE-STRUCTURE.md)。

平台管理 `/platform-admin` 包含 `/admin/users` 用户管理入口：分页查询、创建账号、姓名编辑、密码重置、停用/恢复、退出全部会话、Agent 勾选授权与审计；Agent 管理统一配置存储位置和 Skill 范围。账号资料和状态只存于 account-service；Router 通过服务端凭据和当前管理员会话调用。配置与回退边界见 [账号服务说明](../agentloop-account-service/README.md#平台用户管理)。

用户授权只勾选可使用的 Agent；存储位置和 Skill 范围在 Agent 管理中统一维护。Skill 清单由 Agent 创建时实际加载的自带 Skill 与内核 Skill 自动生成，来源、旧授权兼容与部署要求见 [授权配置与验证](../../docs/agent-authorization-configuration-20261206.md)。

本机管理数据使用独立 PostgreSQL 数据库 `agentloop_platform`，统一账号使用 `agentloop_accounts`；配置通过各自私有 `.env`。`scripts/local-service-environment.mjs` 在本机启动时剥离 Web/Host 的账号管理与 Router PG 凭据，同时保持原 env 文件优先级。旧业务状态不自动迁移到新平台库。

验证入口：

```sh
npm run typecheck --workspace agentloop-multi-runtime
npm run test --workspace agentloop-multi-runtime
npm run test:full --workspace agentloop-multi-runtime
```

## 统一目标评估契约

新 Run 统一使用目标评估契约，旧评估及原启用开关已移除。已有 Run 不迁移；历史记录继续可读。

Host 装配浏览器验证器时探测实际 Chromium 启动路径。
`AGENTLOOP_BROWSER_EXECUTABLE_PATH` 可指定宿主上的绝对路径，容器部署
必须使用容器内路径。缺浏览器时可继续提供核心 Runtime，但强制浏览器
检查不可宣称通过。浏览器打开、文件解析和内容正确分别判断。

实现范围、真实 Run、已确认语义漏判及发布缺口见
[本轮实施与验证记录](../../docs/GOAL-EVALUATION-CONTRACT-IMPLEMENTATION-20261128.md)。

## 完成评估模式

新 Run 默认使用 `model`：模型只按用户要求评估候选结果集，不执行过程审查或 Skill QA。显式设置 `AGENTLOOP_STEP_ASSESSMENT_MODE=auto_approve` 才会跳过模型语义评估；Runtime 的产物、证据、交付绑定和 evaluation contract 校验仍会执行。模式会持久化在 Canonical Run State；缺少该字段的历史 Run 继续走模型评估。

管理端 **运行设置**（`/admin/evaluation`）统一配置“答案评估”和“前缀缓存”，保存到 Router 的 SQL 管理库并记录审计。评估方式包括自动批准/模型评估，前缀布局包括兼容布局/稳定指令前缀/长历史前缀。保存后需重启 Runtime Host 才用于新任务；页面按有效心跳显示每个实例的实际配置，未上报、离线及待重启的实例不会显示为已生效。不会自动重启或切换正在运行的任务。

首次保存前继续沿用 Host 环境变量与旧模型配置，不自动调整默认策略；首次保存后中央 Runtime 配置优先于环境变量及旧模型布局（包括显式 `legacy`）。模型编辑页不能单独修改布局，旧字段保留读取兼容且不删除。非兼容布局与 `user-envelope` 冲突时拒绝保存；Host 对独立模型配置也在启动/刷新时检查。旧 Router 不支持此接口时，更新后的 Host 记录明确提示并继续原部署策略；授权失败、无效响应和网络错误不会静默降级。前缀布局只是复用条件，不保证供应商实际缓存命中。


## 本地启动

Multi Runtime 的 Host 默认使用原生 Redis 执行状态。Router PostgreSQL 是 Web 会话历史权威，保存输入、最终回复和调度状态；Runtime 的完整历史投影写入同一个数据库中的独立 `runtime_history_objects` 表。`RUNTIME_HISTORY_DATABASE_URL` 支持 PostgreSQL（`postgresql://`）和 TiDB（`mysql://` 或 `tidb://`）；未单独设置时，启动器和 Compose 从 `AGENTLOOP_ROUTER_STATE_DATABASE_URL`（兼容 `AGENTLOOP_STATE_DATABASE_URL`）继承同一连接串。源码本地既未配置 Router SQL URL 时使用本机 TiDB 的既有 Multi Runtime Router 库 `mysql://root@127.0.0.1:4000/agentloop_router`，因此先运行 `npm run start:multi-runtime:tidb-local-db` 或设置 PostgreSQL 地址。旧 `RUNTIME_HISTORY_TIDB_URL` 与 `RUNTIME_SUMMARY_TIDB_URL` 仍可用作 TiDB 兼容别名。启动器在创建状态和安装工具前检查 URL 形状，缺失或无效时明确退出，不切换后端。已有忽略的 `.env` 不会自动获得模板新增变量。

隔离联调时设置独立的 `PORT`、`WEB_PORT`、`RUNTIME_BASE_PORT`、`RUNTIME_DATA_ROOT`、`AGENTLOOP_STATE_SQLITE_PATH`、`ATTACHMENT_ROOT`、`RUNTIME_WORKSPACE_ROOT`、Redis namespace 和历史库。显式 `RUNTIME_DATA_ROOT` 覆盖各 Host 的 catalogue、Skill 包存储、可选 SQLite 状态和归档；未指定时保留既有 `data/<runtimeId>/` 数据位置。

前置条件：根目录已执行 `npm install`；先复制 `config/llm-providers.example.json` 为 `config/llm-providers.json` 并按部署环境修改。两个 Runtime Host 都读取这份多 Runtime 自有的 Provider 配置。从本目录启动下列四个进程。示例中的两个共享令牌只适用于本地开发，生产应使用工作负载身份或 mTLS，并为每个环境独立配置密钥。

也可以从仓库根目录用一个命令启动 Router、Web 和指定数量的 Runtime Host。默认启动 2 个 Host。该命令会先重启本机 Account Service 并等待其 `127.0.0.1:8795/healthz` 就绪，确保 Router 的默认身份服务依赖可用。启动器默认读取 `apps/agentloop-multi-runtime/.env` 中 Provider 配置引用的环境变量（例如 `OPENAI_API_KEY`）；也可以用 `LLM_PROVIDER_ENV_FILE` 指定其他环境文件。Provider 密钥只注入 Runtime Host，不会注入 Router 或 Web：

```bash
npm run start:multi-runtime
npm run start:multi-runtime -- --runtimes 4
```

`--runtime-count 4`、`-n 4` 和 `RUNTIME_COUNT=4` 等价。Host 使用 `general-01` 起始的独立端口；Router 默认 SQL 文件为 `data/local/agentloop.db`，Host 执行状态默认使用原生 Redis，文件工作区为 `data/local/workspace`。`AGENTLOOP_STATE_*` 配置 Router 控制面，`AGENTLOOP_RUNTIME_STATE_*` 配置 Host 执行状态，`RUNTIME_HISTORY_DATABASE_URL` 默认继承 Router SQL 连接串并在同库写入完整 Runtime 历史投影，`RUNTIME_WORKSPACE_ROOT` 配置各 Host 共用的物理工作区。启动器先等待 Router 健康后才启动 Host，避免本地共享 SQLite/WAL 的初始化竞争。可用 `RUNTIME_BASE_PORT`、`PORT`、`WEB_PORT`、`PUBLIC_HOST`、`ROUTER_URL`、`LLM_PROVIDER_CONFIG_PATH` 和 `STEP_EXECUTION_STRATEGY_CONFIG_PATH` 覆盖默认值。`PUBLIC_HOST`/`ROUTER_URL` 用于浏览器访问 Router；当 `HOST=0.0.0.0` 时启动器默认向浏览器公布 `127.0.0.1`。按 `Ctrl-C` 会同时停止所有子进程。

开发态的 `/cloud-skills` 和 `/cloud-models` 会自动启用本地控制适配器，默认凭证为 `development-operator-token`（页面会自动填入）。Skill 发布会管理实际的 `custom-skills/` 目录；模型配置会将填写的 Provider 环境变量合并写入开发 Runtime Host 使用的 `.env`，并保留其他变量。操作状态写入 `data/local/cloud-skills`，不会调用 Docker、生产数据库或服务器 Unix socket；可用 `RUNTIME_CONTROL_DEV_SKILLS_ROOT`、`RUNTIME_CONTROL_DEV_ROOT`、`RUNTIME_CONTROL_DEV_ENVIRONMENT` 和 `RUNTIME_CONTROL_DEV_TOKEN` 覆盖目录、环境文件与凭证。生产 Web 不设置 `RUNTIME_CONTROL_DEV_MODE`，仍只通过服务器 Runtime Control 服务执行。

### MCP 配置

管理控制台新增 `/admin/mcp`：登记 HTTP MCP 服务、认证、启停、信任、请求超时、协议版本、别名和能力声明；在 `/admin/agents` 的 Agent 详情中勾选该 Agent 需要的 MCP。`/admin/search` 统一配置联网搜索协议、端点和 API Key。凭据由 Router 加密保存，管理接口仅返回是否已配置；服务目标不变时，编辑留空保留已有 Key，更换目标须重新填写。先升级 Router、Web 和 Host，再配置并重启对应 Host 加载；取消选择或修改已由统一目录加载的连接，会立即阻止旧配置的后续调用。登记成功只代表保存成功，不代表外部服务已连通。MCP 目录/编辑表单和搜索页提供连接测试：选择就绪 Runtime 后，从该实例测试已保存配置或当前草稿。MCP 检查握手与工具发现，HTTP tools 支持 2025-06-18 / 2025-03-26 协商并显示实际采用版本；搜索发送一条查询；测试不保存配置、不执行业务 MCP 工具，并明确区分失败和无结果。

默认兼容模式的通用助手也会在 Router 启动时正式登记为 `general-agent`，在「Agent 管理 → 通用助手 → 详情 → MCP 服务」中选择服务并保存。详情列出实际承载的通用 Runtime，新增或修改连接后重启这些 Host 加载。注册保留已有会话、用户身份、工作区和部署 Skill；管理页明确标注「内置通用配置 · 兼容执行」，不将现有 v1 Host 伪装为 v2 部署。兼容模式保留原有默认访问，用户授权页可显式撤销；已运行的 v1 Run 不因用户授权变化被强制中断。已有显式注册的通用 Agent 或关闭兼容模式的部署不会被默认注册覆盖。验证边界见[通用助手管理与 MCP 绑定记录](../../docs/builtin-general-mcp-management-20261206.md)。

Router 使用 `PLATFORM_INTEGRATION_KEY_PATH`（默认 `./data/private/integrations.key`）保存 32 字节加密密钥，权限为 `0600`。密钥须持久化、独立保护；多个 Router 使用同一密钥。平台 Compose 已指向持久化的 `/state/private/integrations.key`；Kubernetes 示例要求预置 `agentloop-integration-key` Secret，字段为 `integrations.key`。已有配置的密钥丢失或错误会拒绝启动，不自动生成替代密钥。详细范围与验证见 [实现记录](../../docs/platform-integrations-management-20261206.md)。

尚未保存统一 MCP 目录时，Cloud Runtime Host 默认读取 `config/mcp-servers.json`，可通过 `MCP_SERVERS_CONFIG_PATH` 指向部署专用文件。该仓库提供的默认配置保留可直接填写的 MCP key 占位符：`query_parameter` + `value` 用于 query 参数，`api_key_header` + `value` 用于 API-Key Header。生产部署仍建议使用环境变量形式（`query` + `secretEnv` 或 `headers_env` + `headerEnvs`），避免把真实密钥写入配置文件。此部署文件模式下，每个 Cloud Host 装载自己的 MCP 配置和对应密钥；连接或发现失败会记录为该 Host 的 MCP 启动诊断，其他已装载工具仍可运行。


部署文件模式下，在同一个 `servers` 数组中注册多个服务即可。每项的 `key` 必须唯一，它决定工具名的 `mcp_<key>_<tool>` 命名空间和 ToolSource 身份。当前支持 HTTP MCP。每个服务可独立设置认证、信任级别、允许或阻止的工具以及别名。使用 `operationCapabilities` 为实际发现的每个操作声明可独立选择的业务能力。Cloud Host 由内核 MCP loader 解析认证配置。

[高德能力示例](config/mcp-servers.example.json)使用单个连接，在同一来源下分别声明测距、各出行方式的路线、地址与坐标转换、IP 定位、地点查询、行程地图、导航和打车链接及天气。仅计算两点之间的距离时，选择 `spatial_planning.distance`。从地名规划驾车路线时，可组合 `spatial_planning.geocode` 与 `spatial_planning.route.driving`。当输入已经给出坐标时，可直接选驾车路线。

本地 PostgreSQL 统一目录里已有高德注册时，可在本目录运行 `node scripts/update-amap-capabilities.mjs <server-key>` 预览更新。服务空闲时加上 `--apply` 保存，随后重启使用该高德服务的 Host。脚本保留服务标识、凭据和授权，并且只替换原有粗粒度能力。

下面的示例展示多服务注册与认证。

```json
{
  "servers": [
    {
      "key": "amap-maps",
      "transport": "http",
      "url": "https://mcp.amap.com/mcp",
      "auth": { "kind": "query_parameter", "parameterName": "key", "value": "__FILL_AMAP_MCP_KEY_HERE__" },
      "aliases": ["高德", "amap"]
    },
    {
      "key": "weather",
      "transport": "http",
      "url": "https://weather.example.com/mcp",
      "auth": { "kind": "api_key_header", "headerName": "X-API-Key", "value": "__FILL_WEATHER_MCP_KEY_HERE__" },
      "aliases": ["天气"],
      "toolAllowlist": ["forecast"]
    }
  ]
}
```

### 存储模式切换

以下 `AGENTLOOP_STATE_*` 配置描述 Router 控制面 SQL；Runtime Host 的执行状态使用 `AGENTLOOP_RUNTIME_STATE_BACKEND=sqlite|redis`，服务端默认原生 Redis，并使用独立的 `AGENTLOOP_RUNTIME_REDIS_URL`、`AGENTLOOP_RUNTIME_REDIS_NAMESPACE`。它不会因 Router 选择 TiDB/PostgreSQL 就把执行状态写入该 SQL 库。现行存储契约见 [Runtime 原生记录状态](../../docs/RUNTIME-NATIVE-RECORDS-STATUS.md)。

同一套 Router/Host 镜像仅靠环境变量切换状态后端；`WORKSPACE_ROOT` 始终是所有 Host 的同一 POSIX 目录，不会被对象存储替代。

| 模式 | 状态库 | workspace | 适用范围 |
|---|---|---|---|
| 本地开发 | `AGENTLOOP_STATE_DRIVER=sqlite`，一个共享 WAL 文件 | 本机目录 / Docker bind mount | 单机、低并发调试 |
| 生产 | `AGENTLOOP_STATE_DRIVER=postgres`，所有副本共用连接串 | RWX POSIX 卷（EFS、CephFS 或受控 NFS） | 多 Router、多 Host |
| 分布式 SQL | `AGENTLOOP_STATE_DRIVER=tidb`，所有 Router/云端 Host 共用连接串 | RWX POSIX 卷（EFS、CephFS 或受控 NFS） | TiDB/MySQL 方言部署 |

SQLite 不是多节点数据库：不要把它放到 NFS/RWX 卷。生产还应将附件、不可变交付物与 checkpoint 放入 S3 或兼容对象存储；活跃的 Tool 工作目录、临时文件和原子重命名仍留在共享 workspace。完整边界见[共享状态与故障接管设计](../../docs/MULTI-RUNTIME-SHARED-STATE-FAILOVER-DESIGN.md)。

Desktop 的本机状态与云端部署配置独立，不接收云端数据库凭据。

### TiDB role databases

TiDB 中的 schema 即 database。生产或真实联调可将 Router 与云端 Runtime Host
分到两个 database：`agentloop_router` 保存身份、设备、附件、Assignment 与 Router
投影；`agentloop_runtime` 保存 Run、Plan、事件与 Host dispatch ledger。Router 经
受控 Runtime endpoint 读取 Run 状态，不直接跨库读 Host 的执行表。

```dotenv
AGENTLOOP_ROUTER_STATE_DRIVER=tidb
AGENTLOOP_ROUTER_STATE_DATABASE_URL=mysql://user:password@tidb:4000/agentloop_router
AGENTLOOP_RUNTIME_STATE_DRIVER=tidb
AGENTLOOP_RUNTIME_STATE_DATABASE_URL=mysql://user:password@tidb:4000/agentloop_runtime
```

未设置角色变量时，两类进程继续回退到 `AGENTLOOP_STATE_*`，便于现有单库 SQLite
开发。Local Runtime Agent 不读取以上任何变量。

Router 与 Runtime Host 会在启动、构造业务服务前分别应用其版本化迁移。每个逻辑
database 都有 `mr_schema_migrations(id, checksum, applied_at)`：已安装 migration 的
checksum 必须与当前代码一致，否则进程会拒绝继续启动。SQLite 旧库会先执行既有的
前向兼容升级，再写入当前基线；PostgreSQL/TiDB 从同一有序清单建库。迁移期间使用
SQLite 事务、PostgreSQL advisory transaction lock 或 TiDB advisory lock 串行化。

当前生产部署基线将附件元数据写入共享 PostgreSQL，并把不可变附件字节放在仅 Router 共享的 RWX 挂载；Host 始终经 Router 的受控下载接口读取附件，而不会拿到存储路径。对象存储 BlobStore 是下一步替换此挂载的演进点，不是已经宣称完成的能力。可直接使用 [Kubernetes 多主机部署清单](deploy/kubernetes/README.md) 构建并独立发布 `router`、`runtime-host`、`web` 三个镜像目标。

### Step execution policy

每个 Runtime Host 在启动时从 `config/step-execution-strategy.json` 读取内置执行策略；默认已设为 `action-aware`。它根据当前证据和下一动作收缩可见工具，并保留必要的回执、诊断和产物引用。若需要为一组 Host 使用另一份策略文件，设置 `STEP_EXECUTION_STRATEGY_CONFIG_PATH` 并重启这些 Host；不会影响正在执行或已完成的 Run。

### PlanTemplate Observe

云端 Runtime Host 仅在 `.env` 中显式设置 `PLAN_TEMPLATE_ENABLED=true` 时，才在 Planner 前加载 `@zhujun/agentloop-plan-template`。未设置或设为 `false` 时，Host 不加载插件、不创建模板库，也不记录 Observe 数据。启用后当前仍强制处于 Observe 模式：每次 Run 只记录 task fingerprint、PlanAdmission 和 Outcome，不向 Planner 注入 context，也不会生成模板 Plan。Router 不加载或匹配模板；它仍只依据 Host profile、能力和容量分配 Run。Local Runtime Agent 也不加载该插件。

默认配置为 `config/plan-template.observe.json`，本地单机开发写入 `data/local/agentloop-plan-template.db`。多 Host 的生产部署必须让所有 Cloud Host 使用同一份、只允许 Observe 的 PostgreSQL/TiDB 配置文件，并通过 `PLAN_TEMPLATE_CONFIG_PATH` 指向它；不要在 RWX/NFS 上共享 SQLite。例如 TiDB 配置可使用 Runtime database 中由插件拥有的独立表：

```json
{
  "storage": {
    "type": "tidb",
    "connectionString": "mysql://user:password@tidb:4000/agentloop_runtime",
    "migrateOnStart": true
  }
}
```

Host 会强制覆盖 `enabled=true`、`observeEnabled=true`、`mode=observe` 和 `allowDirectUse=false`。因此 `PLAN_TEMPLATE_ENABLED=true` 只能开启 Observe，配置文件不能提前开启 `planner_context` 或 `direct_use`；后续放量必须改变 Host 装配策略并经过独立验证。

```json
{
  "schema": "agentloop.stepExecutionStrategyConfig/v1",
  "profile": "action-aware",
  "projection": {
    "diagnosticProjectionCharacters": 12000,
    "diagnosticPreviewCharacters": 3000,
    "terminalProjectionCharacters": 8192,
    "terminalPreviewCharacters": 2400
  }
}
```

### Skill execution manifest

Skill 元数据通过 `execution: { "manifest": "agentloop.executors.json" }` 声明包内动作接口。manifest 不是权限授予；没有稳定脚本接口的 Skill 应省略 `execution`，不能仅因存在 `scripts/` 自动推断可执行能力。

需要确定性取数、校验、计算、转换或 evidence 产物的 Skill 使用当前 `agentloop.skillExecutors/v2` 格式，明确声明 executor、裸 command、包内相对 script、action ID、输入的显式 schema/serialization、参数模板、输出语义和 evidence 类型。action 必须声明 effect、replayPolicy；可选参数只允许位置后缀，可选 flag 通过不同动作表达。来自 Runtime 已确认人机决策的输入须明确绑定。详细编制契约见 [Skill 动作接口说明](../../docs/SKILL-EXECUTION-MANIFEST-AUTHORING-GUIDE.md)。

### Custom Skills

云端 Runtime Host 在启动时读取 `config/skill-directories.json`（可用 `SKILL_DIRECTORIES_CONFIG_PATH` 指向另一份应用配置），把 `customSkillDirectories` 与 `@zhujun/agentloop-skills` 的内置目录合并后调用内核的 `syncSkillDirectories()`。相对路径始终相对本应用根目录解析，不从 Router、浏览器请求或任务中接收本机路径。开发态云端 Runtime 直接读取仓库中的 `custom-skills/`；生产 `release-cloud.sh` 会从同一提交的 `custom-skills.zip` 审核并更新宿主机挂载目录，再重建所有 Runtime，因此代码与自定义 Skill 版本一致。

默认配置把 `./custom-skills` 作为显式扩展目录。配置目录可改为任何由每个 Host 可读的绝对路径或应用相对路径：

```json
{
  "schema": "agentloop.skillDirectories/v1",
  "customSkillDirectories": ["./custom-skills", "/srv/agentloop/team-skills"]
}
```

`data-analysis` 位于 `custom-skills/data-analysis/`，作为本应用的扩展 Skill 提供，不随 `@zhujun/agentloop-skills` 内置目录分发。场景目录、指标口径、术语、关系、分析方法、历史审计和业务查询全部使用 TiDB；根目录 `connections.json` 以 `tidb://` 分别绑定目录库与各场景只读账号（参考 `connections.example.json`，凭据文件不入库）。脚本使用 Runtime 提供的 `python3`，依赖由 Skill 根目录 `requirements.txt` 声明，不依赖 PostgreSQL 驱动。Desktop 中的 Skill 导入由其本机配置独立管理。

已有 PostgreSQL 目录的一次性迁移工具为 `scripts/migrate-data-analysis-to-tidb.py`，默认只预检；显式 `--apply` 才新建 TiDB 目录库及逐表只读账号、导入目录和审计、核对后切换本地 Skill 连接。工具拒绝覆盖已有目标库或账号，保留源连接私有备份，不修改业务表。此工具的 PostgreSQL 依赖仅用于迁移，不随 Skill 执行。

所有云端 Host 必须能读取同一组目录，否则 Router 的能力路由无法判断某个实例是否缺少某个 Skill；不存在目录、非法 Skill 包或跨目录重名都会在 Host 启动同步时明确失败。Desktop 不隐式读取云端 `custom-skills/`。

### Enterprise Info 直连配置

`custom-skills/enterprise-info` 通过自己的 `scripts/enterprise_info.py` 直接调用企业信息 API。它固定读取该 Skill 根目录的 `.env`，云端和本机使用相同规则。安装或部署 Skill 后，将其 `.env.example` 复制为同目录 `.env`，填写 `ENTERPRISE_INFO_API_BASE_URL`、`ENTERPRISE_INFO_API_CLIENT_ID` 和 `ENTERPRISE_INFO_API_CLIENT_SECRET`。

不读取 Runtime/Desktop 的 `.env`、全局环境变量或外部配置路径；缺少文件或必填项时明确报错。真实 `.env` 不进入 Git 或分发 ZIP，须在实际执行的 Skill 根目录维护。不要把凭据写入 Skill 说明、命令参数或模型上下文。

### 数据中台查询配置

`custom-skills/data-platform-query` 固定读取该 Skill 根目录的 `.env`，云端和本机使用相同规则。安装或部署 Skill 后，将其 `.env.example` 复制为同目录 `.env`，配置 `DAM_TEST_SQL_ENDPOINT`、`DAM_TEST_CLIENT_ID` 和 `DAM_TEST_CLIENT_SECRET`。

聚合入口及五个模块均只读取这一份文件，不读取 Runtime/Desktop 的 `.env`、进程中的 `DAM_TEST_*` 或外部配置路径。缺少文件或必填项时明确报错。真实 `.env` 不进入 Git 或分发 ZIP；部署时在实际执行的 Skill 根目录单独维护，云端挂载的自定义 Skills 目录也遵循此规则。不要把凭据写入 Skill 说明、命令参数或模型上下文。

```bash
# 终端 1：Router（默认读取 config/runtimes.json）
RUNTIME_DISPATCH_TOKEN=development-dispatch-token-123 \
RUNTIME_ATTACHMENT_TOKEN=development-attachment-token-123 \
CONTROL_PLANE_DATABASE_PATH=./data/control-plane.db \
WEB_ORIGIN=http://127.0.0.1:5174 \
npm run start:router --workspace agentloop-multi-runtime

# 终端 2：Runtime Host general-01
RUNTIME_ID=general-01 PORT=8791 \
ROUTER_URL=http://127.0.0.1:8788 MAX_CONCURRENT_RUNS=2 \
LLM_PROVIDER_CONFIG_PATH=./config/llm-providers.json \
STEP_EXECUTION_STRATEGY_CONFIG_PATH=./config/step-execution-strategy.json \
RUNTIME_DISPATCH_TOKEN=development-dispatch-token-123 \
RUNTIME_ATTACHMENT_TOKEN=development-attachment-token-123 \
npm run start:runtime-host --workspace agentloop-multi-runtime

# 终端 3：Runtime Host general-02（共享状态库与共享任务工作区）
RUNTIME_ID=general-02 PORT=8792 \
ROUTER_URL=http://127.0.0.1:8788 MAX_CONCURRENT_RUNS=2 \
LLM_PROVIDER_CONFIG_PATH=./config/llm-providers.json \
STEP_EXECUTION_STRATEGY_CONFIG_PATH=./config/step-execution-strategy.json \
RUNTIME_DISPATCH_TOKEN=development-dispatch-token-123 \
RUNTIME_ATTACHMENT_TOKEN=development-attachment-token-123 \
npm run start:runtime-host --workspace agentloop-multi-runtime

# 终端 4：前端
npm run start:web --workspace agentloop-multi-runtime
```

访问 [http://127.0.0.1:5174](http://127.0.0.1:5174)。Web 页面提供会话侧栏、对话流、Composer 和详情面板；左侧可以创建和切换会话。会话侧栏通过 Router 的 `GET /v1/conversations?limit=30&offset=...` 按最近活动时间倒序加载，首屏 30 条，点击“加载更多对话”后追加下一页 30 条；正常分页结果以 Router 为权威，localStorage 只在首屏接口失败时作为恢复缓存。首次点击分页加载的会话时，再通过 `GET /v1/conversations/:conversationId` 读取持久轮次索引，并按 Assignment 回放 Host 状态与事件形成完整对话流。每次发送都会复用当前 `conversationId`，模型下拉只提交公开的 `requestedModelKey`，Planner 和 Run 事件通过 Router 的 SSE 代理实时展示。


## Docker Compose：一条命令启动

[compose.yaml](compose.yaml) 定义一个 Router、两个同构 Runtime Host、一个 Web、由 Router 与所有 Host 共用的状态卷，以及一个由所有 Host 共同挂载的任务工作区目录。Docker 在 macOS 上需要一个 Linux 虚拟机；你已安装的 Colima 就是这个本地 Docker 引擎。Compose 则是把四个服务按配置一起启动的清单。

先复制并按机器路径检查本地配置。这个文件被 Git 忽略，允许填写本机路径和开发用服务令牌；它**不应包含**模型 API Key。

```bash
cp apps/agentloop-multi-runtime/.env.docker.example \
  apps/agentloop-multi-runtime/.env.docker
```

Provider 密钥单独放在多 Runtime 自己的环境文件中：

```bash
cp apps/agentloop-multi-runtime/.env.example \
  apps/agentloop-multi-runtime/.env
```

然后在该文件中填写 `OPENAI_API_KEY` 或配置文件中 `apiKeyEnv` 指定的变量。不要把密钥写入 `.env.docker`；`.env.docker` 只保存 Compose 路径和服务参数。

默认示例假设你已有单 Runtime 开发环境中的两个本地文件：

- `apps/agentloop-multi-runtime/config/llm-providers.json`：模型提供方的非密钥配置；会以只读方式挂载进两个 Runtime Host。
- `apps/agentloop-multi-runtime/.env`：该配置所引用的 API Key 环境变量；只注入两个 Runtime Host，绝不会注入 Router 或 Web。

基础镜像使用官方名称 `node:26-bookworm`，实际下载地址由 Colima 的 `docker.registry-mirrors` 决定。如果网络不能访问 Docker Hub，应在 Colima 中配置阿里云或企业批准的镜像加速器；不要把加速器地址拼进 `NODE_IMAGE`。受控生产环境应改用企业内部镜像仓库。

`.env.docker` 中的 `DOCKER_BUILD_*_PROXY` 只用于 `npm ci` 构建阶段；它让 Dockerfile 内的依赖安装复用 Clash HTTP/Mixed 端口，不会作为 `ENV` 写入最终应用镜像。若使用公司内网且不需要代理，可将这三个值留空。

`RUNTIME_WORKSPACE_HOST_PATH` 是所有 Runtime Host 的共享挂载源。生产部署时将它设置为同一块已挂载的物理目录或 POSIX 共享存储；不要为不同 Host 配置不同路径。Host 内部统一使用 `/app/apps/agentloop-multi-runtime/workspace`，内核再按 `conversations/<conversationId>` 隔离会话。

`CUSTOM_SKILLS_HOST_PATH` 同样必须指向每个 Runtime Host 共享的同一份扩展 Skill 根目录。Compose 将它以只读方式挂载到容器内的 `./custom-skills`，与默认 `config/skill-directories.json` 对应；如改用其他容器路径，请同步修改该 JSON 配置。不要把该目录烘焙进镜像或从浏览器上传为“全局 Skill”。

`NPM_REGISTRY` 默认使用阿里云公共 npm 镜像（npmmirror）`https://registry.npmmirror.com`，并在 `npm ci` 命令和安装前配置中同时显式指定该地址；安装完成后会删除临时 npm registry 配置。公司有内部 npm 仓库时，只需把这个变量替换为内部地址。

之后从仓库根目录执行：

```bash
docker compose \
  --env-file apps/agentloop-multi-runtime/.env.docker \
  -f apps/agentloop-multi-runtime/compose.yaml \
  up --build
```

首次运行会构建镜像并安装依赖；构建阶段会输出 npm 下载进度。浏览器访问 [http://127.0.0.1:5174](http://127.0.0.1:5174)，Router 健康检查为 [http://127.0.0.1:8788/healthz](http://127.0.0.1:8788/healthz)。停止服务使用 `Ctrl-C`；如需后台运行，可把最后一行换成 `up --build -d`，日志用同一命令加 `logs -f` 查看。

四个服务默认复用同一个 `agentloop-multi-runtime:runtime-baseline-local` 镜像，Compose 只会构建一次；直接执行 Compose 与 `npm run start:multi-runtime:docker` 选择相同标签。若输出长期只重复 `Pulling fs layer` 且没有出现 `Download complete` 或 `Pull complete`，可先 `Ctrl-C` 中断（不会删除卷），再确认 `docker pull $NODE_IMAGE` 能完成后重新运行。

### Docker Compose：TiDB 部署/联调

主 Compose 按角色分别向 Router 和 Runtime Host 注入 `AGENTLOOP_ROUTER_STATE_*` 与 `AGENTLOOP_RUNTIME_STATE_*`。SQLite 示例继续使用原有默认值；TiDB 联调不要复用一个库，Router 和 Runtime 各用独立 database。复制单独的 TiDB 覆盖文件，填入可从 Docker 容器访问的 TiDB 地址和账号；密码中的保留字符必须进行 URL 编码。这个文件已加入 `.gitignore`，不要提交真实凭据。

```bash
cp apps/agentloop-multi-runtime/.env.docker.tidb.example \
  apps/agentloop-multi-runtime/.env.docker.tidb
# 编辑 .env.docker.tidb 中的 TiDB 地址、账号和密码
npm run rebuild:multi-runtime:docker:tidb
```

Router 与 Runtime Host 启动时会各自执行其版本化 TiDB 迁移；`rebuild` 会构建并后台重建应用容器。之后用 `npm run logs:multi-runtime:docker:tidb` 查看日志，`npm run stop:multi-runtime:docker:tidb` 停止应用。部署到测试环境时，TiDB endpoint 必须能从 Docker 网络路由到；不要把 `127.0.0.1` 当作容器内的数据库地址。

需要在本机启动随仓库提供的单节点 TiDB 时，可先执行 `npm run start:multi-runtime:tidb-local-db`。该集群只发布宿主机 `127.0.0.1:4000`，应用容器应通过可路由的 Docker 网络地址连接；本地集群与应用容器需加入同一个 Docker network，或改用测试环境 TiDB endpoint。停止本地数据库使用 `npm run stop:multi-runtime:tidb-local-db`；该命令不删除持久卷。不要在未备份和确认前使用 `down -v`。

真实部署应通过 Secret manager 注入 Provider 配置和服务身份，而不是把这些值提交到仓库。这里的 `RUNTIME_*_TOKEN` 仅适合本地开发，生产中应替换为工作负载身份或 mTLS。

身份由独立 Account Service 验证，任务 owner 从认证会话派生。Router 对新会话只选择未过期、`ready`、capability 匹配且未满的节点，并在同一事务中创建 Task、Assignment 和 30 秒可过期预留。评分是 `(activeRuns + pendingAdmissions + 0.5 × queuedRuns) / maxConcurrentRuns`；Host 仍会按自己已接受且正在运行的 Run 执行容量准入。`reserved` 不形成永久会话绑定，但数据库中的会话派发锁会拒绝第二条并发消息，避免同一会话并发派发。派发失败或预留过期后该锁释放。Host 返回非空 `remoteRunId` 后，云端会话只绑定云端执行位置，后续新 Run 继续按健康度与容量选择云端 Runtime。历史本机会话不能继续派发，也不会改为云端会话。

## 平台管理与助手工作区

管理入口 `/platform-admin` 为统一控制台，包含用户、Agent、Release、Runtime、访问授权及审计页面。用户端不提供管理跳转。账号状态/统计使用统一 account-service，实例健康和容量来自 Router 当前实际心跳。

用户只拥有一个 Agent 时无需选择；获得多个 Agent 授权后，侧栏工作区入口提供搜索选择面板，手机提供顶栏入口。每个 Agent 保留自己的会话与草稿；切换不会更改已有 Run 的执行绑定。当前本机仅启动 general 兼容实例，Report/HR 需按受信任模块部署与授权后才会出现。

## Report Agent 无头模块

基于 Report 接入方式编写的通用开发文档见[子 Agent 开发与接入指引](../../docs/sub-agent-development-and-integration-guide.md)，职责划分和待讨论问题见[边界与优化讨论](../../docs/sub-agent-boundary-discussion-20261212.md)。

D1–D5 的源码改造与验证见[实施记录](../../docs/sub-agent-boundaries-d1-d5-results-20261213.md)。新模块使用 skillSelection、planningKnowledge 和标准 tools 贡献；平台配置使用 agentloop.platformConfig/v2，旧 grants 初始化与管理接口已移除。

源码位于 [`agents/report-agent/`](agents/report-agent/README.md)，模块入口为 `module.mjs`。业务 Skill、Python 运行库、规划上下文和系统规则均在本仓库维护，打包、测试和 Runtime 不读取旧 Report 应用仓库。平台继续统一提供账号、模型、会话和执行宿主。

`npm run package:report-agent -- <新产物目录>` 生成不可变部署包；`npm run test:report-agent` 运行离线模块/授权/沙箱/Prompt 协议验证。先按模块 README 安装独立 Python 依赖。配置、凭据和运行数据保留在包外。

本机 `node scripts/start-local.mjs` 会先加载应用 `.env`（以及显式 `LLM_PROVIDER_ENV_FILE`），再解析业务 Host 部署设置；显式进程环境优先。不需要额外加 `--env-file` 才能启动已配置的业务 Host。模型清单仍由平台模型目录管理，不存放在 `.env`。
