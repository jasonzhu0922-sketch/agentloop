# AgentLoop Web Runtime

本服务通过 XAgent Hub 的 Runtime v1 协议认领 `loop`（AgentLoop）的 Run。`web` 由 XAgent Runtime 处理。当前实现覆盖文本会话、冻结历史、版本化附件、已提交产物和取消。PPT制作支持在 Web 明确选中 `pptx` 后，从对话文本新建演示文稿。其他 Skill、MCP、人工交互及需要恢复状态的任务返回明确的阻塞状态。模型从受信的 Run 读取模型凭据。

PPT制作根据 Hub 冻结的选择确定 Skill，校验版本、ZIP 摘要及 `scripts/render_pptx.py` 执行资格。模型根据手册生成演示文稿内容，Runtime 通过本机 Unix socket 调用专用脚本容器。容器使用独立临时目录、只读镜像文件系统和禁用网络的 Docker 配置。Runtime 核对脚本回执、页数、文件版本与摘要，将通过验收的文件上传并绑定到当前 Hub Run。用户在 Web 选择技能后只需描述演示文稿内容。

## 本机 Docker 验收

1. 先启动本机 XAgent Web、Hub 和 Ops。以本机 Hub 容器真实网络为准，例如 `superagent-1846-local_isolated`，Hub 服务地址为 `http://hub:8079`。调用外部模型时选用允许模型出口的网络。
2. 先构建本项目镜像，再在同一网络使用探测入口确认 Hub 前置接口。401 和 `RUNTIME_AUTH_REQUIRED` 是探测成功，代表路由正常并执行了鉴权。

   ```sh
   docker build -t agentloop-xagent-web-runtime:local -f apps/xagent-web-runtime/Dockerfile .
   docker build -t agentloop-xagent-skill-sandbox:local apps/xagent-web-runtime/skill-sandbox
   docker run --rm --network superagent-1846-local_isolated \
     -e XAGENT_HUB_URL=http://hub:8079 -e XAGENT_RUNTIME_LOCAL_DOCKER=1 \
     agentloop-xagent-web-runtime:local node apps/xagent-web-runtime/src/probe.ts
   ```

3. 使用 Ops 现有 Agent 目录将 `loop` 加到本机 Web 入口，现有 `web` 对应 XAgent。把本机已发布的 Skill 和 MCP 追加绑定至两个 Agent，保留其他既有绑定。通过 Hub 现有受信宿主机制取得专用实例授权，命名 `runtime-loop-<实例>`。宿主交接模式填写分配 ID。已登记的实例填写 generation，并把该实例的心跳与认领权交给本进程。受信授权要支持 `execution-grants` 的 `checkout: true`。
4. 在未纳入 Git 的本地 env 文件填写已有网络、Hub URL、专用实例名和受信配置文件路径。凭据文件由当前环境发放，容器内 `node` 用户须具备读取权限。模型配置沿用 `LlmProviderRegistry` 的格式，每个 provider 使用 `apiKeyEnv: "XAGENT_RUN_MODEL_KEY"`。Hub 的 `model_id` 按模型键匹配，或按唯一的 `providerModel` 匹配并保留平台模型 ID 的大小写。

   | 环境项 | 值 |
   | --- | --- |
   | `XAGENT_LOCAL_NETWORK` | 现有 XAgent 本地 Docker 网络 |
   | `XAGENT_LOCAL_HUB_URL` | 该网络中的 Hub 地址 |
   | `AGENTLOOP_LOCAL_RUNTIME_NAME` | 专用 Runtime 名称 |
   | `AGENTLOOP_LOCAL_ASSIGNMENT_ID` 或 `AGENTLOOP_LOCAL_RUNTIME_GENERATION` | Hub 分配 ID 或已登记实例的代际 |
   | `AGENTLOOP_LOCAL_MODEL_CONFIG` | 模型配置的本地文件路径 |
   | `AGENTLOOP_LOCAL_RUNTIME_CREDENTIAL_FILE` | Runtime 凭据文件路径 |
   | `AGENTLOOP_LOCAL_GATEWAY_TOKEN_FILE` | Hub 内部凭据服务的凭据文件路径 |

   ```sh
   docker compose --env-file /path/to/local-runtime.env \
     -f apps/xagent-web-runtime/compose.local.yaml up --no-build -d
   ```

   本机 XAgent 使用平台模型凭据时，将对应模型密钥再通过 `AGENTLOOP_LOCAL_SHARED_MODEL_KEY_FILE` 提供，并追加 Compose 文件 `apps/xagent-web-runtime/compose.local.shared-model.yaml`。Runtime 先验证 Hub 发来的 Run 身份，只在 Hub 明确返回空的员工模型密钥时使用该平台密钥。

5. 用既有测试用户通过 Hub 的 `/api/v1/agents/loop` 会话和 Run 接口创建任务，检查认领实例、终态、原会话及文件回执。再在同一套本机 Docker 环境用共用 Web 分别选择 XAgent 和 AgentLoop，核对会话所属 Agent。Skill 和 MCP 验收依赖 Hub 已为该 Run 授权的同版本业务资源。

## 仓库检查

```sh
npm ci
npm run build:kernel
npm run build --workspace xagent-web-runtime
npm test --workspace xagent-web-runtime
```

集成测试通过模拟 Hub 和模型端点走真实 AgentLoop 内核。真实 Hub 路由探测与业务验收分别记录。
