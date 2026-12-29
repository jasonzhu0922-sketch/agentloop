> 这里记录早期 browser-use 验证。Desktop 当前使用 [Vercel agent-browser](desktop-agent-browser-integration.md)。

# Desktop browser-use 插件实施记录

状态：独立分支上的开发候选；通用底层、Desktop 接线及百炼 DS 经 Desktop 隔离本地 Runtime 的单任务真实网页/PNG 交付验收已通过。发行及 PDF 业务验收尚未完成；不据此声称已支持日常 Chrome、原生视觉或生产安装包。

## 基线与工作树

- 分支：`codex/desktop-browser-use-plugin`。
- 工作树：`/Users/zhujun/coding/agentloop-browser-use`。
- 可复现源码基线：`d8f9265dfdb627b623f5a5f6fe46bc8c403bed72`。
- 共享主工作树保留原状，未 reset/clean/stash，未携带其 Desktop 页面或内核未提交代码。
- 方案仅复制本任务文件；来源 `docs/desktop-browser-use-plugin-plan-20261228.md`，SHA-256 `1869ba607e2b29910a3d924d18ce9ebb7de646846be9a20aef3b17573d6d17c4`。当前 AGENTS.md 同步供执行约束使用，未把其既有修改纳入实现提交。

## 上游选型与验证

官方 latest `1.0.12` / `6cc0b70b6d20d43d41d20fd9c30e4e4888c78feb` 已下载核对：其 `BrowserSession`/`BrowserProfile` 入口已退役，`Browser.start()` 引入 browser-harness daemon、自动附加页签及其他生命周期行为。本次不将此入口作为透明执行器。

固定使用 `0.13.14` / `2cc71890e65056b67fdb29d98bb407749c15bb08` 的 MIT 低层 `Page`/`Element`；传输固定 `cdp-use 1.4.5`。源码与实际安装版本均已检查，依赖锁含 107 个发行包及哈希，许可证元数据另存验证清单。未创建其 Agent、BrowserSession、LLM、浏览器 daemon、profile 复制或 Cookie/认证存储读取。只调用固定动作及受信 DOM 读取。

已实测 macOS arm64 / Python 3.12.8 / Chrome 159.0.8154.113：使用专用临时 profile，导航本地测试页、读页面、点击和截图，断开 CDP 后 Chrome 进程仍存活；其后测试清理关闭该专用进程。浏览器 context 集合前后核对不变。证据：`verification/browser-use-20261228/probe.py`、`probe.json`、`probe.log`。

仅支持显式本机 browser websocket，不扫描端口、不自动寻找日常 Chrome。Chrome 普通启动方式、默认 profile 的调试规则及既有登录态附加未实测，因此仍是未完成项。Windows、其他 macOS 架构、系统 PDF viewer 和扩展页未验证。

## 已实施

- 独立包 `@zhujun/agentloop-browser-use`：受控 stdio Worker、固定动作 API、标准 RuntimeTool、单源 schema/capability、账户与资源版本门、实例占用及串行动作、超时/取消，无自动重放。
- 标签页、观察、导航、点击、输入、按键、滚动、等待、viewport/element PNG。主文档读取范围和截断显式返回。没有任意 eval/CDP、Cookie、profile、任意本机文件或自主任务工具。
- Desktop 账户 SQLite 中唯一设置记录、独立“浏览器控制”管理页、默认关闭、显式启动专用 Chrome、Runtime 停启应用、即时关闭撤权、退出断连及重开不继承连接。未安装组件时可正常启动及使用其他能力。
- Local Runtime 仅新增可选 `createToolContribution`，接收已有 RuntimeTool、已有 capability snapshot provider 和释放回调，保持 Connector/MCP/web 注入。内核不依赖插件。
- 通用二进制子变更 `ComputerExecutor.writeBinaryFile`：只创建受控工作区文件，复用文件修订，不新增模型工具或产物目录。设计单列在 `browser-binary-artifact-subchange-20261228.md`。真实 PNG 经 Pillow 解码，尺寸/字节/hash 与回执一致。
- 源码发行脚本包含插件 JS/Worker/锁文件；独立 Python 离线资源包及安装器接线尚未完成，未改 Desktop 原有 requirements。

## 验证证据与边界

记录均在 `verification/browser-use-20261228/`，不含业务账号、Cookie 或认证存储。测试使用明确授权的专用 Chrome、本地网页与合成测试账户。

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| 固定低层 API 探针 | 通过 | probe.json / probe.log |
| 插件：真实 Chrome、ToolRegistry、PNG 修订、账户/撤权/争用/连接取消 | 9/9 通过（含执行中撤权及 Chat/Responses 实际 schema 发送体） | plugin-tests.log |
| Desktop 账户设置/API/CSRF、真实 host contribution、旧工具撤权、完整内核 Run | 4/4 通过 | desktop-browser-tests.log |
| Desktop 真实管理页保存、连接、关闭、保存后切页，无 pageerror | 通过 | ui-probe.mjs / ui-probe.json / desktop-browser-settings.png |
| 截图解码/尺寸/字节/SHA-256 | 通过 | tool-screenshot.png / tool-screenshot.json / image-verification.json |
| 相关内核执行器、二进制、上下文与 Prefix Cache | 61/61 通过 | kernel-tests.log |
| Desktop 全量 | 258 通过，1 项未启用真实浏览器测试跳过，0 失败（新增完整 Run 用例另行通过） | desktop-tests.log |
| Local Runtime 全量 | 137/138；余 1 项 Python 动态库被既有命令沙箱拒绝，未放宽沙箱 | local-tests.log；干净基线同项复现于 baseline-skill-requirements-tests.log |
| Kernel/Plugin/Local/Desktop 构建，Desktop/Multi Runtime 类型检查 | 通过 | *-build.log / desktop-typecheck.log / multi-typecheck.log |
| 组件打包资源：Worker/锁/许可证、排除 .env | 7/7 通过 | packaging-tests.log |
| data-agent 候选/基线类型检查 | 两者均报同一既有 decodeToolContainers 接口缺口 | data-agent-typecheck.log / data-agent-baseline-typecheck.log |

完整内核 Run 回归使用受控测试模型选择 `browser_observe`，执行真实浏览器工具，核对 `tool.completed` 和 `terminal.delivery_committed`。它证明 Runtime 选择、执行与正式提交链路，**不代表真实供应商模型的首次选择质量或业务端到端验收**。

原生图像缺口已在 `browser-native-image-gap-20261228.md` 单列证据与目标结构。当前图像字节只走内部 IPC 与受控文件写入；模型只收到文本回执，明确 `nativeImageProvided: false`。未修改 Prompt 布局或默认评估策略。执行阶段撤权过滤复用既有 isAvailableInGrant；首轮/恢复历史目录仍可能有静态工具元数据，宿主能力快照明确标记失效，执行 schema 与实际调用均拒绝。没有宣称所有阶段的目录热刷新已经收口。

## 后续实模补验

已按用户指定使用 Desktop 现有“百炼 DS flash”完成 Run `82133e81-7a91-4ddb-9fbd-b1674b139388`：真实网页输入/点击、实际回执码采用、截图、登记与终态交付通过；重开宿主后从正式产物接口读回，PNG 解码、尺寸/hash/登记版本一致。11 次模型请求、10.940 秒，0 次工具/模型失败。完整来源、作用域和 usage 见 [百炼 DS 验证记录](desktop-browser-use-bailian-ds-validation-20261228.md)。前表及受控模型段落保留先前验证范围。

## 尚未完成的准入与交付

1. 独立 Python 的可重定位离线资源包、全部传递许可证随包、安装器与目标平台矩阵。依赖与 Desktop 基线的 Pillow/MCP/Anthropic 约束冲突，不能合并安装。
2. 单一本地网页的真实百炼 DS 任务、来源采用、正式截图登记与读回交付现已通过；多任务、异常恢复及其他浏览器模式的真实模型覆盖仍待扩展，不能用这一例宣称全场景验收。
3. 日常已登录 Chrome 的明确实例、context、已有页签、登录态与断开证明；Desktop 当前仅开放专用实例模式。
4. 通用原生图像消息链路及 Chat/Responses/代理实际发送体。此项影响面较大，按方案先交付可审查缺口设计。
5. full-page、下拉框、下载/上传/对话框、iframe/shadow DOM 的进一步能力与验证。
6. 通用浏览器真实验收完成后再进入 `chrome-capture-pdf` Skill；本次未用 PDF 个例代替浏览器验收，未创建或宣称 PDF Skill 已完成。

当前候选未安装到现用 Desktop、未重启现有服务、未推送/发布、未改变用户日常 Chrome。

## 宝武官网实际页面补验

最终有界面 Chrome 已取得真实首页首屏并读回核验；同时暴露了网站拦截、泛化措辞被误判为必需工具来源，以及加载 Logo 被误当成首页完成的失败。全部四次尝试均保留，未把最终成功覆盖为首次通过。见 [宝武官网截图记录](desktop-browser-use-baowu-homepage-20261228.md)。
