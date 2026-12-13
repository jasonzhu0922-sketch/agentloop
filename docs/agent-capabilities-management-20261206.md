# Agent 详情中的 Skill 与工具目录

Agent 管理的详情弹窗现在按真实执行实例展示 Skill 与工具的名称、描述、数量及来源，覆盖内核内置包、Agent 模块扩展、Host 配置扩展和平台集成工具。各实例独立展示版本和读取时间，不把多个实例的目录合并成一个假定一致的清单。离线、旧版或连接失败明确显示未获取，支持刷新。

原先信息在 Host 组合完成后没有传到管理详情：已有 Skill 上报用于授权选择，不能代表完整工具目录，内置通用助手也没有完整能力展示。现通过只读 Host → Router → 管理详情查询传递实际目录，不以 manifest 的业务标签或授权选项代替已加载信息。

## 数据与兼容边界

- `RunService.configuredToolCatalog()` 为新增只读方法：投影已注册核心／扩展工具，并从同一工具构造函数获取需要 Skill、上传资料或授权目录的条件工具。不会修改运行工具排序、schema、选择策略、Prompt、授权或历史数据。
- `SkillService.discoveredActions()` 为新增只读方法：读取当前发现包的执行副本，按包内执行器／动作名称返回声明动作。详情显示 `Skill/执行器/动作`，实际调用名仍在 Run 中按原规则绑定。没有执行动作或创建虚构用户授权。
- Host 根据模块与 Host 的真实注册来源标注能力来源，只返回名称、描述、来源和条件元数据。Router 再按字段白名单投影，不传递本地路径、Skill 正文、工具输入 schema、部署配置或凭据。
- 新增私有 `POST /v1/agent-capabilities`：使用现有服务 Token 和精确执行身份校验；旧 Host 不支持时不影响现有执行接口。
- 新增管理 `GET /v1/platform/admin/agents/:agentId/capabilities`：管理员身份检查先于实例查询；使用对应部署的服务身份访问 Host，5 秒超时，响应读取限制 4 MB。
- 保留现有 Agent 配置表单、Skill 授权、MCP 勾选与版本切换。目录表达已配置的能力，不代表所有用户或每次 Run 都获准使用。个人 Connector 工具仍按具体任务提供。
- Host 和 Router 需要加载新版，浏览器需要刷新；本次没有重启现有服务或进行部署。没有修改 Report／HR 应用模块或内核既有公共方法。

## 验证

- 内核构建、Multi Runtime 类型检查、Desktop 类型检查、Local Runtime 类型检查通过。
- 管理相关 9 项测试通过：真实临时 Agent Host → Router 管理 API → Web 页面，内核包、Host 包、Agent 包、扩展工具、集成工具、声明动作；管理员权限、Host Token／绑定、字段白名单；通用助手、旧版 Host、离线实例；既有 Run 控制与 MCP 撤权消费链路。
- 使用本机 Chrome 检查桌面 1440×1000 与手机 390×844 的详情展示，无横向溢出或页面脚本错误。截图见 `docs/verification/agent-capabilities-20261206/`。
- Prefix／History 两种布局、代理协商和 Local 模型配置／重开共 61 项回归通过，包括真实 SDK HTTP 发送体。
- 扩展执行了 Skill 发现、声明动作和可见性回归，43 项中 38 项通过、5 项 Skill 发现 Run 测试失败（`INTERNAL_ERROR`）。在临时副本将本次涉及的两个内核文件还原为 HEAD 后，发现套件仍出现相同 5 项失败，因此不计为本次引入，也不宣称全套回归通过。其具体根因未在此范围修复。
- Report、HR 等实际业务部署实例没有重启或执行验收，真实模型、生产 Redis／TiDB 与生产界面未验证。

回归入口：`apps/agentloop-multi-runtime/tests/agent-capabilities.test.ts`，已加入 `test:contracts`。
