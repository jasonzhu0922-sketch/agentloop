# AgentLoop Web Runtime 模块关系

```mermaid
flowchart LR
  Web["XAgent Web"] <-->|会话与 Run| Hub["XAgent Hub"]
  Ops["XG Ops\nAgent 目录与 Skill/MCP 发布"] --> Hub
  Hub <-->|"分配、授权、事件、产物"| Worker["Runtime\nhub/client.ts · runtime/worker.ts"]
  Worker --> Engine["Run 装配\nruntime/checkout.ts · runtime/engine.ts"]
  Engine --> Kernel["@zhujun/agentloop\n同一个 RunService"]
  Kernel --> Model["Hub 授权的模型"]
  Kernel --> Skill["skills/ · PPTX 沙箱"]
  Kernel --> MCP["mcp/ · XAgent 原生工具网关"]
  MCP --> Ops
```

| 模块 | 入口 |
| --- | --- |
| Runtime 启动与配置 | [main.ts](../apps/xagent-web-runtime/src/main.ts) |
| Hub 协议与模型凭据 | [hub/client.ts](../apps/xagent-web-runtime/src/hub/client.ts)、[hub/credentials.ts](../apps/xagent-web-runtime/src/hub/credentials.ts) |
| Run 租约、冻结授权和内核装配 | [runtime/worker.ts](../apps/xagent-web-runtime/src/runtime/worker.ts)、[runtime/checkout.ts](../apps/xagent-web-runtime/src/runtime/checkout.ts)、[runtime/engine.ts](../apps/xagent-web-runtime/src/runtime/engine.ts) |
| Skill 包、资源与文件工具 | [skills/scope.ts](../apps/xagent-web-runtime/src/skills/scope.ts)、[skills/resources.ts](../apps/xagent-web-runtime/src/skills/resources.ts)、[skills/file-tool.ts](../apps/xagent-web-runtime/src/skills/file-tool.ts) |
| MCP 契约与内核工具 | [mcp/client.ts](../apps/xagent-web-runtime/src/mcp/client.ts)、[mcp/tools.ts](../apps/xagent-web-runtime/src/mcp/tools.ts) |
| 内核公共 API | [index.ts](../packages/agentloop/src/index.ts) |
| Skill 和 MCP 适配契约与当前支持范围 | [运行机制](XAGENT_SKILL_RUNTIME.md) |
