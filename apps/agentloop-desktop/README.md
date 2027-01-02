# AgentLoop Desktop（开发预览）

开发和导入扩展见[标准 Skill 开发与接入指南](../../docs/skill-development-and-integration.md)。内置助手的验证及升级边界见 [Agent 研发与迭代标准](../../docs/agent-development-standard.md)。

Desktop 是标准 `@zhujun/agentloop-local-runtime` 的独立宿主，开发版和安装包均可独立运行，无需连接 Multi Runtime 的 Router。前端沿用 Multi Runtime 的展示效果；包括开发态在内均使用独立 [Account Service](../agentloop-account-service/README.md) 注册、登录，不回退为开发身份。支持源码开发预览和独立原生托盘包；界面统一在 Google Chrome 中运行。

默认运行环境内置通用助手和视觉设计师。侧边栏按助手切换，历史会话跟随原账号、运行环境和助手。已有独立 Runtime 继续使用原来的数据目录和会话，原有非默认实例的名称用于显示其中的通用助手。新建个人助手直接复用默认运行环境。其他受信宿主可用 `agents(runtime)` 提供 `LocalDeployment`。Report 需提供 moduleRoot 和 python，Data 需提供 DataServices。见[本机验证](../../docs/verification/agent-adapter/P6.md)。

Desktop 是唯一设备端宿主。Multi Runtime 已收敛为云端应用；未来远程任务由 Router 经设备明确授权后提交到 Desktop，当前尚未实现。旧 Local Agent 不再作为独立产品维护，旧设备数据不自动导入 Desktop。详见[应用边界与退役说明](../../docs/MULTI-RUNTIME-DESKTOP-BOUNDARY.md)。

## 启动

仓库依赖已安装，要求 Node.js 26+ 和本机 Python 3。在仓库根目录执行：

```sh
cd /Users/zhujun/coding/agentloop
npm run build:desktop
npm run start:desktop
```

修改代码后需要完全重启开发实例时，在仓库根目录执行 `npm run restart:desktop`。它先停止 8796 端口上的旧 Desktop，最多等待 30 秒确认退出，再构建共享 Local Runtime 并执行 `start:desktop`（包含账号服务重启）。若旧进程因活动任务拒绝退出，命令会停止，不会复用旧实例；先结束或取消任务后重试。此重启命令使用 Bash 和 lsof，适用于 macOS/Linux 开发环境。

开发入口会将 Kernel 已安装的 `jszip`、`pptxgenjs`、`docx` 模块目录传入工具 `NODE_PATH`，并解析当前 `python3` 的真实安装路径（可用 `RUNTIME_PYTHON` 显式指定解释器），避免账号目录中的 Skill 找不到仓库依赖或命中 pyenv shim。Python 的第三方依赖须安装在该解释器环境中；用户 site-packages 不会继承。沙箱仅获得这些工具安装目录的只读权限，工作区写入与账号隔离保持不变；不会在 Run 中联网补装依赖。安装包使用包内依赖，与开发机路径无关。

旧版本升级到账号隔离后，共享模型配置和凭据仍保留在旧数据目录，不会自动分发给登录账号。本机操作人确认归属后，可先停止 Desktop，再运行 `npm run restore:desktop-models -- --data-dir <开发数据目录绝对路径> --account-id <目标账号ID>`，将其恢复到一个已经初始化且尚未保存模型配置的账号。该操作使用原配置校验逻辑，将凭据重新加密到目标账号；不覆盖目标已有配置，也不删除旧数据。恢复后执行 `npm run restart:desktop`。

首次检出需先安装依赖并构建共享包（可执行根目录 `npm run build`）；账号包单独构建为 `npm run build:identity`。本机联调无需手动启动账号服务：`npm run start:desktop` 会先安全重启管理器登记的 Account Service 并等待 `127.0.0.1:8795` 健康就绪，再启动 Desktop。根目录启动脚本将 Desktop 自动指向该地址；无需手工设置环境变量。账号服务默认持久化在 `apps/agentloop-account-service/data/accounts.db`。正式客户端应使用我们部署的 HTTPS 账号服务域名，上述 loopback 仅用于本机联调，不是已经上线的云服务。

只监听固定地址 `http://127.0.0.1:8796`，并在启动命令所在终端持续输出 HTTP 操作摘要和公共 Runtime 事件摘要（Run 短 ID、事件序号、规划、模型请求、工具执行、完成与失败原因）。不主动打印请求正文或完整模型输出；失败消息沿用 Kernel 摘要。使用 `Ctrl+C` 关闭服务；若端口被占用，启动会明确失败，不会静默改用随机端口。可用 `--no-open` 禁用自动打开，`--data-dir /absolute/path/to/new-directory` 指定独立目录：`npm run start:desktop -- --no-open --data-dir /absolute/path/to/new-directory`。重复启动相同目录只打开已有实例后退出，日志仍由原启动终端接收，不再次创建 Runtime。指定 Chrome 而非默认浏览器的启动策略尚未实现。

需要同时保存开发日志时，先在原终端 `Ctrl+C` 停止实例，再执行 `npm run start:desktop 2>&1 | tee /tmp/agentloop-desktop-dev.log`；另一个终端可用 `tail -f /tmp/agentloop-desktop-dev.log` 查看。修改公共 Runtime 后需先执行 `npm run build:local-runtime`，再重启 Desktop。

默认数据目录：

- macOS：`~/Library/Application Support/AgentLoop Desktop Development`

在“设置 → 联网搜索”中为当前账号选择搜索服务。原有 Bocha、Baidu、Bing 配置可继续使用，旧版 `.env` 的 `WEB_SEARCH_*` 仅用于首次初始化。已保存的配置优先于启动默认值。

- **自定义联网模型**。填写完整的 Chat Completions 端点（含 `/chat/completions`）、模型 ID 和认证信息。默认请求发送 `messages` 和 `web_search_options: {}`，从 `/choices/0/message/annotations` 读取引用。也可以选择 `search_results`、`results` 或自定义 JSON Pointer。按服务商文档在高级设置调整联网参数。接口须返回结构化来源链接，只有回答正文的模型无法直接用作搜索服务。
- **自定义搜索 API**。配置 GET 或 POST、固定请求头、查询参数、JSON 请求体和超时。用 `{"binding":"query"}` 和 `{"binding":"numResults"}` 分别绑定搜索词和条数。支持免认证、Bearer、请求头或查询参数 API Key 及 BWS AK/SK 签名。

请把密钥放在认证区域，优先使用 HTTPS。密钥由当前账号的本机加密密钥库保存，页面不会回显。端点和 JSON 参数属于普通配置。切换服务、端点、认证方式或参数名后需重新填写凭据，关闭并保存会清除凭据。“测试搜索”向当前端点发送一次查询，可能产生费用，不会保存草稿。保存后本机 Runtime 自动重载，后续任务使用新配置。

同一文件可设置 `PLANNING_MAX_TURNS`（1–64，规划模型轮次）和 `STEP_MAX_TURNS`（1–256，每个执行步骤的模型轮次）。配置在重启 Desktop 后生效。
打包时会从 `apps/agentloop-desktop/.env` 读取这两个轮次设置作为安装版默认值；缺失时使用内核默认值。安装版数据目录的 `.env` 可分别覆盖这两项。修改源码目录配置后需重新打包。
- Windows：`%LOCALAPPDATA%/AgentLoop Desktop Development`
- Linux 开发环境：`$XDG_DATA_HOME/agentloop-desktop-development`，未设置时使用 `~/.local/share`；不是本期安装包目标。

禁止指向已安装 Local Agent、其他应用或生产数据。非空且没有 Desktop 所有权标记的目录会被拒绝。

## 账号与本机数据

注册、登录、身份查询和凭据撤销由独立 Account Service 处理，密码规则沿用 Multi Runtime（12 至 256 位）。两者共享 `@zhujun/agentloop-identity` 协议与实现；Router 可设置 `IDENTITY_SERVICE_URL` 接入同一账号权威，而非让 Desktop 依赖 Router。已有 Router 账号数据库不会自动合并，需按账号服务文档明确迁移。

- 账号服务地址仅接受 HTTPS 或 HTTP loopback，禁止账号、密码、查询参数和片段；不沿用模型网关允许远程 HTTP 的策略。
- 密码只在认证请求内瞬时传递，不写本机磁盘。云端 Token 仅驻留 Desktop 进程内存，浏览器只得到本机 HttpOnly Session cookie 和 CSRF；不在 URL 或浏览器存储中保存云端 Token。
- 本机 Session 最长 4 小时且不超过云端有效期；普通业务请求每 60 秒重新校验身份，页面启动读取 `/api/session` 强制校验。云端拒绝则撤销本机 Session，故障则明确失败，不伪造离线认证。
- 退出先撤销本机 Session，再尝试云端撤销；远端结果未确认时页面明确提醒。退出不自动取消在途任务。进程重启或 Session 到期需重新登录，目前没有刷新凭据持久化。
- 对话、Run、事件、附件和产物以稳定的 issuer + tenantId + userId 派生本机 owner，不能由前端指定；同账号重新登录恢复历史，不同账号隔离。账号服务域名变更需作为身份迁移处理，不能随意切换。
- 每个账号使用 `accounts/<cloud_owner>/` 独立目录，内含 supervisor/runtime/memory 数据库、模型/MCP/Connector 独立 vault、上传的 Skills、诊断与 `storage/workspace`、`storage/uploads`。账号来自已验证的 Session，网页不能指定或切换 owner；同账号退出、重新登录与进程重启继续使用原目录。
- 首次登录按历史数据库中的 owner 迁移该账号的对话、Run、附件、工作区、Memory 和有归属的 Connector；快照过滤后执行外键检查和 VACUUM。迁移使用临时目录并原子发布，失败删除临时副本，原数据始终保留。旧 `desktop-development` 身份不自动归给任何云账号。
- 历史共享模型、MCP、自定义 Skill 库及对应密钥没有可验证的用户归属，保留在旧目录，不分配给第一个登录者。模型可由本机操作人明确恢复到指定账号；MCP 和上传的 Skills 需由当前账号配置。Runtime 仅保留有该账号历史的实例身份，不继承无归属的旧能力绑定。
- Runtime 管理和配置接口使用当前账号的管理器；对其他账号实例的查看、配置、重命名、启停、排空、重启与删除均返回 404。存储设置只接受当前账号 `storage/` 内的路径，并拒绝符号链接越界。账号隔离不等于操作系统用户隔离。

当前实现与 Multi Runtime 已有四个账号接口同等能力，**不是 OAuth/PKCE**。邮箱验证、找回密码、PKCE、刷新 Token、安全存储与正式云端部署仍待完成，不能称生产账号体系已经就绪。

## 模型

默认模型目录为空，不提供隐式云端模型或假模型回退。在侧栏“本机能力 → 设置”（窄屏右上角“模型设置”）中选择服务平台，填写服务地址、独立 API Key 密码框及模型表单，然后保存并在对话中显式选择模型。保存只验证配置，不调用模型、不代表服务可连接。

以下是配置接口的数据结构示例，界面使用表单编辑。服务元数据不包含 API Key：

```json
{"key":"my-provider","displayName":"我的模型服务","baseUrl":"https://your-provider.example/v1"}
```

模型列表示例（将上游名称与容量改为服务实际支持的值）：

```json
[{"key":"my-model","displayName":"我的模型","providerModel":"actual-upstream-model","protocol":"chat-completions","contextWindowTokens":128000,"maxOutputTokens":8192}]
```

也支持 `responses` 协议及共享 Runtime 已支持的模型调用参数；不同服务的协议、工具调用和参数兼容性需单独验证。API Key 保存后不会回显，不写入配置 JSON、浏览器存储或 URL。相同 Provider ID 和服务地址下留空可保留已存凭据；更换地址必须重新填写。活动 Run、执行尚未退出或业务调用占用时拒绝修改，多标签页过期版本拒绝覆盖；未保存更改需保存或放弃后才能关闭。

配置由公共 Runtime 持久化并直接供已有 Factory 使用，Desktop 没有第二份模型执行实现。配置保存后无需重建 Runtime，显式选择的后续任务使用新目录。

开发期仍可同时提供以下三个环境变量，启动后在页面显式选择 `local:configured`。该显式宿主注入优先于持久化目录，设置页面只读；移除这些变量并重启后恢复本机可编辑配置：

| 环境变量 | 内容 |
| --- | --- |
| `AGENTLOOP_DESKTOP_MODEL_BASE_URL` | OpenAI-compatible API 基础地址 |
| `AGENTLOOP_DESKTOP_MODEL` | 上游模型名称 |
| `AGENTLOOP_DESKTOP_MODEL_API_KEY` | 本机进程环境中的凭据，不要写入仓库 |

Desktop 模型基础地址支持 HTTP 或 HTTPS，包括域名和局域网地址（例如 `http://aigw.baocloud.cn/v1`）；不接受 userinfo、query、fragment 或其他协议。HTTP 会明文传输 API Key 和推理内容，可能被网络中间人读取或篡改，请优先使用 HTTPS，仅在可信网络中使用 HTTP。这个模型出站策略不改变 Desktop 只监听 loopback 的入站策略。上述环境变量适配固定上下文 128000 / 最大输出 8192 tokens，需先核对目标模型支持情况。调用远程模型时，推理内容会离开本机发送到所选服务；“本机保存”不代表模型推理离线。不要把真实 API Key 粘贴到聊天、日志或仓库中。

## 界面和业务闭环

- 复用 Multi Runtime 的侧边会话栏、玄武图标、蓝色主题、消息布局和底部输入框；展示快照位于 `web/multi-runtime.css`，不在启动时读取另一 App 的文件。
- 本机历史、显式模型选择、新任务、取消、附件与产物下载。`⌘/Ctrl + Enter` 发送，Enter 换行；支持主题切换、窄屏会话导航和回复内产物预览。
- Desktop 宿主提交任务时固定开放文件写入和命令工具，支持 HTML 等文件产物生成；浏览器不传入或覆盖该宿主策略，执行仍使用公共 Runtime，并由宿主强制启用操作系统命令沙箱。
- 首次任务建立对话后才能上传附件，单个最多 4 MiB；上传源由本机 API 保存，后续 Run 引用 source ID，不接受浏览器传入任意路径。
- 界面每 500ms 按持久化序号增量轮询事件，用于更新会话进度和回复。
- 待确认发送在首次请求前保存 requestId 与业务载荷到当前标签页 `sessionStorage`，刷新后相同输入重试复用 ID。不保存 Token、Session 或模型密钥。随机端口变化后的跨 origin 草稿恢复尚未实现。
- 对话流对齐 Multi Runtime：真实事件投影实时正文、进度、可折叠计划/工具轨迹、Skill 状态、来源、时间与复制；失败总结和取消不呈现成功交付。完成回复使用相同的共享安全 GFM 渲染器，支持标题、表格和代码块，原始 HTML 转义、危险 URL 拒绝；外部图片仍受本机 CSP 阻止。
- 最终产物内联下载，完成后的阶段产物默认折叠。选择回复中的产物可在侧栏预览。每轮完整重放持久化事件以还原计划和执行进度。按 Run 保持 DOM、折叠、选择和内外层滚动位置，阅读历史时不强制回底部；输入框最多自动增高三行。未确认提交显示临时待确认状态，不制造 Run 或成功记录。
- 尚未移植 Human Loop 响应操作、恢复操作和内联产物预览；遇到待输入只显示能力未接入说明，不假装执行继续。文件只作下载，不作为同源活动 HTML 执行。UI 风格复用不代表所有 Multi Runtime 功能已接入。

## 本机能力设置

在「设置 → Agent 管理」编辑已有助手，或选择「新建助手」。填写名称、图标和职责，在「业务知识」里写入或追加 Markdown、TXT，合计最多 16,000 个字符。可为视觉设计师添加品牌规范，为数据治理专家添加术语和指标口径。资料保存在当前账号的本机目录，任务执行时会发送给所选模型，请勿填写凭据。

- **Skill 管理** 在当前账号的列表中查看本机扩展及已加载助手的内置 Skill。相同内核 Skill 合并展示，按助手标明可用情况。上传 ZIP 或目录只加入本机库。在「Agent 管理 → 编辑 → Skills」勾选扩展并保存，同一扩展可以分配给多个助手。取消勾选只解除当前助手的绑定。更新同名包、编辑元数据或移除前，请先在关联助手中取消勾选。内置 Skill 随模块加载，只读展示。
- **MCP 配置** 维护服务地址、凭据和工具策略。新服务加入账号目录后，还需在助手里勾选。升级时，原通用助手沿用已有的服务和已启用连接。新助手不自动获得外部服务。
- **Connector 配置** 管理飞书、126 邮箱和金山文档等连接。先在助手设置中选择连接，再在对话里勾选本轮需要的连接。移除授权后，原请求也不能继续使用该连接。
- **Agent 管理** 是助手能力的唯一设置入口。保存助手时需等待活动任务结束。配置未变且助手状态正常时直接沿用当前版本。修改后只重新装配当前助手，提交成功后替换，其他助手的连接和会话保持不变。版本冲突会拒绝覆盖，装配失败会回滚修改。历史实例及会话归属保持不变。曾停用的助手可在此点击「恢复助手」，同时恢复同一实例的其他助手。

本机加载每个 MCP 服务时，初始化、通知和工具目录读取合计最多等待 10 秒。单次请求原有的更短超时仍生效。绑定多个服务时依次检查。可选 MCP 加载失败会在页面提示，修复连接后可以再次保存重试。实际工具调用沿用服务配置的执行时限。

### 视觉设计师与共享模块

视觉设计师内置 UI、平面设计、矢量插画、PNG 导出和前端设计五项 Skill。制作矢量稿或 HTML 原型无需配置生图服务。需要 AI 生图时，进入「设置 → MCP 配置 → SeekToken AI 生图 → 配置」。核对服务地址，填写有 image 权限的 Bearer Token，测试连接并保存。测试只握手和发现工具。回到「Agent 管理 → 视觉设计师 → 编辑 → MCP」，勾选该服务并保存助手。预设只提供公开参数，不读取平台密钥，也不自动授权。手动配置其他相同协议的服务时，参照[操作声明和白名单](../../agents/design-agent/README.md#在管理端配置-seektoken-mcp-生图)。调用由所选服务计费。

交互原型使用与 Multi Runtime 相同的 [制作和修订流程](../../agents/design-agent/skills/ui-ux-pro-max/SKILL.md)。视觉设计师从源稿构建离线 HTML，在登记时用独立的沙箱 Chromium 验证用例。验收依赖与环境要求见 [HTML 原型验收](../../agents/design-agent/README.md#html-原型验收)。开发模式直接加载共享源码，安装版需重新打包更新。

[Desktop 内置选择](scripts/builtin-agents.ts)由开发入口和打包器共同读取。安装版只读取客户端内的 `agents/registry.mjs`。两端复用[构建函数](../../agents/design-agent/package.ts)、[设计模块](../../agents/design-agent/module.mjs)、Skill 包、原图校验和 `assembleAgentInstance`。Desktop 的 `agents(runtime)` 加载受信模块，个人助手仅能配置通用模块的数据和能力选择，页面不能指定代码路径。Multi Runtime 由平台决定部署版本与授权，普通用户没有新建入口。Desktop 核验本地 Run 和账号，Multi Runtime 核验平台派发与实时授权。打包器核验相同的模块清单，宿主适配器独立打包。

助手资料通过共享的 `applyAgentKnowledge` 合入模块的规划知识和执行提示。理解与规划使用职责和前 12 个一至三级标题的索引，执行读取完整资料。业务知识不新增用户要求，不授予工具权限，也不能证明任务已完成。

「常规」中的 Memory 沿用原本机模型设置，和助手业务知识分开管理。

Desktop 的内置 Connector 由启动宿主决定：开发模式解析工作区源码，安装包应在 Desktop 旁携带对应的 `connectors/*.mjs` bundle。可以通过 `AGENTLOOP_DESKTOP_CONNECTOR_MODULES_JSON` 再注册额外的宿主批准模块：

```sh
export AGENTLOOP_DESKTOP_CONNECTOR_MODULES_JSON='[{"modulePath":"/absolute/path/to/connector.mjs"}]'
```

模块必须实现公开 `@zhujun/agentloop-connector-sdk` 协议。Desktop 不接受网页提供的模块路径，也不声称已经完成 Feishu/WPS 等平台 OAuth；平台模块自行实现其连接协议。

## 安全与生命周期

独立目录先通过排他的 `.desktop-instance.lock` 获得所有权，再打开数据库。`.desktop-data.json` 保存开发模式和稳定 installation ID。正常退出只移除自己持有的锁，不删除数据；损坏、未知、失联或遗留锁不会按 PID/时间自动接管。手工恢复前必须确认原进程已退出且无其他数据库写入者；本批尚无自动崩溃恢复工具。

本机 API 校验精确 Host、Origin 和 Fetch Metadata，不开放 CORS。身份只来源于账号服务，不接受前端 owner。Session 使用每实例随机命名的 HttpOnly、SameSite=Strict cookie；写请求另需 JSON、同源及 CSRF。普通 HTTP loopback 的 cookie 不设 Secure；Chrome/Edge 目标矩阵仍待独立验收。

该 loopback 安全模型不隔离同一用户下的恶意本机进程、扩展或设备管理员。`POST /api/dev/session` 已移除并固定返回 404，Fake Auth 只允许测试夹具显式注入，不是启动选项。

模型凭据保存在当前账号目录下独立的 `private/model-secrets` AES-256-GCM 文件 vault，不与 MCP/Connector vault 共用。当前主密钥是同目录的受限权限文件，**不是 macOS Keychain / Windows DPAPI**，不能抵御同用户恶意程序或完整目录被盗。丢失主密钥时明确失败，不重新生成后覆盖旧密文。新配置提交后旧凭据清理失败会告警，不回滚到可能已删除的旧凭据；该告警仅在当前进程保留，尚无自动孤儿清理/恢复工具。

命令沙箱由 Desktop 宿主强制设置，不能由网页或模型关闭：macOS 使用系统 Seatbelt（`sandbox-exec`），Linux 使用 bubblewrap 的独立命名空间。命令及子进程只能读写当前对话工作区；系统运行库和授权 Skill/工具目录只读，HOME/TMP/XDG 指向工作区内的私有目录。命令可解析域名并访问网络（包括内网和本机服务），因此工作区数据可通过网络发送；仍不开放全局 IPC 或直接读取其他账号目录、数据库、vault 和宿主 home。内置 Connector/MCP 仍通过各自的宿主授权协议访问网络。可信搜索进程使用相同沙箱。

macOS 已使用真实 Node/Python 验证文件生成、只读 Skill 执行、跨账号读写/符号链接/子进程逃逸拒绝和 loopback 网络连接。Linux 后端尚未在本次 macOS 环境实测；Windows 尚无原生命令沙箱。缺少可用后端时命令以 `command_sandbox_unavailable` 明确拒绝，不回退到无约束执行；文件工具仍可在工作区生成产物。

活动 HTTP 调用或 Run 阻止关闭；数据库已取消但执行协程尚未退出也不释放资源。使用 Ctrl+C / SIGTERM 关闭，若被活动任务拒绝，先等待或在页面取消，再次退出。没有 Web shutdown 接口。

## 验证与未完成事项

```sh
npm run typecheck --workspace agentloop-desktop
npm run test:desktop
npm run test:local-runtime
```

账号隔离与命令沙箱补齐后，Desktop 65/65、共享 Runtime 40/40、Kernel 标准套件 265/265 通过，构建、Desktop typecheck 与 diff 检查通过。覆盖双账号配置/vault/Runtime 隔离、重新登录与重启、迁移失败原子性、子 Runtime 历史、多账号关闭拒绝，以及真实 macOS 命令边界。额外 Computer 工具套件仍有 3 项既有失败，已在修改前的 executor 临时副本中复现，不代表仓库全量测试通过。

当前 Desktop 27 项、共享 Runtime 38 项、共享产物/Markdown 10 项通过，另有 Desktop 构建和严格 typecheck。覆盖真实 Kernel + 确定性模型、临时 SQLite、双进程单实例、重试/重启、事件游标、附件绑定、取消后 unwind、损坏数据保护、Session/CSRF 和静态资源边界。对话增量覆盖累积流文本、内部正文排除、重复/乱序批次、超过 200 事件后的历史计划、失败总结/取消、终态等待清理、产物分组、Markdown/XSS 和参考快照一致性。模型设置覆盖真实 loopback HTTP 的 Responses/Chat Completions → Kernel 测试、配置重开、版本冲突、活动执行拒绝修改、SQLite 提交失败回滚、主密钥丢失与提交后清理失败；扫描测试持久化文件和公开响应，不允许出现明文测试密钥。HTTP 域名/局域网配置测试使用合成凭据并禁止对外请求，不证明远程网关或真实模型可用。产物下载测试使用显式持久化文件/工具回执 fixture，不证明真实模型生成产物或最终交付。

`web/reference/` 为 Multi Runtime 纯展示函数的显式快照，有一致性测试，不引用其 Router、账户或传输代码。`web/conversation.css` 为对话样式快照；Markdown 从共享包通过 esbuild 在开发宿主启动时生成静态模块，不是运行时加载另一应用。托盘包在构建时预生成 Markdown 资源，安装后不需要 esbuild 或源码仓库。手工对话验收可运行 `node apps/agentloop-desktop/tests/fixtures/conversation-preview.ts`（仓库根目录），仅创建独立临时目录并使用明确标记的确定性模型，绝不接入用户凭据或真实网关。

账号增量验收：Desktop 30/30、账号服务与客户端 4/4，新增 Router HTTP 共享账号集成 1/1；共享 Identity、账号服务与 Desktop 构建及 Desktop 严格 typecheck 通过。测试覆盖云端撤销、账号隔离、重启恢复、密码/Token 不落本机盘、缺失认证配置不回退、云端故障和身份变更。旧 Multi Runtime 仍为 397/410，13 个遗留失败无新增，不能称仓库全绿。上段 27 项为账号接入前状态。

浏览器账号验收使用全新临时目录、独立真实 HTTP 账号服务和确定性模型，通过注册、错误密码拒绝、正确登录、本机 Run 完成、退出与再次登录后恢复历史；不是云端部署或第三方真实模型验收。前批模型配置浏览器验收通过保存、脱敏重读、空白 Key 保留、无效参数拒绝、未保存关闭保护及约 388 CSS 像素窄屏布局。没有读取用户已有 Agent 数据。正式云部署、PKCE/refresh、Keychain、平台 Connector OAuth、安装包签名与 macOS/Windows 安装验收仍未完成。当前 Connector 设置和动态发现入口已实现，但尚未提供平台特定模块。静态资源启动时缓存，修改页面后需要重启 Desktop。


## 原生托盘打包（macOS / Windows）

### macOS 在线更新（需配置发布信任）

macOS 托盘由安装包内固定的监督进程启动，启动后及每 6 小时检查一次，也可从菜单选择「检查更新」。更新窗口展示目标版本与更新序号、真实下载字节数、文件准备和校验、安装及重启状态；可以取消下载、稍后安装和失败重试，关闭窗口不会中断下载或任务。

发布使用 `agentloop.desktop.module-release/v2`：同一个 Ed25519 签名同时绑定模块清单、原生宿主标识及完整 PKG 的 HTTPS 地址、长度和 SHA-256。原生宿主指纹来自实际安装内容：移除签名后的托盘程序、固定监督进程及其依赖、图标、语言资源、固定 Node 与信任配置。包版本、更新序号、资源签名、打包脚本和模块资源不参与判定。仅后端变化时复用本机内容，只下载缺少的文件；托盘、启动器或最低 Bootstrap 要求变化时，下载并校验完整 PKG，用户点击「打开安装器」后交给 macOS 系统安装器显示进度并引导管理员授权，不会只重启后端后宣称整包升级成功。

增量更新在本地服务正常关闭后切换；活动 Run 或请求阻止关闭时暂停更新，新版就绪前失败会恢复旧版。原生更新由 PKG preinstall 执行同样的任务退出检查，系统安装器负责包安装事务，postinstall 自动重启安装后的 App。打开安装器不等于安装完成：只有新安装包的宿主标识、序号匹配且后端报告就绪后才显示成功。取消或未完成安装时保留当前应用和经过校验的安装包，下次启动可重新打开安装器；安装器启动失败不会关闭当前服务。Windows 当前发行物是 ZIP，尚未接入在线更新。

更新包必须在打包时配置固定的 HTTPS feed、公钥及当前安装包的单调递增序号；三项缺一即报错。未配置时安装包不会检查更新。公钥只能来自可信的发行配置；私钥不得放进仓库、安装包、服务端下载目录或日志。首次部署需要生成受控的 Ed25519 密钥并安全分发公钥，例如：

```sh
export AGENTLOOP_DESKTOP_UPDATE_URL=https://updates.example.com/desktop-updates/v2/production-arm64.json
export AGENTLOOP_DESKTOP_UPDATE_PUBLIC_KEY_FILE=/secure/path/desktop-update-public.pem
export AGENTLOOP_DESKTOP_UPDATE_SEQUENCE=1
npm run package:desktop:mac -- --account-service https://accounts.example.com
```

每个渠道、架构使用独立 feed 与递增序号；同一个序号不得重复用于不同版本。产品版本使用 `CFBundleShortVersionString`，配置了更新的包以更新序号作为 `CFBundleVersion` 和 PKG receipt 版本，确保产品版本相同时 macOS 仍能识别新的原生安装。以最终构建的 Resources 和 PKG 为发布输入，生成内容对象及签名模块清单。发布人必须审查数据库迁移是否允许旧版读取；`backward-compatible` 是发行声明，不自动证明迁移安全。

序号大于 1 的更新构建还须设置 `AGENTLOOP_DESKTOP_NATIVE_BASELINE_APP=/secure/previous-native/玄武.app`，指向经过验证并保留的原生安装基线。构建逐项比较实际宿主内容；相同才沿用该基线的安装标识，内容变化则使用新的内容指纹。保留基线直到下一次真正的原生安装升级，并审查输出目录的 `native-host-verification.json`。这使旧指纹算法的客户端也能继续增量更新，不提供任意覆盖指纹的开关。旧客户端每个 feed 只能接受一个原生标识，已经安装了其他标识的客户端仍需一次原生安装才能进入同一基线。

```sh
node apps/agentloop-desktop/scripts/publish-desktop-modules.mjs \
  /secure/build/玄武.app/Contents/Resources /secure/build/objects
node apps/agentloop-desktop/scripts/create-module-release.mjs \
  --resources /secure/build/玄武.app/Contents/Resources \
  --installer /secure/build/AgentLoop-Desktop-0.1.8-production-mac-arm64.pkg \
  --installer-url https://updates.example.com/downloads/desktop/production-arm64/desktop-1.pkg \
  --private-key /secure/path/desktop-update-private.pem \
  --public-key /secure/path/desktop-update-public.pem \
  --object-base-url https://updates.example.com/desktop-updates/objects/ \
  --minimum-bootstrap 3 --data-compatibility backward-compatible \
  --expires-at 2027-02-01T00:00:00Z --output /secure/build/production-arm64.json
```

将对象、签名 feed 和可信公钥复制到生产机私有暂存目录后执行。生产宿主机可能没有 Node，以下使用已部署的应用镜像及生产机固定的只读发布工具：

```sh
docker run --rm --network none \
  -v /opt/agentloop/desktop-update-tools/v2:/source:ro \
  -v /opt/agentloop/desktop-updates:/publish \
  -v /secure/staging:/staging:ro \
  <deployed-image> node /source/apps/agentloop-desktop/scripts/install-module-release.mjs \
  --root /publish --feed /staging/production-arm64.json \
  --objects /staging/objects --bootstrap 3 \
  --installer /staging/AgentLoop-Desktop-0.1.8-production-mac-arm64.pkg \
  --public-key /staging/desktop-update-public.pem --base-url https://updates.example.com
```

该命令先验签并核对每个对象和 PKG，禁止降低序号或覆盖同序号的不同内容，先发布不可变对象及 `installers/<channel>-<arch>/desktop-<sequence>.pkg`，再原子替换 `v2/<channel>-<arch>.json`。安装包地址必须与签名清单的渠道、架构和序号一致。相同版本可重新签发 feed 以延长有效期；并发发布由目录锁拒绝。异常中断遗留 `.publish-lock` 时须核实没有其他发布进程再由运维清理。生产 Nginx 的独立只读路由由 `deploy/production/install-desktop-update-nginx.sh` 配置，发布后验证外网 HTTPS 和 Range。服务器不需要签名私钥。

Bootstrap 3 使用独立的 `/desktop-updates/v2/` feed，不读取旧版 v1 清单。已有旧托盘不能通过只更新后端来获得新的原生安装能力，必须先安装一次 Bootstrap 3 的完整 PKG；该包的更新序号须高于此前已发布及客户端已见过的序号。此后托盘和启动器变化会自动走完整安装流程。部署时更新只读发布工具至 v2 并安装新增 Nginx 路由，旧 feed 保留给旧客户端，不覆盖其协议。

客户端持久化见过的最高序号以拒绝回放；每次启动已下载版本前重新验签并逐文件校验。就绪只证明本机宿主启动，不证明账号登录或真实模型任务。安装包本身仍需独立完成 Apple 开发者签名、公证和原生升级验收，feed 签名不替代平台签名。

已有的未配置公钥和 feed 的 Desktop 不能自动获得这项能力，需要先通过可信渠道安装一次配置好的新包。更换签名公钥也需要重新安装带新公钥的包；当前没有在线密钥轮换机制。

Desktop 是 **macOS 菜单栏 / Windows 系统托盘应用**，由原生托盘管理本地 Node 服务，使用 Google Chrome 打开本地界面。没有内嵌浏览器。托盘支持启动服务、打开 Chrome、查看日志和退出；退出前会等待本地资源关闭，活动 Run 未结束时拒绝退出。

```sh
# 本机 macOS（Apple Silicon 或 Intel，要求与目标架构一致）
# 指定带 pip 的可重定位 Python 3.12 发行目录，不能使用 venv
AGENTLOOP_PACKAGED_PYTHON_ROOT=/path/to/python-3.12-standalone npm run package:desktop:mac:local

# Windows 原生主机（Node 26、.NET 8 SDK、PowerShell）
# 在 PowerShell 中先设置 $env:AGENTLOOP_PACKAGED_PYTHON_ROOT = "C:\build\python-3.12"
npm run package:desktop:win:local

# 正式服务地址须显式给出 HTTPS 地址
npm run package:desktop:mac -- --account-service https://accounts.example.com
npm run package:desktop:win -- --account-service https://accounts.example.com
```

- macOS 需 Xcode Command Line Tools，默认输出 `.app` 和 `.pkg`，支持 macOS 14 及以上。PKG 固定安装到 `/Applications/玄武（本地）.app`（正式 channel 为 `/Applications/玄武.app`），禁用 bundle relocation。旧版安装升级时会先正常停止旧进程，新版启动成功后将旧 `.app` 移入 `/Applications` 下隐藏的备份目录；账号数据目录仍沿用 `AgentLoop Desktop` 或 `AgentLoop Desktop Local`。应用使用 ad-hoc 签名；PKG 未签名、未做 Developer ID 公证。
- Windows 输出含自包含 .NET 托盘与 Node 的便携 ZIP，解压后双击 `AgentLoop Desktop.exe`；目标机器不需要安装 Node、Python 或 .NET。当前提供原生 Windows 构建脚本；须在 Windows 上构建并验收。
- 安装并保留 Google Chrome。首次启动自动打开界面，关闭 Chrome 标签页不会停止托盘服务。此版本不注册开机启动。
- `--channel local` 固定连接 `http://127.0.0.1:8795`，也可传 `--account-service` 指定本地服务。账号服务独立运行，使用 `npm run restart:accounts` 启动仓库中的本地服务；客户端不会把账号数据库装进包内。
- 默认 channel 为 `production`，必须指定 HTTPS 账号地址；local / production 使用不同的应用标识及数据目录。开发预览仍使用原来的 Development 目录和端口 8796，托盘包分配空闲 loopback 端口，避免与其冲突。
- macOS 数据位于 `~/Library/Application Support/AgentLoop Desktop Local/runtime-data`；Windows 位于 `%LOCALAPPDATA%\AgentLoop Desktop Local\runtime-data`。正式包去掉 ` Local`。运行摘要和错误写入同级 `logs/backend.log`，也可通过托盘菜单“查看日志”打开目录；日志不写入应用安装目录。日志在启动时超过 5 MiB 会轮转保留上一份。
- 构建输出位于 `release/<channel>-<mac|win>-<arch>/`，macOS 可显式选择 `--target dmg`、`--target zip` 或 `--target dir`；Windows 默认仍为 ZIP。PKG 升级先请求目标安装路径下的后端正常退出，再停止托盘；若任务仍在运行且后端拒绝退出，会中止安装，不强杀任务。只管理同一 channel 的安装路径，不操作 Local Agent、源码预览或其他 channel，也不修改用户数据。安装后以当前登录用户启动托盘；没有登录用户或安装到其他卷时不自动启动。后置脚本只确认托盘与后端进程已启动，不代表真实登录或模型 Run 验收。通过 DMG/ZIP 或构建产物目录启动的其他副本须先手动退出，以免占用同一 channel 的单实例锁。
- macOS 与 Windows 默认强制包含官方 Node 26.0.0、可重定位 Python 3.12、生产 Node 依赖、内置 Skill、三个 Connector 和预构建界面。Python 使用 Desktop 自有的 `scripts/package-runtime.mjs` 与 `requirements.txt`，包含 markitdown 0.1.7、pandas、openpyxl、pypdf、reportlab、Pillow，以及数据查询使用的 `psycopg[binary,pool]`、`sqlglot` 等同一套依赖基线；构建时没有 Python 输入即失败，不会生成缺 Python 的精简包。包内不含模型密钥、账号数据、自定义 Skill 或开发配置。LibreOffice、Poppler、Tesseract 可执行程序、FFmpeg 等外部工具不属于此默认依赖包。
- `desktop-config.json` 记录账号地址、源码提交、工作区是否含未提交改动、Node 校验和、Python 版本与依赖基线校验和及构建时间；`runtime-python/packages.json` 记录实际 Python 包版本。工具执行使用宿主传入的包内 PATH / NODE_PATH / Python 配置，已禁用用户 site-packages，并隔离继承的 PYTHONHOME、PYTHONPATH。打包使用当前工作区，包含尚未提交的源代码修改。

验证示例（不注册测试账号、不配置真实模型）：

```sh
npm run test:packaging --workspace agentloop-desktop
node apps/agentloop-desktop/scripts/smoke-package.mjs "apps/agentloop-desktop/release/local-mac-arm64/玄武（本地）.app/Contents/Resources" --probe-account-service
```

构建在裁剪完成后使用隔离解释器检查统一模块清单，并按 requirements 验证实际安装版本、所选 extras 及传递依赖全部位于包内。`pip` 只用于构建，成品主动移除；默认依赖应在发布前备齐。后来安装的自定义 Skill 如需基线以外的依赖，须另行解决依赖交付，不能认为安装包支持任意 Python 包。

烟测将整个 Resources 复制到仓库外的临时目录，移除宿主 Node/Python 搜索路径，并注入错误的宿主 Python 配置。它通过真实 ComputerExecutor 调用随包 python / python3 / node，执行 Python 模块导入、PostgreSQL 二进制驱动加载、SQL 解析、XLSX/PDF/DOCX/PPTX 生成和 markitdown 转换，然后使用独立临时数据启动后端，检查预构建静态资源、账号服务配置、未登录隔离、真实账号服务对无效凭据的拒绝、退出和重启。它不等价于真实账号登录、数据库连接或真实模型 Run 验收。

模型配置使用紧凑的服务连接和模型表单，平台预设包含自定义兼容、OpenAI、DeepSeek、阿里云百炼、硅基流动、Moonshot/Kimi 和智谱。平台身份与 SDK 驱动分别保存；硅基流动上托管的 DeepSeek 模型使用兼容驱动及硅基流动参数，不按模型名切换原厂 SDK。选择平台填入推荐地址和新模型默认协议，已有模型协议会先显式保留，不会静默改写；地址变化仍需重新填写凭据。

常用区集中展示名称、模型 ID、上下文、输出上限、思考和温度；内部标识、协议及 SDK/请求扩展收进高级设置。原生驱动的统一思考参数由 Provider SDK 转换；硅基流动显示“启用思考”，通过兼容调用层发送 `enable_thinking`，具体模型是否支持以平台文档为准。DeepSeek 原生 SDK 的严格工具调用需要 `/beta` 地址。已有思考设置在其他编辑中保持不变，选择新思考档位或开关后替换旧控制。

“测试调用”使用当前草稿及同地址已保存的凭据，按配置的输出上限发起一次基础调用，最长等待 15 秒，不会保存配置或修改版本。测试成功仅代表基础调用通过；工具调用和实际任务需分别验证。测试及保存均遵循账号隔离、CSRF、配置版本和活动任务管理约束。

界面验收：`node apps/agentloop-desktop/tests/fixtures/model-settings-browser-qa.ts`，使用临时数据目录、本机模拟模型服务和无头 Chrome，验证编辑、SDK 请求、凭据、保存、并发编辑及窄窗口布局。


Runtime 状态后端更新：设备 Desktop/Local Runtime/Local Agent 默认磁盘 SQLite；服务端 Runtime Host 默认内核原生 Redis（`AGENTLOOP_RUNTIME_STATE_BACKEND=sqlite|redis`）。Router/身份/业务 SQL 配置保持独立。旧文中 Runtime SQL 部署参数只适用于历史数据迁移。共享工作目录和归档卷必须持久化，Redis 需要 AOF、appendfsync always、noeviction；无故障降级、无启动自动迁移、无自动清理历史。完整接入、迁移与验证见仓库 `docs/RUNTIME-NATIVE-RECORDS-STATUS.md`。

可选 Redis：Desktop 在设备 `.env` 设置 `AGENTLOOP_RUNTIME_STATE_BACKEND=redis`、`AGENTLOOP_RUNTIME_REDIS_URL`、`AGENTLOOP_RUNTIME_REDIS_NAMESPACE` 后重启；设备 base namespace 应唯一，应用继续按账户和 Runtime 隔离。Local Runtime 可通过类型化 `stateConfig(definition)` 传入内核配置，默认仍是磁盘 SQLite；本机配置和 Memory 库独立，执行证据均从统一状态接口读取。切换不自动复制历史，须使用内核离线迁移命令；安装包提供 `agentloop-runtime-state`。
