# 通用助手管理与 MCP 绑定：2026-12-06

默认通用助手此前只通过兼容目录返回给用户，没有持久化的 Agent manifest。因此它不能出现在 Agent 管理中，也不能保存 `mcpServerKeys`。统一 MCP 目录启用后，Host 按 `general-agent` 选择服务，缺少选择便得到空集合；测试实例选择并不承担授权或绑定功能。

## 实现与兼容契约

- Router 从受信任的 Runtime 配置登记通用助手的真实 manifest，以及 `agentloop.builtinAgent/v1` 管理记录。登记幂等，只在首次登记写审计；重启不覆盖 MCP 选择或用户撤权。
- Agent 详情复用现有 `agent-settings` 和 MCP 保存协议。内置助手显示实际 Runtime ID；新增、修改后重启 Host，取消选择继续由现有 MCP stamp 守卫立即阻止后续调用。
- 保留 `general-agent / legacy-general-v1 / legacy-general` 的执行 scope。v1 dispatch、原有 owner、工作区、附件和旧 Run 控制身份保持原值，没有创建虚假的 v2 Release 或 Deployment。
- 已有显式管理的通用 Agent 不被默认登记覆盖；`legacyGeneral=false` 不登记内置助手。没有注册内置助手的旧调用方仍保留原有兼容行为。
- 原有默认用户访问保持可用，管理页显示默认选择；显式撤权持久化，并阻止后续任务、旧会话追加和 Router Run 控制访问。已运行的 v1 Run 没有 v2 的逐步骤用户授权检查，不因用户撤权而自动停止。MCP 服务撤权仍在每次 MCP 调用前检查。
- 内置兼容 Host 不支持管理端的 Skill 筛选和存储迁移，因此详情不展示这些控件，服务端也明确拒绝这类配置变化，避免保存无效策略。Skill 仍由原部署加载。
- 没有改动内核、Prompt 编码、供应商协议、工具 schema 或工具排序。添加或撤销 MCP 按原有工具目录语义生效，不冻结旧工具以维持缓存。

## 实际本地环境操作

当前 Router 使用 PostgreSQL。操作前核对两台通用实例及任务终态；库内有 11 条 completed、2 条 failed assignment，没有进行中的任务。

登记后的配置：

| 项目 | 值 |
| --- | --- |
| Agent | `general-agent` / 通用助手 |
| Runtime | `general-01`、`general-02` |
| MCP 选择 | `amap-mcp` / 高德地图 |
| Agent 配置 revision | `1` |
| 统一服务目录 revision | `3`，未修改连接与凭据 |

变更前的 manifest、内置登记和 Agent 配置备份保存在应用的 `data/private/general-agent-mcp-binding-before-1796524668604.json`，文件权限 `0600`，不包含 MCP 凭据。

操作时本地 Router、Web、Host 已停止。已启动两台通用 Host、Router、Web 和原账号服务，并在最终回归后确认无活跃 assignment，再重开本任务的 Runtime 启动器加载最终实现。账号服务源文件未由本任务修改。

两台 Host 启动日志均报告 loaded 1、failed 0。通过两台实际 Host 的 `/v1/integration-probes` 分别测试已绑定的高德配置，均在 `tools/list` 阶段成功，各发现 15 个工具，协商采用 `2025-03-26`。未执行业务 MCP 工具或真实模型 Run。

## 验证

入口：`apps/agentloop-multi-runtime/tests/builtin-general-management.test.ts`，已纳入 `test:contracts`。

覆盖实际 Router 可执行入口自动登记、SQLite 关闭重开、幂等注册、已有显式 Agent 和禁用兼容模式、默认与显式访问、旧会话和 v1 Run 身份、HTTP 管理保存、真实 Host MCP 加载与工具调用、Run planner 工具目录、立即撤权，以及旧历史无 session 记录时的授权检查。

浏览器隔离验证使用真实 Router、Host、Web 和本地 MCP 服务：打开 Agent 详情、勾选高德、保存、刷新后确认仍勾选；桌面 1440×1000 和手机 390×844 截图已人工查看，未发现横向溢出或页面脚本错误。证据位于 `docs/verification/builtin-general-20261206/`。这些截图使用隔离测试账号，并非当前用户的已登录页面。

`npm run test:contracts --workspace agentloop-multi-runtime` 全部 36 项通过。相关 Agent 平台、HTTP 授权、MCP 集成、连接测试、业务 Agent 目录和运行设置回归均通过。固定前缀、长历史前缀及代理契约回归通过。Multi Runtime TypeScript 检查与 `git diff --check` 通过。

本轮验证了 Multi Runtime 的注册、配置、兼容执行和 MCP 消费路径。没有修改或运行 data-agent、report-agent、hr-agent 的独立服务，也没有对 Desktop 执行完整人工验收；不能据此宣称这些应用整体兼容验收通过。高德真实模型选工具和业务结果质量仍未验证。
