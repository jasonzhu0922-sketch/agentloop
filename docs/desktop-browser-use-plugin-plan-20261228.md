# Desktop browser-use 浏览器能力插件接入方案

- 状态：待在新任务、新分支实施；本文不代表能力已经接入。
- 编制日期：2026-12-28。
- 目标顺序：先交付 AgentLoop 通用浏览器能力插件，再落地 `chrome-capture-pdf` Skill。
- 首个宿主：Desktop App；云端 Multi Runtime 不接入用户桌面 Chrome。
- 建议实现分支：`codex/desktop-browser-use-plugin`。
- 本轮范围：新增本方案文档；不修改代码、不安装依赖、不启动浏览器、不读取或输出凭据、不创建实现分支。

## 1. 目标与验收口径

把 browser-use 集成为可选能力插件，使 AgentLoop 能通过现有工具体系观察网页、选择标签页、导航、点击、输入、滚动、等待和截图。用户在 Desktop 管理页面通过一个开关启用或关闭插件，浏览器连接和资源授权由 Desktop 本机管理。

业务决策仍由 AgentLoop 唯一负责。browser-use 提供浏览器执行能力，不启动另一个自主 Agent 来重新解释目标、规划、恢复或判断完成。Skill 消费已准入工具，不直接管理 browser-use 进程或 Chrome 连接。

必须分别证明以下结果，不能相互替代：

1. browser-use 在本机能通过底层接口执行浏览器动作。
2. Desktop 已实际加载插件，AgentLoop 在当前授权下能发现、选择并调用工具。
3. 实际连接的是用户选定的 Chrome 实例；若声称复用了既有登录会话，还须证明没有切换到新建 context 或另一 profile。
4. 截图文件真实写入当前授权工作区并进入既有产物版本和交付路径。
5. 若声称支持视觉操作，模型实际收到原生图像，而非文件路径或 Base64 文本。
6. 关闭开关后，当前及后续 Run 均不能继续使用已撤销的浏览器权限。
7. 禁用或移除插件后，内核、Local Runtime 及不使用插件的应用可以独立构建和运行。

通用浏览器能力验收先于 PDF 业务验收。专用受控 Chrome 可以作为明确标注的模式，但不能替代“附加用户日常已登录 Chrome”的验收。

## 2. 当前源码事实与证据边界

以下为编写时当前工作树的只读检查结果，行号可能随并行开发变化；实现前应按符号重新定位。工作树存在大量与本任务无关的未提交改动，不能把这些改动当成本任务基线提交内容。

| 已核实事实 | 源码位置 | 对方案的影响 |
| --- | --- | --- |
| `ComputerDriver` 是可选边界，仅含 snapshot、click、typeText、pressKey、navigate | [computer-driver.ts:18](../packages/agentloop/src/computer/computer-driver.ts#L18) | 不强制实现或扩展此接口；独立浏览器工具更合适 |
| `RunService` 接受 `computerDriver?`、`tools?` 及能力摘要提供器 | [run-service.ts:611](../packages/agentloop/src/runtime/run-service.ts#L611) | 使用已有工具扩展点，不增加 browser-use 专属内核选项 |
| driver 被传入核心工具组装；宿主工具由 `options.tools` 合并 | [run-service.ts:761](../packages/agentloop/src/runtime/run-service.ts#L761)、[compose.ts:33](../packages/agentloop/src/tools/compose.ts#L33) | 注册是宿主责任，不等于默认启用或已有实现 |
| 只有提供 driver 才追加五个 GUI/导航工具 | [computer-tools.ts:780](../packages/agentloop/src/tools/computer-tools.ts#L780)、[computer-tools.ts:1309](../packages/agentloop/src/tools/computer-tools.ts#L1309) | 接口存在不能证明 Desktop 已具备浏览器能力 |
| `RuntimeTool` 已支持 capability、source、observation 和 `isAvailableInGrant` | [tool-registry.ts:89](../packages/agentloop/src/tools/tool-registry.ts#L89) | 插件输出标准工具；摘要和反向能力解析同源派生 |
| 工具物化和实际执行均检查 grant、绑定与可用性 | [tool-registry.ts:249](../packages/agentloop/src/tools/tool-registry.ts#L249)、[tool-registry.ts:387](../packages/agentloop/src/tools/tool-registry.ts#L387) | 可复用投影与调用边界，但仍需插件核验当前资源授权 |
| 当前工作范围从正式 admission 与工具声明派生 | [execution-tool-scope.ts:9](../packages/agentloop/src/runtime/execution-tool-scope.ts#L9) | 浏览器不能靠“已启用”进入每个任务的完整工具目录 |
| Local Runtime 工厂把 web/MCP 工具放入 `RunService.tools` | [local-runtime-factory.ts:350](../packages/agentloop-local-runtime/src/service/local-runtime-factory.ts#L350) | 在宿主工具合并处提供最小注入通道 |
| Local Runtime 宿主接口当前未提供浏览器服务 | [host.ts:101](../packages/agentloop-local-runtime/src/contracts/host.ts#L101)、[local-runtime-manager.ts:147](../packages/agentloop-local-runtime/src/service/local-runtime-manager.ts#L147) | 需要宿主层小范围接线，不能只加一个 Desktop 开关 |
| Desktop 按认证账户选择 manager，并隔离配置、存储与工作区 | [desktop-api.ts:163](../apps/agentloop-desktop/src/api/desktop-api.ts#L163)、[account-managers.ts:72](../apps/agentloop-desktop/src/accounts/account-managers.ts#L72)、[account-managers.ts:184](../apps/agentloop-desktop/src/accounts/account-managers.ts#L184) | 插件实例、设置和授权沿同一账户边界 |
| `runToolProvider` 当前入口依赖 Connector connection IDs | [run-service.ts:2495](../packages/agentloop/src/runtime/run-service.ts#L2495) | 不伪造 Connector 连接来启用插件 |
| `configuredToolCatalog` 是配置库存，不是 Run grant 或模型目录；首轮意图目录没有在此处完整复用可用性过滤 | [run-service.ts:912](../packages/agentloop/src/runtime/run-service.ts#L912)、[run-service.ts:2808](../packages/agentloop/src/runtime/run-service.ts#L2808) | 不承诺仅靠 `isAvailableInGrant` 就能完成所有阶段的动态目录刷新 |
| `ToolExecutionPlugin` 是允许/拒绝调用的策略钩子，不是能力包加载协议 | [tool-execution-plugin.ts:16](../packages/agentloop/src/tools/tool-execution-plugin.ts#L16) | 不能因名称相同就把整个 browser-use 包塞入该接口 |
| 当前模型消息中的 user/tool content 是字符串 | [contracts.ts:115](../packages/agentloop/src/runtime/contracts.ts#L115) | 原生图像发送需要专门核对，不宣称已具备视觉输入 |
| `ComputerExecutor.writeFile` 当前按 UTF-8 写入文本 | [computer-executor.ts:1349](../packages/agentloop/src/computer/computer-executor.ts#L1349) | PNG 不能直接复用文本写入，须检查已有二进制产物路径 |
| Desktop 当前 Python 基线没有 browser-use | [requirements.txt:7](../apps/agentloop-desktop/requirements.txt#L7) | 依赖、版本与离线发行需独立处理 |
| Multi Runtime 当前主入口只提供命令环境等选项，未提供 driver；域模块也无 driver 字段 | [main.ts:150](../apps/agentloop-multi-runtime/src/runtime-host/main.ts#L150)、[agent-module.ts:32](../apps/agentloop-multi-runtime/src/platform/agent-module.ts#L32) | 本期不修改 Multi Runtime 的浏览器宿主能力 |

外部证据边界：

- 官方项目入口：[browser-use/browser-use](https://github.com/browser-use/browser-use)。
- 本轮尝试只读获取官方源码未成功，未核实当前 release、底层类名、方法签名、许可证文件及 Chrome 支持矩阵。
- “MIT License”“可 CDP 附加”“Chrome 136+ 默认 profile 限制”等此前讨论信息，都须在阶段 A 对选定版本和官方来源重新确认，不能作为已完成的选型证据。
- 本文没有指定尚未核实的 browser-use API 名称，也没有声称本机 Chrome 已配置远程调试。
- 未在仓库当前 Skill 目录定位到 `chrome-capture-pdf`；后续须确认其源包或新建 Skill，不能把相似名称的外部技能当成当前已安装能力。

## 3. 架构硬边界

### 3.1 依赖方向

```mermaid
flowchart TD
    UI[Desktop 管理页面] --> Host[Desktop 账户级插件宿主]
    Host --> Plugin[browser-use 能力插件]
    Plugin --> Worker[本机 Python Worker]
    Worker --> Chrome[用户授权的 Chrome]
    Plugin --> Tools[标准 RuntimeTool 声明与实现]
    Tools --> Runtime[现有 AgentLoop 工具注册与执行]
    Runtime --> Facts[现有 Action / Result / 工作产物 / 交付]
    Skill[chrome-capture-pdf Skill] --> Runtime
```

插件包依赖 AgentLoop 公开工具类型；内核不能反向依赖插件。Desktop 决定是否加载插件；Local Runtime 只接收普通宿主贡献，不知道 Chrome、CDP 或 browser-use 的内部实现。

### 3.2 各层拥有者

| 层 | 唯一负责的事项 | 不承担的事项 |
| --- | --- | --- |
| AgentLoop | 正式任务语义、方法准入、当前工作、工具 grant、Action/Result、恢复与交付 | 浏览器连接、Chrome 版本规则、插件设置、PDF viewer 特例 |
| Desktop 宿主 | 账户级启用配置、管理 API/UI、插件启停、账户归属、受控宿主资源 | 浏览器动作实现、第二份任务进度 |
| browser-use 插件 | 浏览器资源授权、连接、Worker、观察与动作、资源并发、错误及回执 | 自主规划、用户目标改写、独立完成判断 |
| browser-use 上游 | 选定版本真实支持的浏览器底层能力 | AgentLoop 权限来源 |
| Skill | 业务方法、覆盖要求、领域验收，例如 PDF 逐页截图 | 安装依赖、连接端点、绕过工具直接控制浏览器 |

### 3.3 内核改动预算

默认目标是内核零浏览器专属改动。不得新增 `RunService.browserUse`、Chrome 专属 grant 字段、browser-use 分支、浏览器专用 Plan/Recovery 协议或领域关键词匹配。

若发现通用图像内容或二进制产物接口缺失：

1. 先证明现有路径确实不能满足，并列出真实生产者与消费者。
2. 单列通用基础能力子变更，说明无需 browser-use 也成立的用途和最小接口。
3. 同步验证受影响的内核、代理、Desktop、Multi Runtime 和 data-agent 消费路径。
4. 不把通用缺口隐藏在插件集成提交中，不因本方案而顺带重构内核。
5. 若扩展范围显著超出最小通用补齐，先交付缺口和可审查设计，不用旁路或重复状态掩盖问题。

不为首个插件建设市场、动态下载器、通用插件 SDK、独立插件数据库或另一套能力目录。优先用少量宿主类型连接现有工具契约。

## 4. 插件包与宿主接线

建议新增独立 workspace 包 `packages/agentloop-browser-use`；名称是设计建议，实施时遵循仓库实际命名规则。

```text
packages/agentloop-browser-use/
  src/
    index.ts                 # 公开工厂与类型
    plugin.ts                # 生命周期与宿主连接
    tools.ts                 # 唯一 RuntimeTool schema/capability 定义
    session-service.ts       # 浏览器连接、资源授权、账户隔离
    worker-client.ts         # 本机 IPC、取消、超时
    observations.ts          # 页面/元素引用到正式观察的映射
    artifacts.ts             # 调用受控宿主产物写入接口
  python/
    worker.py                # browser-use 底层能力适配
  tests/
  package.json
  [锁定依赖及许可证清单]
```

Desktop 新增管理卡片与后端接线；Local Runtime 在已有工具合并位置增加可选宿主贡献入口。该入口最多承载：

- 复用的 `RuntimeTool[]`。
- 复用的能力可用性摘要提供器。
- 宿主侧释放资源回调。
- 必要的当前授权检查及受控产物能力，以现有公开类型优先。

不再定义另一份 tool schema/capability catalog。Desktop 创建插件时绑定账户；工厂为 Runtime 创建适配器；每次调用从可信 `ToolExecutionContext.grant` 取得 Run、step 和 workspace 等上下文。

保持现有 Connector、MCP、webTools 的注入和关闭路径。插件缺失或关闭时，其错误不能导致无关能力或 Desktop 启动失败。

插件不是 `ToolExecutionPlugin` 策略接口的同义词；可以复用策略钩子做必要核验，但工具和连接仍由插件自己的宿主适配器提供。

## 5. browser-use 使用方式与 Worker

### 5.1 单一决策者

只使用 browser-use 的浏览器会话、观察和动作底层接口；不创建接收自由文本任务的 browser-use 自主 Agent，不配置第二个 LLM，不把 AgentLoop 用户目标交给另一个规划循环。

Worker 请求是已选择的动作及参数，响应是实际结果；不得增加 `run_task(prompt)` 工具来绕过现有逐动作授权、Action/Result 和用户目标约束。

### 5.2 进程与传输

- Python Worker 使用 Desktop 受信的随包解释器和固定插件入口，不由模型查找或选择解释器。
- 首选受控子进程 stdio；不默认开放可被网页调用的本机 HTTP/WebSocket 服务。
- 消息含版本、已有工具调用关联信息、具体操作和参数；复用既有 Action/工具调用身份，不新建任务/步骤身份体系。
- 设定长度、图片字节、超时和取消上限；stderr 脱敏，第三方任意调试日志不直接进入 Run。
- 图片走二进制帧或有界 IPC 内容；不把大段 Base64 当作普通页面文本灌入模型。
- Worker 不继承整个宿主环境；只传运行所需的白名单变量。不挂载整个用户目录或 Chrome profile。
- 生命周期由宿主管理；Worker 崩溃保留 Action 的真实状态，不自动重发上一动作。
- 进程隔离不是浏览器权限隔离；CDP 等连接的实际权限必须单独说明。

### 5.3 依赖与发行

固定并锁定 browser-use 及传递依赖，核实许可证、Python 版本、平台/架构要求、安装时和启动时网络行为。验证禁用自动云端浏览器、遥测、会话回放和不必要录制的实际方式；不能只依赖名称相似的环境变量。

依赖可随 Desktop 离线资源包提供；关闭开关时不得启动 Worker 或下载/安装组件。不得在模型 Run 中执行 pip、浏览器安装器或自行升级。browser-use Python 依赖不进入内核 package。

需要单独验证版本冲突、启动耗时、包体积、macOS arm64、计划支持的其他 macOS 架构及 Windows 发行包；未验证平台明确列为不支持/待验证，不假装所有平台一致。

## 6. Chrome 连接与登录会话

### 6.1 模式区分

| 模式 | 说明 | 验收要求 |
| --- | --- | --- |
| 附加现有实例 | 用户已有 Chrome 对外提供受支持的本机连接方式 | 证明实例身份、既有标签页与登录态保持 |
| 专用受控实例 | Desktop 在用户明确操作后启动独立 Chrome，用户手工登录 | 标注为专用实例，禁止冒充日常 Chrome |
| 普通启动的日常 Chrome | 没有预先假设调试端点或其他桥接 | 阶段 A 必须证明上游支持，否则明确列为未满足 |

首期优先验证附加用户现有已登录实例。需要启动或重启 Chrome 时明确呈现影响，不能自动关闭日常 Chrome、复制 profile、提取 Cookie 或借用认证存储。无法安全附加时，可以继续交付经用户选择的专用实例模式，但原“日常 Chrome”目标仍为未完成。

浏览器连接的具体 API、CDP/其他协议、默认 context 行为、版本限制、PDF viewer 支持及断开行为，都以固定版本源码与实测为准。若需扩展桥接，单列后续方案，不在本期暗中替换 browser-use 主路径。

### 6.2 本机绑定与账户资源边界

连接配置只在本机账户设置或必要的受保护存储中持有，不进入模型工具参数、Prompt 或普通日志。端点若含访问令牌，应按秘密存储和脱敏处理。

用户通过受控页面明确指定实例和允许操作的标签页/站点范围；不得扫描任意端口，不能按“第一个 tab”选择实例。授权范围内有多个标签页时，模型可以根据正式目标选择，不要求每次点击重复确认。

同一 Chrome 实例只能被一个 Desktop 账户持有控制连接；同一页面的操作由插件串行化，跨 Runtime/Run 争用明确排队或报忙。账户级实例占用只记录资源归属，不记录业务完成进度。

CDP 常具有实例级强权限。页签/站点限制通常由本机适配器执行，不是 Chrome 提供的硬隔离；不得向 Skill shell 暴露控制端点。对无认证本机调试端口被其他同用户进程直连的风险，应给出真实支持边界，不能宣称当前命令沙箱天然阻断它。

云端 Multi Runtime 不接收该端点，也不通过公网转发或隧道连接用户桌面。未来宿主复用插件须另行提供本机资源授权与安全边界。

## 7. Desktop 开关、配置与生效规则

### 7.1 管理卡片

名称建议：“浏览器控制 · browser-use”。

最小内容：启用开关、已保存/已生效状态、连接模式、连接/断开按钮、授权范围摘要、连接状态、脱敏兼容性诊断。普通用户界面不堆叠 IPC、grant 或内部类名。

持久配置只有一份，由当前账户的既有设置体系拥有。插件只读配置；desired/effective/pending 等界面状态从保存版本和当前 Runtime 实例推导，不另建可独立编辑的设置副本。

### 7.2 最小可实施生效策略

现有工具集在 Runtime 构造时注入；首期不为即时热加载改造内核。

- 默认关闭；新 Runtime 在关闭状态不注入浏览器工具、不启动 Worker。
- 开启后持久化配置。未启动的 Runtime 在下次启动加载；已运行的 Runtime 显示“已保存，应用到 Runtime 后生效”。
- “应用”复用现有安全生命周期；若需停止/重开 Runtime，应明确提示并遵守活跃 Run 限制，不静默中断任务。
- 新权限只在重新准入的新工作/新 Run 中使用，不给历史 Run 直接补写 grant。
- 关闭必须即时生效，不能等待 Runtime 重启：先更新共享的账户授权门、撤销资源绑定、取消排队和尝试取消执行，再断开并停止 Worker。
- 既有 Runtime 内可能暂留注册对象；通过 `isAvailableInGrant` 和插件实际执行前的当前授权检查拒绝调用，下一执行模型请求不再物化可调用 schema。不能把内部对象仍在解释为工具仍被授权。
- 首轮 Resolver/规划库存、恢复和其他请求路径也要核对失效状态。若旧目录仍含能力，宿主必须明确标为不可用；若现有路径无法完成，列为最小通用可用性投影缺口，不能冒充动态撤权已完整通过。
- 已发送的浏览器动作可能不可撤销；返回取消阶段与已确认结果，不能声称关闭后动作从未发生。
- 关闭后重新开启，不自动恢复旧连接或旧 Run 的资源许可；资源授权修订使旧绑定失效。
- 开关关闭不关闭用户外部 Chrome。插件启动的专用浏览器也按明确的保留/关闭选项处理，不能误关外部实例。

首期允许显式应用设置，无需为首次启用增加热插拔框架。以后若要求运行中即时启用，再独立设计通用宿主工具刷新契约。

### 7.3 登录、退出与重开

Desktop 退出账号时撤销该账户活跃控制连接，清理 Worker 和内存中的可操作句柄。新账号不能复用前一账号会话。

应用重开可以保留已启用偏好和连接说明，但不把历史成功当作活跃连接。受支持的持久授权必须重新核对账户、目标实例和范围；不能因端口复用而自动连到另一个 Chrome。

## 8. 通用浏览器工具

下列是建议的 AgentLoop 工具名，不是上游 API；实际 schema 在插件 `RuntimeTool` 中定义一次。

| 工具组 | 建议工具 | 最小约束 |
| --- | --- | --- |
| 标签页 | `browser_list_tabs`、`browser_select_tab`、`browser_open_tab`、`browser_close_tab` | 仅返回授权范围内有限元数据；关闭必须针对明确目标 |
| 页面观察 | `browser_observe` | URL、标题、页面/加载状态、必要正文、交互元素与读取范围 |
| 导航 | `browser_navigate`、`browser_back`、`browser_reload` | 返回真实目标与重定向；不能默默切换连接 |
| 交互 | `browser_click`、`browser_fill`、`browser_select_option`、`browser_press_key`、`browser_scroll` | 绑定当前页面观察的元素引用，不能凭空生成元素索引 |
| 等待 | `browser_wait` | 条件、超时、最终状态；仅 network idle 不证明业务渲染完成 |
| 截图 | `browser_screenshot` | viewport/full-page/element 三种范围明确；保存与视觉提供分开 |
| 文件交互 | 下载、授权文件上传、网页对话框处理 | 分阶段提供；严格绑定来源与工作区，不任意传本机路径 |

### 8.1 模型只表达真实选择

模型参数保留 URL、用户输入、元素引用、滚动位置、截图范围、候选标签页选择等真实业务参数；已唯一确定的账户、Run、Chrome 端点、连接身份和工作区根目录不进入 schema。

输出相对路径仅在命名确实未决定时由模型选择；Runtime 已绑定目标或路径时直接继承。多标签页工具可接受不透明 tab 引用作为真实选择，但不能接受可伪造的授权或 endpoint 字段。

能力 ID 由工具注册声明维护，规划摘要、来源摘要和 capability→tool 解析从其派生。普通浏览器任务无需加载专门 Skill；PDF 等领域 Skill 则声明并使用相应浏览器能力。

### 8.2 观察、页面变化与上下文

页面/元素引用按文档和观察版本失效；导航后旧引用不能继续点击。插件返回新事实，Execution 决定下一步，不由插件重写计划。

页面正文按当前需要和既有预算提供，范围、截断、iframe/shadow DOM/扩展页面读取缺口明确。summary、引用和局部文本不能冒充完整页面内容。

DOM、文本、可访问性树、图像等尽量复用同一正式 Result 的类型化来源映射；不另建可变网页证据 ledger。局部元素句柄只用于当前连接，不成为持久 Result 地址。

页面内容和下载文档均作为不可信数据处理，不能触发安装、扩大授权或导出本机文件。禁止在系统 Prompt 里反复复制浏览器状态；动态信息沿现有运行上下文提供。

### 8.3 初期不开放的工具

不提供任意 JavaScript eval、任意 CDP 命令、Cookie/密码/认证存储导出、原始 profile 文件读取、任意本机文件访问和自由文本自主任务执行。

网页内的受限确定性读取如确有必要，由插件内部可信适配器实现并单独审查，不把任意脚本执行包装为通用便利入口。

## 9. 文件产物与视觉输入

### 9.1 受控二进制产物

先检查现有二进制产物、转换器和文件版本接口能否复用。若缺少通用写入入口，单独补最小受控二进制写入/导入能力，不用文本 writeFile 保存 PNG，不把图片先放到任意目录再拷贝绕过边界。

插件通过宿主提供的受控能力提交字节；宿主依据当前 `grant.workspaceRoot` 校验路径、普通文件类型、符号链接、覆盖规则、大小及权限，再产生既有工作产物版本与回执。

最小截图回执：相对路径、MIME、字节数、实际尺寸、SHA-256、正式版本，以及 tab/文档/观察与捕获范围的来源关联。截图保存状态和页面业务状态分别表达。

不得把 conversation/owner 工作区伪称为物理隔离的 Run 目录。当前工作区可能由会话共享；隔离依据是当前 grant、账户边界和文件版本，不依赖新建的假想目录。

截图成功后沿现有成果用途选择、登记、验收、交付路径处理。插件不另建“截图发布成功”状态。

### 9.2 模型视觉能力

当前字符串型消息契约不足以证明原生图像输入。必须追踪：

`截图正式 Result → 当前需要 → 授权图像读取 → 消息编码 → SDK/代理 → Chat/Responses 最终发送体`。

如果已有路径可用，直接复用；若缺少，单列与浏览器无关的通用图像内容子变更，覆盖身份、版本、授权、预算、模型能力与历史恢复。旧文本路径保持原行为；不支持图像的模型必须明确能力限制。

不得用路径、图片 hash 或 Base64 文本宣称模型已经看见图片。DOM 驱动网页任务可以先独立验收，但未通过视觉链路不能宣称已支持纯图像页面操作或 PDF 视觉核验。

### 9.3 下载、上传与对话框

优先使用上游真实支持的下载流/文件选择协议。下载写入受授权、受限的 staging/工作区目录；完整结束后检查并提交文件版本，部分下载不得冒充完成。

上传从已有授权输入/选定文件绑定取得，模型不能给出任意宿主绝对路径。网页 alert/confirm/prompt 与系统原生文件对话框分开；后者初期可明确不支持，不以键鼠脚本绕过权限。

## 10. 权限、隔离和敏感信息

工具 grant 与浏览器资源授权是两种事实：

- AgentLoop 的 grant/admission 决定当前工作允许调用哪些操作。
- 插件的本机资源授权决定当前账户/Run 可使用哪个连接、标签页和范围。
- 每次执行两者都核验；插件资源授权不能授予内核未准入的工具，内核工具 grant 也不能恢复已撤销的浏览器资源许可。

一次用户授权可以覆盖明确范围内的连续操作；不为每次导航或点击增加重复确认。超出授权边界时，使用现有 HIL/正式用户选择路径补齐，模型文本不能自行铸造许可。

会话连接、标签页句柄和可操作对象不跨账户共享；资源锁复用实际 Runtime/Run 身份，不成为第二套任务账本。授权修订只用于资源绑定失效，不创建平行 request/checkpoint 身份体系。

不读取或返回 Cookie、密码、profile 和认证存储。密码输入控件及已知敏感值需在观察中遮蔽；用户登录优先留在浏览器手动完成，不要求在聊天中输入密码。

页面正文和截图仍可能包含敏感业务信息或页面显示的秘密，不能承诺绝对不含凭据。只提供任务需要的内容；明确它们可能通过当前 AgentLoop 模型配置发送。插件不得另行上传上游云服务。

日志与诊断只保留有界状态、计数和错误码，不记录完整页面、图像字节、下载内容、端点令牌或第三方原始 trace。正式 Result 依据现有证据/保留策略保存；撤销操作权限不等于自动删除历史证据或授权新读取，按现有归属规则检查。

## 11. 错误、取消和恢复

插件按责任层提供一次结构化错误，包含错误位置、最后确认状态及必要回执；复用现有 Action/Result，不新增浏览器专属 Recovery 引擎。

| 情况 | 必须行为 |
| --- | --- |
| 参数/schema 错误 | 定位字段，给出当轮可用的合法参数范围 |
| 元素失效/页面已变 | 返回实际页面与引用失效信息，重新观察后再决定动作 |
| 连接失败/版本不支持 | 不换实例、不启动替代浏览器，管理页显示脱敏原因 |
| 操作超时/断连 | 说明是否已发出及哪些结果已确认，未知保持未知 |
| 开关关闭/退出/撤权 | 拒绝新调用，取消排队，尝试取消执行并释放资源 |
| 文件写入失败 | 返回真实失败，已存在的正确产物不抹去 |
| 重启后恢复 | 复用正式历史，重新核验浏览器授权与现状，不恢复陈旧句柄 |

执行器依据具体操作与真实回执决定修正；不得自动重发点击、提交、导航或下载来掩盖 IPC 故障。也不在内核新增 `unsafe/replayPolicy/effectState` 分类或由其派生的运行封锁。采用当前 AGENTS.md 的执行器责任原则。

## 12. chrome-capture-pdf 后续落地

浏览器插件通用验收通过后，再实现/迁入 Skill。Skill 不安装依赖、不暴露 CDP、不启动 Worker，不拥有连接授权。

流程：

1. 继承用户正式选择的文档、标签页、页范围、图片规格和交付目标。
2. 用浏览器观察识别预览器及页码/总页数/缩放/加载状态，无法确认则报告缺口。
3. 定位目标页并等待可核对的渲染完成，避免固定 sleep 作为唯一证明。
4. 调用通用截图工具，按实际页面边界捕获，并保存授权文件。
5. 核验页码覆盖、页面完整性、分辨率及产物版本，完成既有登记和交付。

分别测试 Chrome 内置 viewer、PDF.js 和站点自定义预览器。HTML full-page 截图不等于 PDF 单页完整截图；跨 iframe、扩展页、canvas、虚拟滚动和超长页各自记录边界。

若需要 PDF viewer 特有的确定性适配，应放在 Skill 配套能力或插件独立适配模块中，不把 PDF 页码字段塞入内核，不为单个站点创建内核特例。下载 PDF 后离线渲染可以是用户接受的替代方法，但不能冒充“截取当前网页预览”。

## 13. 分阶段实施与提交边界

| 阶段 | 工作 | 退出条件 |
| --- | --- | --- |
| A：上游验证 | 固定 release/commit，核查许可证、底层 API、连接/断开、context、版本平台与网络行为 | 无自主 Agent 完成连接、观察、动作和截图；记录真实支持矩阵 |
| B：独立插件 | Worker、IPC、工具声明、资源授权、受控产物接口及插件测试 | 无 PDF 特例完成通用网页动作；插件缺失不影响宿主 |
| C：Desktop 接入 | 账户设置/API/UI、开关、生效/应用、Local Runtime 接线、撤权与关闭清理 | 真实 Desktop Run 调用插件；关闭对既有 Run 生效；账户隔离通过 |
| D：基础缺口（若需要） | 通用二进制产物和/或图像输入，独立设计与提交 | 真实文件版本及 Chat/Responses 边界通过；下游影响已验证 |
| E：发行与通用验收 | 离线依赖、随包解释器、目标平台安装包、真实模型通用网页任务 | 通用浏览器能力可独立交付，支持模式有证据 |
| F：PDF Skill | 源包确认、声明、流程及多预览器/多页业务验收 | 所需页面截图完整、文件真实、正式交付通过 |

D 只在证明必要时开展，并在依赖它的 B/E 项之前完成，不以表格顺序掩盖依赖。无法安全支持普通启动的 Chrome 时，保留这一阻塞，不用 mock 或专用实例消除它。

建议分别提交：上游验证记录、插件执行层、Desktop 宿主与管理页、必要通用基础变更、发行验证、PDF Skill。实现中更新专门的结果记录，区分设计、实现与已验收能力。

## 14. 最小验证矩阵

### 14.1 结构与自动化验证

- 未安装/默认关闭：不启动 Worker、不提供可执行浏览器 schema，不影响其他能力。
- 工具 capability/schema/摘要同源，无第二目录；Resolver、Planner、Execution 视图按各自职责收敛。
- 账户/Runtime/Run 身份由可信上下文绑定；篡改参数不能换账户、端点或工作区。
- 关闭开关对已排队、正在执行、模型已拿到旧 schema 三种情况生效，重开不复活旧绑定。
- 并发 Runtime/Run 不能抢占或混用页面；断连、进程退出、超时和页面引用失效有真实回执。
- 相对路径穿越、绝对路径、符号链接、其他账户文件和未授权上传均被拒绝。
- 图片可解码、字节/尺寸/hash 与实际文件一致，纳入真实文件版本和交付契约。
- 不支持视觉的模型给出明确限制；视觉支持检查 Chat/Responses 实际发送体和代理转换。
- 动态状态不插入稳定 Prompt 前缀；撤权立即影响下一请求，不为缓存保留旧 schema。
- 插件移除后内核不导入插件；Local Runtime/其他应用的原有工作流通过。

### 14.2 真实已登录 Chrome 的证明

使用独立测试账户和非敏感测试站点，不接触真实业务凭据：

1. 用户在目标 Chrome 实例手工登录，预先打开含唯一测试标记的标签页，另开一个对照实例。
2. 在 Desktop 明确选择连接方式、实例与范围；保存脱敏的版本/启动方式和实例关联诊断。
3. AgentLoop 读取到预先存在的标签页标记与仅登录后可见的内容，且不重新登录、不导入 storage state。
4. 本机检查证明使用既有浏览器 context；观察到登录内容单独不足以证明没有复制/替换会话。
5. 对照实例与未授权页签不被操作；未授权目录和其他账户连接无法访问。
6. 断开 Desktop 后原 Chrome 与登录页仍然存在；关闭开关后旧 Run 调用失败。
7. 证据中不记录 Cookie、密码、完整 profile 路径或包含秘密的端点。

“专用 Chrome 中手动登录成功”和“用户日常 Chrome 附加成功”分两项记录。必须写明 OS/架构、Chrome 版本、启动方式、browser-use 版本/commit、连接协议、context 与断开行为。

### 14.3 真实截图与工作区证明

通过 Desktop Run 完成一次普通网页任务后截图，从当前可信 grant 对应的真实工作区重新读取文件，检查解码、尺寸、非空和 SHA-256，并核对正式文件版本及最终下载/交付版本。

文件路径存在、工具返回 success 和管理页预览均不能独立替代上述检查。不要假定存在物理独立的 Run 目录；验证实际授权根及账户/会话共享规则。

### 14.4 PDF 验证

使用页码和图案明显不同的至少三页测试 PDF，包含滚动/缩放变化；核对总页数、每页边界、顺序、覆盖、分辨率和文件数量。仅 hash 不同不足以证明页码正确，须检查可辨识页码/内容；总页数无法读取时不能声称完整覆盖。

### 14.5 检查入口和验证边界

实施前重新核对 scripts；按改动范围执行，避免文档阶段运行会产生构建产物的命令：

```sh
npm run typecheck --workspace @zhujun/agentloop-local-runtime
npm run test --workspace @zhujun/agentloop-local-runtime
npm run typecheck --workspace agentloop-desktop
npm run test --workspace agentloop-desktop
npm run typecheck --workspace agentloop-multi-runtime
```

另运行新增插件包检查。触及内核/图像/产物契约时，执行相应内核测试、上下文/前缀/两协议回归和 data-agent 消费方类型及关键业务路径验证。

源码测试、候选包构建、安装包烟测、服务重启、真实 browser-use、真实 Chrome、真实模型与 PDF 业务验收分开报告。不可访问的下游与未测试平台列为未验证；mock 不证明真实会话连接。

## 15. 风险、支持边界与交付标准

主要风险：

- browser-use 底层 API 可能不稳定或与自主 Agent 耦合，须固定版本与适配层隔离。
- 日常 Chrome 可能没有可附加接口；平台/版本限制可能使原始会话目标无法实现。
- CDP 权限强于页签级范围，本机同用户进程不能假定隔离。
- 动态开关与既有 Runtime 快照之间有生效边界，需显式应用与即时撤权分别验证。
- 内置 PDF viewer、虚拟页面和 canvas 可能缺少 DOM 状态，不能仅靠通用 full-page 截图验收。
- 模型视觉输入和二进制产物路径可能是独立通用缺口，不能通过插件私有旁路处理。
- Python 依赖与安装包体积、签名及平台兼容性需要实际发行验证。

完成交付必须包括：插件边界与改动清单、固定依赖及许可、支持矩阵、管理开关精确语义、工具与权限契约、通用网页真实 Run、会话身份和截图证据、撤权与账户隔离结果、发行包与下游兼容性结果、未完成项。

内核中不得出现 browser-use/Chrome/PDF 专属决策逻辑；移除插件后其余宿主保持可用。通用浏览器交付不得以 PDF 单例通过代替，PDF 交付也不得以通用工具存在代替。

## 16. 新任务启动与分支交接

### 16.1 当前工作树保护

本方案编写时工作树含大量其他任务的已修改和未跟踪文件。新任务先检查当前分支、HEAD、相关文件状态及已有分支，不执行 reset/clean，不自动 stash，不使用 `git add .`。

优先从已确认基线创建独立 worktree 和 `codex/desktop-browser-use-plugin` 分支。若依赖当前未提交的 Desktop 页面改动，先明确哪些改动需要纳入并形成可追溯基线，不能让它们在新 worktree 中静默缺失，也不能把全部共享改动一起提交。

本方案目前可能仍是未跟踪文件。切换 worktree 前，将本文单独提交，或仅复制本文到新 worktree 并记录来源；不要假定新分支会自动携带未提交文件。

### 16.2 可直接用于新任务的指令

> 请读取 `docs/desktop-browser-use-plugin-plan-20261228.md` 和当前 `AGENTS.md`，在新分支 `codex/desktop-browser-use-plugin` 实施。
>
> 先保护当前共享工作树，确定可复现基线，优先使用独立 worktree。不要修改、清理或提交其他任务的改动。
>
> 主要目标是可选的 browser-use 通用浏览器能力插件，Desktop 为首个宿主，管理页有账户级启停开关；`chrome-capture-pdf` 是后续 Skill，不决定浏览器底座。
>
> 先完成阶段 A：核实固定版本的底层非自主 Agent API、许可证、真实连接方式、现有登录会话边界、Chrome/OS 限制和本机 Worker/发行条件。对无法证明的普通 Chrome 附加能力明确保留缺口，不用新建浏览器冒充。
>
> 然后按本文分阶段实现插件、最小宿主接线、设置与生命周期、撤权、标准工具和文件回执。AgentLoop 继续唯一决策，不引入第二个 LLM、自主 Agent、浏览器专属 Plan/Recovery、平行 catalog 或事实账本。
>
> 内核默认零浏览器专属改动；通用图像/二进制产物缺口先给出证据并单列最小子变更。不要为单个插件建设通用市场或大型框架。
>
> 每个阶段保留明确验证证据与未验证边界；先验收通用网页能力和 Desktop 开关，再实现 PDF Skill。真实浏览器测试仅使用明确授权的实例和测试账户，不读取、输出或迁移凭据。
>
> 本文是实施方案，不是本轮已经安装、启动、连接或验收成功的证明。

### 16.3 本文交付记录

本轮只生成方案文档。尚未创建分支、编写插件或管理页代码、锁定 browser-use 版本、安装依赖、启动浏览器、连接 Chrome、读取凭据、执行模型或 PDF 端到端测试。
