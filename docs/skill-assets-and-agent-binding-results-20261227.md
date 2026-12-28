# Skill 资产、版本与 Agent 绑定实施记录

日期：2026-12-27

## 已实现

管理端新增 `/admin/skills`，支持单包/多包 ZIP 上传、按现有声明 schema 编辑元数据、保存草稿、发布不可变版本、查看文件和 Agent 引用、停止新增绑定与撤销后续使用。包内标识和描述继续来自 SKILL.md；执行元数据在发布时写入最终包并参与 hash。

Agent 详情新增 Skills 页签，支持选择精确版本、保存草稿、检查 Skill 依赖、应用到目标 Agent、查询真实生效结果、恢复当前正式绑定，以及单 Agent 即时暂停/恢复。恢复旧 Skill 版本可以通过重新选择历史版本并应用完成；本期未增加独立的历史 Agent Release 回退页面。

正式版本使用 `agentloop.agentRelease/v2.skillBindings`，绑定仅保存 versionId。Runtime 从版本仓储推导包 hash、路径和声明，并在创建时核验实际内容；同名、多版本、缺失依赖和循环依赖明确诊断。模型不参与版本或路径的重复绑定。

Web `/cloud-skills` 及旧页面地址重定向到新管理入口；旧 `/api/operations/skill-configuration` 返回 410，不再允许从 Web 整体替换共享 Skill 目录。历史运维 helper 留作既有部署维护，不参与新版本资产或绑定的正式生效。

## Skill 详情阅读改进

Skill 详情改为独立右侧抽屉，默认直接展示所选版本的 SKILL.md 阅读视图，支持完整源码切换。版本选择器固定于顶部，并分别展示版本信息、运行依赖、包内文本文件和该版本的 Agent 绑定。

版本、声明和文件继续来自现有版本 API；Agent 引用从已有正式 Release/active 快照按 versionId 派生，不把整个 Skill 的引用冒充某个版本的绑定。切换版本时正文和引用同步更新，并忽略已经失效的异步读取响应。

Markdown 复用已有安全渲染器：HTML 作为文本呈现，不执行脚本，不加载任意外部图片。详情支持 Escape、遮罩关闭、键盘页签导航与手机全宽布局；现有上传、发布和 Agent 配置流程保留。

本次为静态管理页面调整，未修改后端执行协议。真实 Chrome 验证正文/源码、版本切换、慢请求竞争、包内 JSON 阅读、版本精确引用和桌面/手机布局，并复验原 Agent 详情，共 9 项通过；Multi Runtime 类型检查通过。截图与摘要位于 `docs/verification/skill-detail-drawer-20261227/`。

## Skill 上传与元数据表单样式改进

上传弹窗使用独立的 `skill-upload.js`，统一标题、正文和底部操作区。展示“选择文件 → 确认元数据 → 发布版本”流程，支持点击、键盘选择和拖拽 ZIP；选包后显示名称、大小、更换和移除操作。格式、空文件和 90 MB 限制在本地即时反馈，服务器继续承担实际包校验。未选文件时禁用提交，上传时防止重复提交，错误后保留文件以便重试。

多包上传显示逐项草稿入口与失败诊断；成功检查的包不能在结果页再次提交。关闭上传窗口不会宣称取消服务器操作；旧请求完成只刷新列表并提示，不会覆盖新打开的弹窗。后续元数据表单补齐边距、可滚动正文及固定底部操作栏，隐藏没有可展示字段的分组。

本轮仅修改管理端展示与交互，沿用现有上传、元数据、发布和 Agent 绑定 API。Chrome 真实链路复验上传、发布、Agent 绑定与独立 Host，8 项测试全部通过；覆盖拖拽、错误重试、多包草稿、关闭后响应竞争、桌面和手机无横向溢出、长表单底部按钮可见。Multi Runtime 类型检查通过。截图位于 `docs/verification/skill-upload-ui-20261227/`；没有重启现有服务或部署生产。

## Agent 的 Skill 选择界面

Agent 详情的 Skills 页改为“可选 Skill / 已选 Skill”双区，桌面并排、手机上下排列；避免每行同时塞入启用框和版本下拉。可选区提供搜索，加入后在已选区明确指定精确版本，摘要显示已选总数。暂停/恢复入口留在对应已选卡片。统一搜索会同时过滤两区，并分别显示匹配数与总数；两栏各自滚动，手机布局不依赖横向拖动。保留原绑定草稿、依赖检查、恢复和真实部署 API。

真实浏览器用多项可选与已选 Skill 验证双区搜索、添加、版本选择、应用与 Runtime 就绪；8 项 Skill 资产/绑定测试通过，Multi Runtime 类型检查通过。桌面和手机截图更新在 `docs/verification/skill-assets-20261227/agent-bindings-desktop.png`、`agent-bindings-mobile.png`。

## 实际运行与部署边界

新增 `SkillDeploymentPort`，首个适配器为受信的本机独立进程部署。`scripts/start-local.mjs` 自动向 Router 提供通用助手和已配置业务 Agent 的 Host 模板；模板、模块路径、服务身份和环境不能由浏览器提交。无模板的 Agent 可以保存草稿，应用按钮明确不可用。

应用时创建候选 Release 和独立 runtimeId/端点，启动普通 Runtime Host，经过精确包目录、必需工具/MCP、命令/Python 依赖及标准执行器检查，再以实际目录上报和就绪心跳为依据 CAS 切换当前版本。正式生效、审计和操作成功在同一数据库事务提交。失败保留原 active，停止无任务的失败候选；丢失响应按 operationId 查询。当前版本与实例准备分别取证。

已成功发布的实例配置和工作区归属持久化。Router 重开从正式发布记录恢复空闲受管实例，旧 Release 和工作区不会替换为新模板的路径；普通关闭遵守 Host 的排空流程，不强杀已有工作。发布的旧版本仍保留供其已有作用域使用。

首个适配器适用于同机、单 Router 的受管部署。多机分发、容器集群发布和生产控制 daemon 的逐 Agent 适配尚未实施；不能把本机进程验收当作这些环境的生产验收。正式上线前需要配置持久化 `SKILL_ASSET_ROOT` 和受信模板，并验证目标执行器与部署方式。

## 正式来源与迁移

- 元数据、包校验和编辑 schema 继续复用内核契约；本期不引入额外模型识别请求。缺少声明时采用确定性建议，由上传者在发布前确认。
- 平台资产、草稿、版本、策略和操作记录使用现有 Router 管理数据库，包使用持久化目录。版本和初始策略原子提交；策略丢失或形状未知时拒绝使用，不以缺失表示恢复权限。
- 受信启动模板登记当前系统包和 Agent 随包资产，原 `*` 仅用于形成当时可核验的初始候选。管理型 Release 已经选择的版本不会随目录新增而改变。
- 现有 v1 数据和正式 Run 回执保留。新管理型版本禁止旧 `skillNames` 写协议；旧字段仅服务尚未迁入管理型协议的既有消费路径，不参与 v2 的版本选择。未执行全库离线 Run 迁移，也未宣称所有历史 Run 都能安全重开。
- Report 模块在受管模式中不再扫描自身目录；声明动作和输入/交付回调消费正式准备的包路径。原随模块包的 Skill 文件仍可作为旧部署和初始登记来源；不会与受管绑定并行决定执行来源。
- 删除同 releaseId 覆盖模块和清空 Skill 目录的本地刷新入口。源码刷新生成新的 Release、runtimeId 和端点，保留旧发布事实。管理端生效的 v2 不会被源码模式覆盖。
- Router 静态配置只做普通启动引导；源码刷新是显式的新部署。受信 `register-platform.ts` CLI 的显式部署切换继续保留，并记录审计，避免破坏原有部署入口。

本期没有把 Desktop 私有库搬到云端，也没有实现市场、个人 Skill 库或同步协议。

## 内核和消费方影响

仅增加两个通用能力：`configuredToolCatalog()` 从已注册 RuntimeTool 声明派生可选 capabilityIds；`inspectSkillPackage()` 增加 `normalize:false`，用于对冻结内容做不改写文件的检查。既有默认规范化行为、返回包结构、模型工具和正式 Action/Result 协议保持原契约。

Multi Runtime 使用这两个能力做实际版本及运行条件核验。Desktop、Local Runtime 和 data-agent 没有接入云端资产库。候选内核类型和消费测试单独核验；未安装到 data-agent，也未重启它。

共享工作树同时存在其他开发改动，均保留。合并检查时仅补上联网搜索配置中 `previous !== undefined` 的确定性类型收窄，没有改写其业务逻辑。

## 验证

已验证的真实边界包括：管理权限、上传与发布、同版本不可覆盖、并发冲突、元数据冻结、同名/依赖冲突、精确 Runtime 目录、策略撤销、Agent 即时暂停、丢失/未知策略拒绝、缺少工具时发布失败、原版本保留，以及实例重开后版本和工作区保持。

真实 Chrome 验收通过 Web → Router → 版本仓储 → 独立 Host：上传合成包、编辑元数据、发布、选择版本、检查、应用，并核对实例目录；同时检查 1440×1000 和 390×844，无脚本错误和横向溢出。Runtime 为真实子进程，未以预设成功响应代替就绪。

验证入口：

- `npm run test:contracts --workspace agentloop-multi-runtime`（已纳入新资产与页面链路）。
- `tests/local-report-hosts.test.mjs`、`tests/agent-skill-inventory-http.test.ts`、`tests/agent-platform.test.ts`：新发布身份、旧版本保留、配置不能覆盖正式当前状态。
- `npm run test:report-agent --workspace agentloop-multi-runtime`：现有 Report 业务契约；另覆盖受管包路径的声明动作与输入回调。
- 内核 package、声明、加载隔离、标准执行器和 Prefix Cache 的相关回归。
- Multi Runtime、Desktop、Local Runtime 类型检查。
- data-agent 使用临时候选内核解析映射执行类型检查和 `skill-policy`、`runtime-capabilities`、`skill-package` 测试；没有修改其工作树或安装依赖。

最终检查计数见 `docs/verification/skill-assets-20261227/checks.json`。各组包含有意重复的跨层场景，不将其合计为独立案例数。

验收图片位于 `docs/verification/skill-assets-20261227/`：`metadata-desktop.png`、`agent-bindings-desktop.png`、`agent-bindings-mobile.png`。

本轮业务验收使用合成包、合成数据和本机测试服务，未调用真实模型，未操作业务私有数据。现有用户服务未重启，未执行生产发布或生产数据迁移；不能将上述源码与隔离验收表述为运行中服务已经更新。
