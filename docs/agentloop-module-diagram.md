# AgentLoop Web Runtime 模块关系

```mermaid
flowchart LR
  Web["XAgent Web"] <-->|会话与 Run| Hub["XAgent Hub"]
  Ops["XG Ops\nAgent 目录与 Skill/MCP 发布"] --> Hub
  Hub <-->|"分配、授权、事件、产物"| Worker["AgentLoop Runtime\nworker.ts · hub.ts"]
  Worker --> Engine["Run 执行适配\nengine.ts · skill-scope.ts"]
  Engine --> Kernel["@zhujun/agentloop\n计划、工具、Skill、提交"]
  Engine --> Model["Hub 授权的模型"]
  Engine --> Sandbox["PPTX 脚本沙箱"]
```

| 模块 | 入口 |
| --- | --- |
| Runtime 启动与配置 | [main.ts](../apps/xagent-web-runtime/src/main.ts) |
| Hub 客户端与 Run 认领 | [hub.ts](../apps/xagent-web-runtime/src/hub.ts)、[worker.ts](../apps/xagent-web-runtime/src/worker.ts) |
| 内核装配与结果交付 | [engine.ts](../apps/xagent-web-runtime/src/engine.ts) |
| 内核公共 API | [index.ts](../packages/agentloop/src/index.ts) |
| Skill 和 MCP 适配契约与当前支持范围 | [运行机制](XAGENT_SKILL_RUNTIME.md) |
