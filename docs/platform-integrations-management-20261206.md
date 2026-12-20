# 管理端 MCP 登记与联网搜索配置

日期：2026-12-06。

## 功能与实际生效链路

此前管理控制台缺少统一配置来源：Host 启动时从部署文件加载 MCP，搜索依赖环境变量，Agent 设置没有 MCP 选择字段。首期在 multi-runtime 应用边界增加登记、选择、加密持久化和认证下发；后续连接测试增加了复用既有 HTTP 传输的内核诊断导出，未改变普通工具装载或供应商编码器。

1. **MCP 管理** `/admin/mcp`：登记、编辑、停用、删除 HTTP MCP。支持无认证、Bearer、API Key Header、查询参数认证，以及工具信任选项。
2. **Agent 管理** `/admin/agents` → 详情：从登记目录勾选该 Agent 的 MCP。新登记服务不会自动授权；未勾选的服务不会下发到该 Agent 的 Host。
3. **联网搜索** `/admin/search`：配置启用状态、搜索协议、端点和 API Key。API 端点以 POST JSON 和 Bearer Key 调用，复用内核现有博查/通用 JSON 搜索协议；百度/Bing 留空端点时保留内置搜索能力。
4. Router 持久化加密配置，Host 通过自身服务凭据及完整 Agent/Release/存储域绑定读取配置，在 Host 进程进行 MCP 握手、发现和实际工具调用。

高德示例：服务标识 `amap-maps`，服务名称“高德地图”，端点填写 `https://mcp.amap.com/mcp`，选择“URL 查询参数”认证，参数名 `key`，Key 填写独立凭据字段。端点不能包含查询参数或内嵌用户名/密码。此示例未使用真实高德凭据联调。

## 生效与兼容边界

- 部署本次代码需要升级 Router、Web、Host。保存目录/搜索配置、添加 Agent MCP 选择后，重启对应 Host 才加载新连接与目录；保存成功不等于已连通、已加载或已通过真实模型验收。
- 已经由统一配置加载的 MCP/搜索工具，在每次调用前通过 Router 重新核对当前连接指纹。取消选择、停用、删除、换端点或轮换 Key 后，旧工具在外部调用前被拒绝。新配置加载仍需重启。已经发出的请求不会取消。
- 当前方案不实时改写进行中 Run 的工具目录；被撤销的旧工具可能仍出现在该 Run 的已保留投影中，但调用受当前权限限制。指纹不是供应商缓存命中证据，本次不报告缓存收益。
- MCP 与搜索分别保存、分别接管。尚未保存统一 MCP 目录时沿用 `MCP_SERVERS_CONFIG_PATH`；尚未保存统一搜索时沿用 `WEB_SEARCH_*`。统一 MCP 目录保存为 `[]` 明确代表不加载任何 MCP，不回退部署文件。
- 旧 Router 对新 Host 的配置接口返回 404 时，Host 明确记录部署模式；认证失败、服务错误和非法响应不静默回退。旧 Host 不会读取新配置，单独重启旧二进制不构成生效。
- `AgentSettings.mcpServerKeys` 保持可选。旧客户端更新 Skill/存储设置且不带该字段时保留已保存的 MCP 选择；旧 Agent 配置和历史 Run 不需要数据迁移。
- 旧 `/cloud-mcp` 运维文件配置入口保留原协议；它只维护部署文件，不更新本次统一目录。日常配置使用管理导航中的 MCP 管理，避免把文件配置误认为统一目录配置。
- 模块工具与平台工具通过独立 `platformTools` 输入合并，原有不传该字段的嵌入调用保持原行为。模块不得再注册同名 `websearch`/`webfetch` 或相同 MCP 工具；内核重复工具检查会拒绝冲突，不静默覆盖执行器。

## 凭据和部署

- 配置在 SQL 中使用 AES-256-GCM 加密。管理 API、Agent 选择目录和审计只含配置状态或操作计数，不回传真实 Key；Host 调用前权限响应也不包含凭据。
- 空白 Key 只在服务标识、端点及认证方式/参数名均未变化时保留。更换目标需要重新填写，避免旧 Key 被发往新地址。
- 管理 API 复用平台管理员认证；内部接口复用 Host 服务认证，并验证完整部署绑定。Host 只获得为自身 Agent 选择的 MCP；共享搜索配置用于所有 Agent。
- `PLATFORM_INTEGRATION_KEY_PATH` 默认 `./data/private/integrations.key`。单 Router 首次启动生成 32 字节、权限 `0600` 的密钥文件；已有密文时丢失密钥不重新生成，错误密钥在接收流量前拒绝启动。密钥需持久化并独立保护。
- 平台 Compose 的只读根文件系统配置已将密钥路径设为持久卷 `/state/private/integrations.key`。标准/生产 Compose 的默认 `data` 路径已有持久卷。
- 多 Router 必须预先配置相同密钥，不能由不同副本分别生成。Kubernetes 示例使用 `agentloop-integration-key` Secret，包含 32 字节文件 `integrations.key`，以 `0600` 挂载。此模板变化要求部署时提供该 Secret。
- 配置保存使用 revision 和 SQL 比较更新拒绝过期写入。未成功提交的更改不会改变目录或审计。

## 已执行验证

- `npm run typecheck --workspace agentloop-multi-runtime`：通过。
- `npm run test:contracts --workspace agentloop-multi-runtime`：28 项通过，已纳入新集成回归。
- 定向执行 `platform-integrations`、`agent-authorization`、`agent-runtime-factory`、`platform-run-settings`、`prompt-prefix-proxy`：28 项通过。
- 内核 `prefix-cache-contract`、`history-prefix-contract`、`mcp-loader`：41 项通过。覆盖 Chat Completions/Responses 实际 SDK 请求体、Skill 更新和撤权、历史尾部权威及 usage 零值/未知契约。
- Local Runtime `model-settings`：17 项通过，包含保存、重开、两种非 legacy 布局及旧默认值。
- `integration-settings-browser.test.mjs`：通过。使用真实 Router、Web 同源代理、SQL 和 headless Chrome，验证 MCP 登记/编辑、Key 不回填、Agent 勾选、搜索保存/重开、过期写入拒绝、删除和 390px 移动布局。截图已目视检查。

新集成 HTTP 回归启动本地 MCP 和搜索服务：从已认证管理 API 保存，经 Agent 勾选和绑定 Host 读取，完成内核 loader 的 initialize、tools/list、tools/call；核对查询参数 Key、搜索 Bearer Key 和博查 POST 请求体，验证轮换凭据/撤权后不会继续发送旧请求。重开 SQL 验证密文可用和错误密钥拒绝。

真实 Kernel Run 回归验证业务模块自己的工具与平台 MCP/搜索工具同时进入规划目录，Run 成功完成且保持显式稳定前缀布局；使用合成模型，并不等同于真实供应商业务验收。

## 未验证与未执行

未配置实际高德或搜索服务 Key，未执行外部 MCP/搜索连通性验收或真实模型 Run；未验证 PostgreSQL/TiDB 上的新配置并发写入和多 Router 密钥部署。Report Agent、HR Agent、Data Agent 的实际业务流程未运行，本次不宣称其整体兼容验收通过。未修改或重启正在运行的服务，未部署、提交或推送；需发布并重启新版本后再按真实服务验收。

截图位于 `docs/verification/platform-integrations-20261206/`。


## 补充：别名、能力声明与超时

管理登记现已支持示例中的全部字段语义：`displayName`、`key`、HTTP `transport`、`url`、`timeoutMs`、查询参数 `auth`、`trust`、`aliases`、`capabilities`。Key 继续通过独立凭据字段加密保存，Host 下发时还原内核 loader 所需的 `auth` 对象。

表单中别名逐行填写，能力声明填写 JSON 数组，请求超时为 1–3600000 毫秒，留空使用内核默认 30000。能力声明通过内核公开解析器校验，必需 `id` 和 `category`，支持 `label`、`description`、`producesEvidenceKinds`、`sourceKinds`；非法 JSON、重复能力 ID 和未知能力字段明确拒绝，不静默丢弃。

新字段均可选，既有记录无需迁移。旧客户端省略字段时保留原值；显式 `aliases: []`、`capabilities: []` 清空对应声明，`timeoutMs: null` 清除超时覆盖。仅编辑元数据仍保留同目标的已有凭据。元数据变化纳入连接指纹，旧加载需重启后使用新的声明，不冻结旧语义来维持缓存。

补充验证：MCP 管理/HTTP/Kernel Run 和浏览器共 6 项通过，覆盖保存、重开、编辑回显、旧客户端保留、显式清空、源元数据进入规划目录以及移动端表单；内核 MCP loader/两种前缀布局回归 41 项通过，类型检查通过。新增 `mcp-metadata-form.png` 和 `mcp-metadata-mobile.png` 截图并已目视检查。未部署或重启实际服务，未用真实高德 Key 联调。


## 补充：MCP 与搜索的管理端连接测试

- MCP 目录每行新增“测试连接”；登记/编辑表单也可测试当前未保存草稿。搜索页新增实例选择、测试搜索词与“测试搜索”。
- 路径为：管理员认证 → Router 校验 revision、解析草稿/同目标已有凭据 → 选择就绪 Runtime → 携带服务凭据和完整部署绑定调用 Host → 在 Host 执行真实客户端 → 返回脱敏摘要。浏览器不能自定义测试 Host 地址或服务凭据。
- MCP 测试复用内核 HTTP JSON/SSE 会话：initialize → notifications/initialized → tools/list；显示协议、工具数、最多 20 个工具名、耗时和失败阶段。不执行 tools/call；有后续页时明确标记当前页，零工具显示“仍需检查”。支持时尝试 DELETE 关闭测试会话。
- 初始化报错、响应无效、服务端返回客户端不支持的协议版本、认证错误或工具列表无效不会因为 HTTP 200 而显示成功。HTTP tools 客户端支持 2025-11-25、2025-06-18 和 2025-03-26 之间的协商；旧 HTTP+SSE 双端点和 stdio 仍未实现。
- 搜索测试调用 Host 的现有 websearch 工具，发送一条实际查询（count=1），区分成功有结果、请求返回但无可用结果、请求失败。每次使用独立 probe run ID，避免被已有搜索缓存命中；不创建真实 Run。
- 测试不会保存配置、增加配置 revision、写配置审计、启用服务或向现有 Run 注册临时工具。空白 Key 只在目标未变化时复用保存值；端点变更仍须填写新 Key。未保存草稿也须经过同一规范化和凭据规则。
- 结果展示具体服务、Runtime、阶段、时间与耗时，分成功/需检查/失败。修改配置或测试条件后结果失效；请求中修改表单时，延迟返回的旧成功结果不会覆盖修改提示。
- 每个 MCP 请求最多等待 10 秒（更短的配置超时仍生效），搜索请求最多 10 秒，Router 等待 Host 最多 35 秒。测试结果仅证明所选实例当时的连通性，不代表全体实例已应用配置或业务工具执行验收。
- 内部测试接口必须同时具备 Host 服务认证和匹配的部署绑定，不依赖模型刷新。Host 不从探测请求解析进程环境凭据。旧 Host 不支持测试时明确提示升级，不退回 Router 网络代测。

### 影响范围与兼容措施

内核新增公开 `probeMcpServer` 和 `McpConnectionProbe` 导出；已有 MCP 配置、工具名称/schema、默认协议、普通加载的初始化行为和持久化格式保持原契约。初始化/版本检查现已在共同会话层执行，诊断和普通工具加载采用相同的受支持版本协商；普通工具会话的 close 继续保持既有生命周期。Router 管理服务与 Host HTTP 选项均以可选参数扩展，旧嵌入入口可继续工作。管理探测路由先于模型刷新，模型配置问题不会阻止诊断 MCP/搜索。配置验证提取为保存和测试共用函数，未放宽跨目标凭据复用。

### 本轮执行结果

- 内核构建通过；multi-runtime、Local Runtime 和 Desktop 类型检查通过。
- multi-runtime `test:contracts` 32 项通过（包含新增探测 HTTP 链路的 3 项）。
- MCP loader、stable/history prefix 回归 42 项通过，覆盖 JSON/SSE、协议不匹配、RPC 错误、初始化确认失败、无效工具列表及临时会话清理。
- 探测浏览器、原配置浏览器及 prompt proxy 共 10 项通过。探测浏览器实际经过 Web 同源代理 → Router → Host → 本地 MCP/搜索服务，覆盖已保存配置、未保存草稿、失败、空结果、凭据脱敏、编辑失效及在途请求结果失效。桌面/手机截图已检查。
- Local Runtime MCP OAuth、搜索重开及 Desktop MCP/搜索配置回归共 27 项通过，覆盖实际普通 initialize/list/call 及已有账户启动行为。

新截图：`mcp-test-success.png`、`mcp-test-failure.png`、`search-test-success.png`、`search-test-mobile.png`、`mcp-test-mobile.png`。

本轮未发布或重启正在运行的服务，未配置真实高德/搜索 Key；未执行 Report/HR/Data Agent 的实际业务流程、外部服务或真实模型验收。连接测试按钮需部署匹配的新 Router、Web 和 Host 后使用，不宣称当前运行环境已更新。


## 修正：高德返回 2025-03-26 时的版本协商

用户截图提供当前失败证据：管理端测试请求 2025-06-18，高德初始化响应选择 2025-03-26。此前测试将“版本不同”直接视为失败；普通加载也没有采用服务端版本，而是继续在后续请求中使用原请求值。首次丢失协商语义的边界是共同的 HTTP 会话构造，不能只在 UI 消除错误。

依据 MCP [2025-03-26 lifecycle / Version Negotiation](https://modelcontextprotocol.io/specification/2025-03-26/basic/lifecycle) 和 [Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports)：服务端可以返回自身支持的另一个版本，客户端支持时继续使用协商后的版本，否则断开。本实现的 HTTP tools 版本集合明确为 2025-06-18、2025-03-26，并不宣称支持所有协议修订或所有可选能力。

修正措施：

- 内核 `createHttpMcpSession` 统一校验初始化 RPC、错误、响应 ID 与 protocolVersion，并采用服务端返回的已支持版本。初始化确认、tools/list、tools/call 和测试会话 DELETE 请求头使用同一协商版本；不重新握手或盲目多版本重试。
- `probeMcpServer` 只观测共同会话过程的阶段/版本。版本不同时显示“已协商协议”，不能让测试与实际运行用两套判断。
- 导出只读 `MCP_HTTP_PROTOCOL_VERSIONS`；管理快照提供可选版本目录，表单新增协议版本选择（默认自动协商，或优先请求某个支持版本）。字段仍为可选 `protocolVersion`，测试、保存、重开、Agent 选择后下发及工具装载均透传。显式 null 清除覆盖；旧客户端省略时保留已保存值。
- 默认首选仍是 2025-06-18，既有无字段配置自动获得兼容协商。明确配置/响应为 2024-11-05、未知未来版本或缺失/非法响应的连接现会拒绝，而不是继续发送错误版本。旧 HTTP+SSE、stdio 和未知修订应另行实现，不能靠文本覆盖伪装兼容。

兼容影响：共同 loader 被 Cloud、Local Runtime 和 Desktop 消费，普通加载对非法握手的宽容行为收紧；配置 schema、工具名称、输入输出和鉴权规则保持原契约。原先指定未知协议值的部署须切换到已支持版本或等待实现该传输；新 UI 限制到已支持集合。Report/HR/Data Agent 的实际独立业务流程未执行，不宣称整体兼容通过。

本轮验证：内核构建和 multi-runtime/Local Runtime/Desktop 类型检查通过；HTTP JSON/SSE 双协议格式下，覆盖两种请求版本、两种服务端版本的协商、会话 ID 保留及实际工具调用请求头；未知/无效响应不进入正常操作。MCP loader 与前缀契约回归 43 项通过，消费方 MCP OAuth/重开/搜索/代理及平台工具路径 58 项通过，管理表单与测试的浏览器回归 2 项通过。平台 `test:contracts` 通过。通过本地 HTTP MCP 重现 2025-06-18 → 2025-03-26，并验证普通装载和调用；截图 `mcp-negotiated-success.png` 已检查。

未访问真实高德 Key、未部署/重启截图中的 general-01，未重跑其真实服务。本地修复通过不代表该在线实例已更新；需部署包含此内核的新 Host（以及协议表单所需的新 Router/Web）后重新测试。自动协商本身不要求手动修改原高德配置。

## 增补：支持 MCP 协议 2025-11-25

HTTP MCP 客户端新增支持 `2025-11-25`。版本协商、已保存的优先版本配置、管理端可选版本目录及 Host 下发共用同一版本集合；默认请求版本仍为 `2025-06-18`，也可将 `2025-11-25` 设为优先版本。旧配置不需迁移。

验证：内核 MCP loader 回归 7/7、multi-runtime 平台集成 7/7、MCP 连接探测 3/3 通过。覆盖 JSON/SSE 握手与后续调用、版本配置保存和 Host 下发，以及管理端探测。未连接宝武真实网关，也未部署或重启现有 Host。

## 增补：MCP 静态与用户属性请求头

多 Runtime MCP 登记支持附加请求头。管理员可录入静态值，或选择当前 Run 用户的 `用户编号`、`用户 ID`、`登录邮箱`。`X-XAgent-Employee-No` 应绑定 `用户编号`；不需要 `X-EY-User-Token`。认证仍使用独立的应用 Bearer 配置，动态用户值不会写进 Agent 配置、工具参数、事件或 Run 结果。

编号存放于账号服务拥有的 `ac_user_attributes`，管理员创建/编辑账号时维护，用户资料页只显示。账号属性通过受信内部接口在每次 MCP 调用前读取，不缓存到 Host。用户编号限 120 个可见 ASCII 字符、无空格；前导零保留。属性为空时调用在发出 MCP 请求前失败，并指明缺少哪个属性。

动态请求头使用已授权的 Run dispatch envelope 解析租户和用户，校验 Runtime、Release、Agent、存储域及 assignment 绑定；不会信任模型输入或工具参数中的身份。MCP 连接按用户、Run 和动态请求头隔离，因此员工身份不会跨用户或 Run 复用。静态请求头继续使用共享连接。Host 不声明动态请求头能力时，Router 拒绝下发该配置并要求先升级 Host。账号迁移另增可选用户属性表；旧账号和旧 MCP 配置无需迁移。

影响范围：账号服务用户管理、账号迁移、identity 响应投影、multi-runtime 用户管理页面、MCP 管理配置、Router 到账号服务属性读取及 Host MCP 会话生命周期。验证覆盖内核并发不同 Run 的 HTTP 请求头、身份/属性缺失失败、伪造用户拒绝；multi-runtime 平台集成、账号服务和用户管理回归；管理端 MCP 表单静态/动态值往返。未连接宝武生产 MCP，尚未以真实 Run 完成问数验收。
