# AgentLoop

本仓库交付 AgentLoop Web Runtime。用户在共用的 XAgent Web 中选择 AgentLoop（`loop`），Run 由 XAgent Hub 分配给 Runtime。XAgent（`web`）走原有 XAgent Runtime。业务 Skill 和 MCP 的发布、配置与授权沿用 XAgent Hub 和 XG Ops。

- [XAgent Web Runtime](apps/xagent-web-runtime/README.md) 包含配置、Docker 构建和本机联合验收步骤。
- [Runtime 模块关系](docs/agentloop-module-diagram.md) 说明统一内核入口及 Hub、Run、Skill、MCP 的源码目录。
- [XAgent Skill 运行机制](docs/XAGENT_SKILL_RUNTIME.md) 说明版本冻结、包授权、脚本执行、MCP 与交付。
- [AgentLoop 内核](packages/agentloop/README.md) 提供 Run 执行能力与公共 API。内核嵌入方式见[集成指南](docs/INTEGRATION.md)和[应用开发指南](docs/APP-DEVELOPMENT-GUIDE.md)。

## 构建与检查

需要 Node.js 26 或以上版本。

```sh
npm ci
npm run build
npm run test:runtime
npm run test:unit
npm run test:kernel
```

Runtime 镜像从 `apps/xagent-web-runtime/Dockerfile` 构建。XAgent Web、Hub、Ops 与其现有 Docker 网络的联调条件见 [Runtime 运行说明](apps/xagent-web-runtime/README.md)。

## 许可与旧版本

项目源码按 [Apache 2.0](LICENSE) 发布，第三方组件保留原许可，详见[许可说明](LICENSING.md)。需要查阅原独立 Web、Desktop、旧 Router 或配套部署文档时，可从 Git 提交 `5ce999e` 查看清理前版本。
