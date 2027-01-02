# Multi Runtime 代码结构与职责

本应用是多 Agent 平台的产品宿主。用户工作台、平台管理和内部服务使用独立源码入口，共用账号与平台状态；每个业务 Agent 在独立实例中执行，同一 Host 可承载多个实例，复用 AgentLoop 内核。

## 入口与归属

| 范围 | 前端源码 | 后端入口 | 主要职责 |
| --- | --- | --- | --- |
| 公共首页 | `web/home/index.html`、`web/home/home.js`、`web/home/home.css` | `web/server.mjs` | 产品说明、在线注册/登录入口、已发布 Desktop 安装包下载 |
| 用户端 | `web/user/index.html`、`web/user/app.js` | `src/router/api/user/user-routes.ts` | 明确选择 Agent、会话、上传、运行控制、SSE、产物预览与下载 |
| 平台管理 | `web/admin/console.js`、`console-views.js`、`console-ui.js`、`console.css` | `src/router/api/admin/admin-routes.ts`、`src/router/admin/service/platform-admin-service.ts` | 授权、Release 激活/回退、禁用、排空、审计 |
| 平台用户与管理员账号 | `web/admin/console-users.js`（用户抽屉与表格） | `router/admin/service` → `admin/ports/user-directory.ts` → `admin/infrastructure/account-user-client.ts` → account-service | 账号共用 account-service，按可信管理员名单在 SQL 分页前分开查询/统计；普通用户创建、启停、会话撤销与 Agent 授权独立于管理员权限配置 |
| 平台模型 | `web/admin/console-models.js` | `router/admin/service` → `router/models/model-catalog-service.ts` | 模型编辑、版本 CAS、加密密钥、服务身份下发；Host 通过 `runtime-host/service/router-model-catalog.ts` 消费 |
| 原有运维配置 | `web/admin/cloud-*.html/js/css` | `web/server/admin/` → 固定运维 socket | Skill/MCP 及旧文件模型配置的 operator 认证；统一模型目录启用时旧模型页跳转新后台，旧文件写入拒绝 |
| Host 内部服务 | 无浏览器页面 | `src/router/api/internal/host-routes.ts` | 服务身份校验、心跳、实时模块权限、绑定附件读取 |
| 公共能力 | `web/shared/` | `src/router/api/shared/`、`src/shared/` | 登录、HTTP 传输、静态资源、响应/SSE 工具及 wire 契约 |
| 执行宿主 | 无独立业务前端 | `src/runtime-host/main.ts` → `src/platform/runtime-factory.ts` | 按实例装配 Agent/Release、Kernel 执行、恢复、产物、dispatch ledger |

`src/router/api/server.ts` 只负责 HTTP 服务、公开登录入口、认证、受众分发和统一错误响应。`router-api.ts` 保留原导出路径供嵌入调用方使用；具体路由不再写回该文件。

`src/router/main.ts` 是部署装配入口；`composition/runtime-services.ts` 统一创建使用服务凭据和原 Assignment 绑定的 Host 客户端，供运行控制和产物归档共同使用。

## 依赖规则

- `web/home` 只使用公共品牌资源和自己的页面脚本；`web/user` 与 `web/admin` 可以使用 `web/shared`，不能导入对方的页面或状态。导航链接不构成模块依赖。
- `web/shared` 不能依赖用户端、管理端或服务端模块。`web/server` 是 Node 服务代码，不作为静态资源提供。
- 用户和管理路由接收已认证的 `Principal`；内部路由只接收服务调用上下文。身份和权限必须来自可信认证，不能由请求主体声明。
- 管理服务依赖平台注册领域，平台注册领域不反向依赖管理 HTTP 或页面。共享账号仍由独立 account-service 提供。
- 调度和注册不包含 Report/HR 判断分支。私有业务包通过 AgentModule 协议提供 Prompt、Skill、规划、工具和授权适配。
- Router 保留 Assignment、版本和执行绑定；Kernel Run 保留执行权威。浏览器当前 Agent 选择不能覆盖已有 Run 的绑定。

当前代码分层不意味着管理端已经是独立部署的服务。用户端和管理端仍由同一 Web 进程提供静态页面，三类 API 仍由同一 Router 托管。平台管理员名单与原 operator 认证也尚未统一；本次保留两者原有授权边界。

## URL 与数据兼容

公共首页 `/`、`/index.html`，工作台 `/app`，登录 `/login`、`/register`，管理 `/platform-admin`（另有 `/admin` 别名）和 `/cloud-*` 地址保留。公共首页从 `/api/public/desktop-downloads` 读取已发布安装包；工作台页面引用 `/user/`，公共页面只引用 `/home/` 和 `/shared/` 资源。

原 `/client/*`、`/pages/*`、`/styles/*`、`/assets/*` 通过 `web/server/shared/static-files.mjs` 映射到唯一源码，供旧书签和缓存模块使用，不保留两份实现。Node 服务模块和目录外路径不对浏览器开放。

本轮整理不改变任务/dispatch schema、数据库、历史数据、Kernel Prompt 布局、默认策略或持久运行绑定。

## 后续代码放哪里

| 新增内容 | 位置 |
| --- | --- |
| 用户运行交互 | `web/user/ui`、`state`、`projections`、`presentation`；API 放 `router/api/user` |
| 管理页面与管理动作 | `web/admin`；HTTP 放 `router/api/admin`，用例放 `router/admin/service` |
| Host 服务调用 | `router/api/internal`；服务凭据装配放 `router/composition` |
| 专业模块 | 仓库根目录 `agents/design-agent/` 与 `agents/report-agent/`，分别由同目录 `package.ts` 构建 |
| 云端装配 | `src/runtime-host/workspace-agents.ts` 选择受信入口，`runtime-services.ts` 绑定服务，`design/` 管理派发与网关任务 |
| 其他新 Agent 业务 | 独立无头模块 + 注册/Release/部署配置，参考 `examples/platform-third-module` |
| 跨宿主执行能力 | 优先复用 Kernel 公共 API；必要改动须按根 AGENTS.md 验证消费路径 |

结构与权限回归：`npm run test:structure --workspace agentloop-multi-runtime`。测试覆盖跨受众凭据拒绝、管理越权无副作用、前端依赖方向、旧静态 URL 与服务源码不可访问。应用完整回归另见 README；结构测试不代替业务验收。

## 管理控制台与助手工作区

- 管理入口 `/platform-admin`（概览）、`/admin/users`、`/admin/administrators`、`/admin/models`、`/admin/agents`、`/admin/runtimes`、`/admin/access`、`/admin/audit` 共用 console 外壳。用户端不包含管理入口。原 platform-admin/users 资源 URL 仅作为兼容入口导入 console。
- `console.js` 负责后台装配、HTTP、身份、错误、弹窗和页面动作；`console-views.js` 负责受转义的数据视图；`console-users.js` 负责分页、状态筛选、用户抽屉及账号操作；`console-ui.js` 提供纯显示函数。用户端不导入这些模块。
- 后台运行容量从 `ControlPlaneStore.adminOperations()` 投影，与调度使用同一进程心跳；过期心跳显示离线，未知容量不伪造为零。账号统计与状态筛选由统一账号服务提供。
- `web/user/ui/agent-picker.js` 仅接收后端授权目录，不知道业务工具或 Release。单助手显示安静的工作区标识，多助手提供搜索选择面板和移动入口；切换保留各助手草稿、会话与产物归属。空授权禁用提交，不提供客户端绕过。

## 用户个人设置

左下角用户名按钮打开 `web/user/ui/user-settings.js` 的原生 dialog；样式归属 `web/user/styles/user-settings.css`。窗口与当前会话、Run 控制独立；账号资料、密码和个人偏好共用外壳。修改显示用户名走 Router `/v1/auth/profile` → RemoteIdentityService → account-service，服务端只更新当前认证主体的 profile，不允许浏览器提供目标用户、租户或权限；原登录邮箱与账号 ID 保持不变。密码保留原自助修改接口与重新登录语义；旧 `/change-password` 地址继续可用。

当前可用偏好为浏览器主题，保存失败明确提示。个人回复偏好、记忆、Connector 和本地模型归属后续本地代理。窗口未实现代理连接或凭据同步，不收集个人 Connector 凭据；126 仅标注已有只读模块、等待代理接入，飞书/WPS 标注待接入，本地模型标注规划中。云端个人记忆开关不可用，不能将此界面视为这些执行能力已完成。

## 模型配置的权威与版本

`PLATFORM_MODEL_CATALOG_ENABLED=1` 后，平台 SQL 的不可变模型目录版本是模型配置来源。Router 初次从部署文件导入，后续文件修改不覆盖 SQL。页面沿用 Data Agent 的模型列表/表单交互，字段定义复用 Kernel 公共模型编辑 schema；没有引入 Data Agent 私有实现或实际配置。

`model-catalog-service.ts` 负责目录校验、CAS、当前密钥引用及审计；`router-model-catalog.ts` 负责服务身份读取、原生 Registry 适配和 Run 首次模型调用的持久版本记录。既有 Registry 仍执行模型请求，未实现第二套模型适配器。Prompt 布局保持 Runtime 所有，不作为模型编辑字段。

新 Host 只拿到其注册 Release 所固定目录版本和模型白名单需要的凭据。`agentloop.hostModelConfiguration/v1` 是独立的新 wire 协议；现有目录摘要仅增加可选 `isDefault`，旧 Host 仍保持原选择行为。生产部署应通过 TLS 或受信任私网保护内部链路，Router 密钥文件单独挂载，禁止提供给 Host。局部关闭中央开关只适用于仍有旧部署配置的兼容环境；固定中央版本的业务 Release 不能假装回退为其他配置。

## 目录注册和运行配置的管理入口

目录预注册使用受信任命令 `scripts/register-platform.ts`；公开业务元数据示例在 `examples/business-agent-directory`。仅登记 Agent 不会激活/授权或创建运行实例。用户端只能看到已启用且当前获得授权的业务 Agent。

不再提供一级 Release 管理导航。运行版本、依赖和切换操作归属 Agent 详情，`console.js` 的 Agent 弹窗使用已有 `releasesTable` 展示原不可变配置；`/admin/releases?agent=...` 保留地址跳转兼容。内部版本和绑定协议不变。

用户品牌使用“玄武 · AgentLoop”与现有绿色小乌龟图像；用户 CSS 语义变量提供默认蓝白、可选清新绿与深色。旧紫色偏好迁移只影响主题键，不清理账号、会话、草稿或历史。

## 运行设置与 Runtime 配置

- `src/router/settings/run-settings-service.ts`：SQL 运行配置、版本冲突与审计；由平台管理员 API 保存。
- `src/shared/run-settings-contracts.ts`：Router/Host 配置及心跳生效状态协议，不依赖内核实现类型。
- `src/runtime-host/service/router-run-settings.ts`：Host 启动读取并映射到 RunService 的 assessmentMode/promptLayout；保存不热更新运行实例。
- `web/admin/console-evaluation.js`：运行设置表单及实例生效状态；模型编辑不拥有布局策略。


## 平台 MCP 与联网搜索配置

- `web/admin/console-integrations.js`：MCP 目录、搜索配置和 Agent MCP 勾选；入口 `/admin/mcp`、`/admin/search`。
- `router/settings/integration-settings-service.ts`：SQL 修订控制、加密配置、凭据脱敏投影、按 Agent 下发以及连接指纹；审计不存凭据。
- `shared/integration-contracts.ts`：平台输入与 Router–Host 配置协议。
- `runtime-host/service/router-integrations.ts`：Host 启动读取、内核 MCP/web 工具装配、调用前重新检查当前授权和指纹。
- `platform/runtime-factory.ts`：独立的可选 `platformTools` 追加到模块工具之后，避免模块的 `runOptions.tools` 覆盖平台集成；原有调用不传该字段时行为保持不变。

配置登记由 Router 负责，MCP 连接、工具发现和实际调用仍由绑定 Host 负责。未保存统一配置时保留部署文件/环境变量读取；旧 Router 404 显式记录部署模式，认证和无效响应不得降级。当前目录加载需重启 Host，调用前检查立即阻止撤权或已变化的旧配置，不宣称旧 Run 内的工具投影被实时重建。


连接测试的 Router 编排位于 `router/settings/integration-probe-service.ts`，凭据解析复用配置服务的 `resolveProbe`；Host 在 `runtime-host/service/integration-probe.ts` 使用内核 `probeMcpServer` 和既有 websearch 实现，结果协议及脱敏投影位于 `shared/integration-probe-contracts.ts`。`/v1/platform/admin/integrations/probe` 属于管理员入口，`/v1/integration-probes` 仅供经过服务认证与部署绑定检查的 Router–Host 调用。探测不创建 Run、不持久化草稿、不替换线上工具集合。

搜索 HTTP 契约与确定性适配在共享内核 `packages/agentloop/src/tools/search-http.ts`，平台搜索类型继承该契约。`web/admin/web-search-settings.js` 负责搜索表单与高级参数读写，Router/Host 复用同一配置解析器；认证凭据继续由既有加密配置和 revision/stamp 管理。
