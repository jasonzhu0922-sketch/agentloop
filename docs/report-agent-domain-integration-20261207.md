# Report Agent 领域模块接入（2026-12-07）

## 结果与边界

本机 Multi Runtime 平台已注册并激活 `report-agent` 的独立业务模块，用户首页 `http://localhost:5174/` 中已实测出现 Report Agent，点击后进入独立工作区。没有启动原 Report 应用，也没有迁移其 Web、HTTP 服务、账号体系、历史库、模型配置或 vendor 内核。

模块的唯一维护源码现位于 `apps/agentloop-multi-runtime/agents/report-agent/`；业务代码已迁入该目录，打包、测试和运行不再读取旧应用仓库或依赖历史私有包。只包含 5 个声明包（禁入供应商报告、企业信息查询、人事报表、账套目录、预付超期报告）、Python 报告运行库、规划上下文及固定系统规则。`hr-report` 是 Report 的报表 Skill，不表示 HR Agent 被接入。

## 本机部署

- 当前 Release：`report-headless-20261207-r1`；Host：`report-03`，端口 8796；存储域：`report-local-v1`。
- 模块源码：`apps/agentloop-multi-runtime/agents/report-agent/`，入口 `module.mjs`；规则直接编辑 `src/report-system-prompt.mjs`。
- 当前部署产物：`apps/agentloop-multi-runtime/data/report-agent/releases/headless-20261207-r1/`，清单 SHA256 `1e7c5dc8a7549e1b8f53fb2db9f610380750f5014870bb7f9c540a2d2dba1e8f`。部署快照可由本仓库源码重建。
- 模块源码进入本仓库版本管理；构建产物、连接配置与凭据保留在忽略目录。连接配置沿用原报告业务连接，但没有执行真实业务取数验收。
- 独立 Python 环境：`apps/agentloop-multi-runtime/data/report-runtime-python/`。
- 部署文件：`apps/agentloop-multi-runtime/data/private/report-agent/{platform.json,host.json}`。
- 平台 `.env` 已配置 `AGENT_PLATFORM_CONFIG_PATH`、`AGENT_HOST_CONFIG_PATHS` 和独立服务身份引用；原环境文件备份在部署私有目录。
- 模型：跟随平台最新目录，不再由 Agent Release 的旧 revision/modelKeys 限制；Run 在首次调用时固定自己的 revision。没有复制原 Report 模型配置。
- 旧 `report-01`、`report-02` 已标记 offline；注册过的不可变版本保留。已有通用助手授权、历史会话和执行池沿原路径使用。

Router 心跳是当前进程内的租约。数据库 `mr_runtime_nodes.status/last_heartbeat_at` 不代表当前心跳状态，不能用离线构造的 ControlPlaneStore 判定当前实例就绪。实际 Host 能力接口、Skill 上报和浏览器可见性已检查。

## 契约与兼容措施

- 不改 AgentLoop 内核、Router 业务分支、公共 API、事件或产物协议。通过现有 AgentModule SPI 和平台 Host 接入。
- 发现/规划按实时平台 Skill 授权过滤，工具副作用前再次检查；目录仅作为已授权报告的源证据能力。
- 命令只允许已授权包声明的动作，匹配 Runtime 的 Skill/action 证据身份。原应用可用的任意 workspace 辅助脚本首期未开放。
- Report 规划模型包装追加规则时同步维护 `systemPromptSections` 和完整内容摘要；估算、请求日志和实际调用使用同一变换。
- Python executable alias 在内核中规范化后，显式保留独立解释器的库路径与沙箱只读库根，避免 venv 依赖丢失。
- 本机启动器新增可选 `AGENT_HOST_CONFIG_PATHS`；缺省为空，旧通用助手启动路径不变。业务 Host 有独立工作空间、catalogue、Redis namespace 和服务身份。

## 已执行验证

- `npm run typecheck --workspace agentloop-multi-runtime`：通过。
- 仓库独立模块接入测试：2 项通过（默认使用本仓库源码，不再要求 `REPORT_MODULE_SOURCE`）；包内容边界、Runtime 装配、Skill 授权与撤销、声明动作许可、OS 沙箱内 mock DOCX 生成（明确 `dataMode=mock`），两模型协议实际 SDK 发送体。
- `prefix-cache-contract`、`history-prefix-contract`、`local-deployment-paths`：共 38 项通过。
- 平台跨进程、受众边界与 Prompt 代理：12 项通过（本机监听需沙箱网络许可）。
- 人事报表 Skill 的 Python 回归：28 项通过。
- 本机 Host 能力接口：13 项 Skill（8 项平台包 + 5 项报告包）；Report 用户过滤只返回报告域包。
- 浏览器：原登录账号刷新后助手弹窗出现 Report Agent，切换后显示“和Report Agent一起开始”，独立会话空间可用。

真实模型与业务报告交付尚未验收。自动审批拒绝代当前登录账号提交一次只读目录任务，理由为集成请求不足以授权代用户发起模型/工具执行；已向用户请求这一具体操作授权。未绕过审批，未提交其他入口的模型任务，也未查询员工或财务数据。生产、Desktop 与原独立 Report 应用未做回归，原应用源码未修改。本轮未再次发起真实模型任务；先前提交请求仍未获用户明确授权，未绕过审批。

## 独立源码迁移

入口及所有 180 个业务源文件已迁入 `apps/agentloop-multi-runtime/agents/report-agent/`，另外提供 README。原示例入口已删除，只保留指向唯一源码的说明。打包 CLI 改为只接受新产物目录，不再接受旧仓库路径、读取旧 `src/agent.ts` 或提取其 Prompt。`npm run package:report-agent -- <新产物目录>` 从本目录构建；`npm run test:report-agent` 默认执行且不依赖外部源码。类型检查覆盖本模块 TypeScript 文件。

已用本仓库源码重新打包、注册、启动 `report-03` 并激活新版本；截图账号授权列表仍包含通用助手与 Report Agent。新 Host 能力和 Skill 上报已核对，Web 请求模块入口及 TypeScript 源码均返回 404。本轮保持原模块 API、Skill 名称/声明、结果格式、权限规则与报告域 Prompt，未修改内核。未迁入原应用服务器、前端、账号或旧 vendor 内核。真实模型与实际报告交付、生产、Desktop 仍未验收。

## 模型共享与部署详情 Tab

按用户要求取消 Agent Release 固定模型策略：业务 Host 与通用 Host 均读取平台当前目录；前端模型列表、Router 任务准入/调度及 Host 执行检查同步移除旧发布清单限制。已开始的 Run 保留调用 revision，恢复时可取回历史目录，凭据仍按现有轮换契约更新。数据库里的旧发布字段作为历史元数据保留，不再决定中央目录访问。没有中央模型服务的嵌入测试/部署仍需提供自身模型目录。

Agent 详情改为概览、模型、配置、能力目录、部署版本五个 Tab，切换保留表单数据，支持方向键/Home/End，标题与导航固定、内容独立滚动；模型 Tab 展示平台目录和默认模型，部署表不再暗示旧模型清单生效。

验证：Multi Runtime 类型检查通过；模型目录/准入/调度、Run revision 保留、凭据轮换、跨进程 Host 和 Tab 浏览器测试通过；Prompt 代理 8 项与本机路径 2 项通过。PostgreSQL 专用模型目录并发测试未配置测试库而跳过。本机平台已重启，Report Host 实际模型列表与平台 revision 6 的 3 个模型完全相同。未向真实供应商发送模型请求，未做业务报告交付、Desktop 或生产验收。

## 常规启动漏启 Report Host 修复

复现：日常 `node scripts/start-local.mjs` 启动时，启动器在读取 `.env` 前就计算 `AGENT_HOST_CONFIG_PATHS`，而后续 Router/Host 子进程会各自合并文件环境。因此模型目录在平台数据库中正常存在，但 Report Host 没有启动，用户 `/v1/models?agentId=report-agent` 聚合实例失败返回空列表，能力目录也显示离线。此前带 `--env-file=.env` 的验证避开了该缺陷，不能代表日常启动路径。

修复：`local-launch-environment.mjs` 在启动器计算端口、Host、路径和默认值之前加载应用 `.env` 与显式 provider 环境文件，显式进程环境优先；子进程继续通过原有角色过滤移除账号管理和 Router 数据库权限。模型目录仍来自平台数据库，本修复没有把模型清单写入 `.env`。

验证：普通 Node 子进程启动回归、覆盖优先级与子进程权限边界共 5 项通过，Multi Runtime 类型检查通过。确认没有运行中任务后，用不带 `--env-file` 的日常命令重新启动，实际启动 3 个 Host，包括 `report-03:8796`。当前登录用户切入 Report Agent 并展开模型下拉框，实际看到百炼 DeepSeek 4.1 flash、百炼 DeepSeek 4 pro、百炼 QWen 3.8 flash，当前选中 QWen。未由本次验证发起模型任务或业务查询。

## 当前实例能力与历史部署

能力接口以平台注册的当前 Release 归属标记实例；仅探测当前版本实例的能力。历史实例只返回部署元数据，不读取或混入其能力。停用或离线不会改变当前版本归属，版本切换后按新的当前版本更新。

能力 Tab 仅显示当前版本实例；部署 Tab 分为“当前部署”和默认收起的“历史部署”，旧版本、实例及回退操作保留。新前端读取旧接口时按现有快照的当前实例 ID 筛选，不展示所有历史实例。不会因当前离线而回退到旧能力。

验证：当前/历史实例、当前离线、停用、版本切换、历史默认收起/展开、未发布目录与桌面/窄屏浏览器检查通过（2 项端到端测试），类型检查通过。内置通用助手仍按其当前池列出实例；未改执行权限、Skill 协议或历史 Run 绑定。
