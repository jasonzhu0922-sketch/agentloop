# 第三模块接入示例

该模块只实现中立 AgentModule，不运行登录、UI、server 或执行内核。先用 `materializeExternalModule` 创建模块库存，再将库存 SHA256 固定到 Release。注册 Manifest、Release、Deployment、用户 Agent 访问和 Agent 共享策略 并 activate；Host 的 `AGENT_HOST_CONFIG_PATH` 指向该部署与模块库存。平台无需添加 Agent 专用 Router 或 Kernel 分支。

本例未定义工具或企业数据连接，不能作为 Report/HR 迁移验收。跨进程、模块工厂、授权、撤权和 SSE 的自动回归见 `tests/agent-platform-process.test.ts` 与 `tests/agent-runtime-factory.test.ts`。
