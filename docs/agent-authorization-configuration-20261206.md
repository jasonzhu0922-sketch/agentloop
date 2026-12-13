# 用户 Agent 授权与 Agent 配置（2026-12-06）

## 操作方式

用户详情的“Agent 授权”和访问授权页只展示 Agent 勾选清单，一次保存此用户可使用的多个 Agent。页面没有 Agent 下拉选择、存储位置、Skill 清单或“允许全部 Skill”等用户级字段。取消勾选即撤销后续访问和执行；尚未发布的 Agent 允许预先授权，不要求用户等待 Skill 初始化。

“Agent 管理 → 详情”统一维护存储位置和 Skill 范围。存储位置从已经注册、对应当前版本的部署中选择；不能从网页填写任意磁盘路径或假装创建了新存储。Skill 范围从 Agent 实际加载的清单勾选，也可全选当前清单、清空或选择包含后续新增能力的全部范围。设置保存后，已获得该 Agent 授权的用户按统一范围使用能力。

## 唯一能力来源

Agent 创建时加载的集合仍是 **Agent 自带 Skill + Host 的内核 Skill**。Host 已通过 `bundledSkillDirectories()` 加载内核包；`createAgentRuntime` 合并模块带入的目录与包根目录，不覆盖 Host 的集合。同一路径去重，包检查与重名冲突处理仍由 SkillService 负责。

创建完成后从同一个 SkillService 的实际加载结果生成名称和说明，通过 `/v1/internal/agent-skills` 在 ready 心跳前自动同步给 Router。此接口验证 Host 服务凭据和完整执行绑定，不接受正文、路径或凭据。不存在另一套人工发布清单。元数据按 Agent/Release 持久化，同版本不同实例能力漂移会拒绝同步。

## 服务端契约与持久化

- `/v1/platform/admin/user-agents` 接收用户身份、选中的 `agentIds` 和可选 `expectedAgentIds`，批量保存或撤销 Agent 使用权限；不接收存储和 Skill 参数。保存先校验整个清单，再在同一事务内更新权限和审计，错误不留下部分结果。旧快照覆盖会被拒绝。
- `/v1/platform/admin/agent-settings` 保存 Agent 的存储选择、Skill 范围、配置 revision，并可带当前 Release 校验。只能选择已注册部署与实际 Skill；错误名称、未部署存储和过期 revision 会拒绝。
- `agent-access` 和 `agent-settings` 复用平台记录表，无数据库表结构迁移。管理快照新增 `userAgentAccess`（包含旧授权投影）和 `agentSettings`，保留原 `grants`。
- 新授权用户运行时由 Agent 配置选择数据域，默认采用部署默认值；多个域未确定默认时运行拒绝，不随机选一个。已有会话和 Run 沿原执行绑定访问，不随配置变化搬迁数据。实际调度回归覆盖切换后新会话进入新实例、旧会话继续回到原实例。
- `moduleAccess` 读取当前 Agent 范围。Agent 范围收紧后，下次 Skill 解析和原模块的执行授权检查会读取更新结果；用户取消 Agent 勾选后，原运行的后续检查也拒绝。

## 旧数据与代理兼容

旧 `AgentGrant` 和显式域/Skill 的 `/grant` 接口保持原语义。旧授权仍固定在原数据归属，原有较小的个人 Skill 范围与 Agent 全局范围取交集；保存未改变的 Agent 勾选不悄悄扩大旧权限。通过旧 API 显式修改时保留其固定域和粒度语义；通过新清单撤销/重新授予时使用 Agent 统一配置。部署初始化会同时检查两种授权记录，重启不会复活新页面已经撤销的权限。

旧 Host 仍可运行，不强制新增报送字段。新 Host 遇到没有清单接口的旧 Router 会明确记录兼容提示，继续原执行路径，并在后续心跳尝试同步。用户勾选清单不依赖 Skill 元数据；Agent 管理页在元数据尚未同步时如实提示初始化状态。

没有改变模型 Prompt 布局、工具顺序或历史投影。全局收紧 Skill 和用户撤权均读取当前状态，不为前缀缓存保留已撤销权限。

## 验证与边界

以下回归合计 69 项全部通过，无跳过；Multi Runtime 类型检查及 `git diff --check` 通过。

| 检查 | 结果范围 |
| --- | --- |
| `agent-authorization.test.ts`（10 项） | 用户预授权、清单整批校验、过期覆盖、管理员边界、共享 Skill 范围、真实调度的存储切换及旧会话绑定、撤权、旧 API 和重启兼容 |
| `agent-platform.test.ts`、`agent-runtime-factory.test.ts`（8 项） | 调度与历史绑定、模块/内核 Skill 集合合并、租户隔离、真实内核运行 |
| `agent-skill-inventory-http.test.ts`（2 项） | 真实内核 Skill 包和合成业务包创建 Runtime、认证 HTTP 自动同步、管理快照、用户只选 Agent、Agent 统一 Skill 配置、合成模型 Run、全局范围更新和用户撤权、新旧 Router 兼容 |
| `user-management.test.ts`（3 项） | 临时账号服务 → Router → 浏览器：多 Agent 勾选、未发布预授权、保存回显、另一入口撤权、Agent 管理设置保存及执行端读回、桌面/移动端、共享模型控制台兼容 |
| `agent-platform-http.test.ts`、`prompt-prefix-proxy.test.ts`（10 项） | HTTP 授权、原运行绑定与新旧 Prompt 代理契约 |
| 内核 `prefix-cache-contract.test.ts`、`history-prefix-contract.test.ts`（36 项） | 两协议实际发送、Skill 更新/撤权、历史与 Runtime 权威、usage 兼容 |

截图：[用户授权桌面](verification/agent-authorization-20261206/desktop.png)、[用户授权移动端](verification/agent-authorization-20261206/mobile.png)、[Agent 管理桌面](verification/agent-authorization-20261206/agent-management-desktop.png)、[Agent 管理移动端](verification/agent-authorization-20261206/agent-management-mobile.png)。桌面 1440×1000、移动端 390×844 均已查看，表单可保存且无横向溢出。

本次改动在 Multi Runtime 平台和测试，不修改 AgentLoop 内核、Desktop、Local Runtime 或 HR/Report 私有实现。未重启现有服务、写入当前环境数据库或上线。测试中的业务包与模型明确为合成数据；HR/Report 私有业务包、连接器权限和真实供应商 Run 仍未验收。存储选择只在已部署位置间决定后续新授权会话的归属，不执行旧数据迁移。
