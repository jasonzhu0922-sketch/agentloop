# 独立 Runtime 部署

这是新平台部署入口；不运行旧 Report/HR server。镜像须由部署者在私有环境构建并锁定 digest。此模板没有启动或替换任何生产服务。

1. Router/Web 使用当前仓库制品；Report/HR 镜像包含相同 Kernel 制品、各自 Python lock/venv、bubblewrap（Linux command sandbox）和业务运行依赖。业务包只进入对应私有镜像/只读挂载。
2. 在 `private/` 分别准备 Router、Report、HR 配置与独立 service token。Router 的平台部署注册只存 token 环境变量引用；对应 env 文件只能含该角色所需凭据。禁止把两个业务凭据同时放入任何 Host。
   Router 与账号服务还须配置相同的 `ACCOUNT_ADMIN_SERVICE_TOKEN`（至少 32 字符）及 `PLATFORM_ADMIN_SUBJECTS`，用于 `/admin/users` 和执行前账号状态核对。此凭据不提供给 Web 或 Host。新平台配置缺少凭据时 Router 拒绝启动；旧 general 无平台配置入口保留兼容。
3. 每个 Host 配置 `agentloop.agentHost/v1`：`deployment`、`release`、`modulePath`（module-inventory.json）和业务 `moduleConfig`。平台配置 `agentloop.platformConfig/v2` 包含 agents/releases/deployments/initialActive；旧 general 兼容可显式关闭 `legacyGeneral`。
4. Host 必须有独立 state/workspace/archive/credential/network。当前同 Agent 不同新会话可分配不同实例；已有业务会话固定原实例以保持本地 Kernel 历史，不能把同一 SQLite 文件跨容器多写或静默换实例。
5. 两个业务网络是 internal，禁止直接互联网访问。真实模型和 Connector 通过经审批的各域 egress gateway/代理接入，只允许所需目标；不得为“能跑通”直接加入对方网络或挂载对方目录。上传由绑定 HTTP 下载，不挂载 Router 文件目录。
6. required command sandbox 在部署前实际执行声明 Python 动作。Linux bubblewrap 还要求宿主支持受限 user namespaces；若平台不允许则应失败，不能关闭沙箱或给予 privileged。模板尚未实际验证完整业务容器，环境隔离 smoke 不能替代该项。
7. 先在非生产执行 `docker compose -f compose.yaml config`，确认镜像 digest、最小凭据及挂载，再部署。本文不授权上线或重启。

## 版本、排空、恢复与回退

- 新 Release 使用新 releaseId/runtimeId 和不可变制品引用注册。更新 module/Kernel/Skill/Python/执行配置时创建新 Release，不改旧 Release。
- 将打包输出的 `inventorySha256` 和 `packagedAt` 分别写入 Release 的 `module.sha256` 和 `packagedAt`（Unix 毫秒）。管理端显示当前包的摘要和打包日期，旧包缺少时间时显示“未记录”。
- 通过受信任的平台配置 `currentReleases` 指定各 Agent 的当前部署，每个 Agent 只允许一条 `{agentId, releaseId}`，同一 Release 可登记多个实例。部署注册会应用该选择并保留 Agent 的启用状态。已有会话和 Run 继续使用原绑定。未配置该字段的旧部署继续按 `initialActive` 首次初始化。
- 管理 API `/v1/platform/admin` 使用统一账号鉴权，由 `PLATFORM_ADMIN_SUBJECTS` 分配管理权。`activate` 可启用已选中的版本。更新或回退当前版本通过受信任的部署配置完成。
- `runtime-state` 将旧实例置 draining，停止新调度；Host 关闭先 drain，再等待运行结束。仍有活跃执行时拒绝关闭资源。旧实例还须保留到等待 HIL/恢复的 Run 已明确终结，或产品显式说明不可恢复。不能仅 activeRunCount=0 就删除实例。
- 崩溃后以相同 runtimeId/Release/存储重新启动。Kernel 只 reconcile 本实例拥有的 Run；Host starting 但无 accepted receipt 不因租约过期自动重建，应保留未知并人工对账，绝不猜测另一个实例接管。
- Router 归档读取只要求当前授权和完整快照，不执行旧业务代码。归档失败保留未完成投影，不能伪造已交付。
- 下线前备份控制库、各实例执行库和归档；不迁移或删除旧 Report/HR 业务库。回退平台程序前保留新增表，旧 general 入口仍有显式适配；不要删除新平台持久绑定。

## 私有包和分发

公共仓库只包含中立 SPI、注册/调度/传输、合成 fixture。`materializeExternalModule` 接收经审查文件白名单及独立生成文件，写入新目录并输出逐文件摘要。`verifyExternalModule` 在导入前校验库存和所有列出的字节；部署镜像还应只包含库存文件和锁定依赖，避免未列明动态依赖。Python 的完整 lock/镜像 digest 与 Kernel 制品摘要是 Release 必填部署证据，不能使用本机绝对路径作生产配置。

本地实际适配代码和验证记录保存在根 `.private-agent-modules/`（Git ignore）；不是公开分发制品，也不是生产安装。原 Report/HR 源项目保持不变。
