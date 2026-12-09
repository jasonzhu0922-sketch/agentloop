# 工具调用目的展示（2026-12-07）

当前内核通过 `decisionContextToolDefinitions` 为对象输入、且未占用 `_agentloopContext` 的工具附加决策协议；共享协议要求 `decision.purpose`。非对象输入、宿主同名字段、Runtime 自动调用、旧历史及异常模型输出不能保证存在该字段。`purpose` 是模型声明的调用目的，执行结果仍以生命周期回执为准。

## 实现与兼容

- 只修改 Web 与 Desktop 共用的 `packages/agentloop-conversation-ui/process.js` 展示层。折叠摘要与单条工具标题优先显示 purpose；不存在时保留原有工具名／命令展示。
- 从 committed 原生参数和 delegated invocation 参数读取 purpose，并按 toolCallId 保留，避免后续 planned 事件的已剥离参数覆盖说明。已加载完整参数证据也可提供 purpose。
- 并行调用继续优先展示正在执行的调用；失败、拒绝、取消与未确认状态仍由现有事件逻辑决定。目的不会被当作任务完成证据。
- 展开后保留调用目的、工具名、命令、业务参数和结果；内部 `_agentloopContext` 不渲染为参数或标题。文本经过 HTML 转义。
- 不修改内核公共 API、工具 schema、执行输入、Prompt、布局、事件存储、历史原文或产物协议，不需要数据迁移。

## 验证

- Web 与 Desktop 对话回归共 52 项通过；包括剥离参数后的目的保留、并行事件、旧历史、非法／空 purpose、完整证据补载、HTML 转义及失败和取消状态。
- Desktop TypeScript 构建通过；Multi Runtime 类型检查通过。
- Chrome 使用实际 Web 资源和生产对话模板完成浏览器验证，1280 与 390 宽度均无横向溢出；目的摘要实时更新、展开详情可读、失败状态正确，原有 HIL 草稿、历史 DOM 和产物展开流程通过。
- 浏览器证据：`docs/verification/tool-purpose-20261207/`。

验证使用合成事件和生产展示链路；未新建真实模型 Run，未在已安装 Desktop 中验收，未重启服务、部署或重新打包安装器。其他下游应用若未使用本共享组件，不会自动获得该展示能力。超大参数被整体投影且完整参数尚未加载时，可暂时沿用工具名。
