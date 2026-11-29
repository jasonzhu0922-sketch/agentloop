# 内核构建与消费方验证（2026-11-28）

结论：当前工作区内核已构建并安装到 data-agent、report-agent；总构建、全部 workspace 类型检查及两个消费方应用回归通过。Desktop 全套通过。内核及 Multi Runtime 完整测试仍有失败，不能认定全量验收通过。

## 构建与安装

- 源码：AgentLoop 当前工作区，HEAD `9327a5ea88a7198be5c890cf8090b46429a1bc8e`，包含原有未提交修改；不是纯 HEAD 发布包。
- 包：`zhujun-agentloop-0.1.0-kernel-a1603b9a7ff6.tgz`。
- SHA-256：`a1603b9a7ff6df2e1e262c865eaf9bc1927b7c575fad6e84a950fbf265760673`。
- 该包与 data-agent 原 `json-read-a1603b9a7ff6.tgz` 字节一致。data-agent 本轮统一了命名和来源记录；report-agent 从 `skill-lifecycle-77136aab101e.tgz` 更新到本包。
- 两个消费方的 vendor、package.json、package-lock.json 已更新，实际 node_modules 安装完成；各自的 416 个 dist 文件逐一与本次 build 核对一致，224 个公开导出可导入。
- 两个消费方均保留 vendor 固定包模式，没有切换到相邻源码软链接。原有 dirty/untracked 文件保留；未提交、推送或部署。
- 来源及源码 SHA-256 记录：两个消费方 `vendor/kernel-update-20261128-provenance.json`。

## 本轮构建修正

根 `npm run build` 引用了不存在的 `apps/agentloop-app/web`，阻断后续 Desktop 等组件构建。现从总构建移除退役 Web 阶段，加入 `build:multi-runtime`（Multi Runtime 以 Node 原生 TypeScript 运行，构建验证为 typecheck）。遗留独立脚本不在本轮整理范围。

Multi Runtime 的 AIHOT 测试直接导入 kernel src，使宿主 strict 类型检查跨越公开包边界。改为已导出的 `@zhujun/agentloop` API；另将测试对象的必选属性 delete 改为解构构造，行为不变。没有降低 strict、放宽评估或删除失败断言。

## 验证结果

| 范围 | 结果 |
| --- | --- |
| 根总构建 `npm run build` | 通过，覆盖 kernel、identity、artifact-preview、skills、plan-template、memory、connector-sdk、local-runtime、Desktop、Account Service、3 个 Connector 和 Multi Runtime 类型检查 |
| 根 `npm run typecheck` | 全部 workspace 通过 |
| 内核新契约专项 | 81/81：目标评估、轻量产物交付、文件读取、表格工具、Skill 指令生命周期 |
| 内核完整测试（允许端口和系统 sandbox-exec 后重跑） | 1719 通过，22 失败，2 跳过，共 1743 |
| Desktop 全套 | 225/225，含会话、账户隔离、打包和更新机制等测试 |
| Local Runtime 全套 | 127 通过，1 跳过；跳过项为真实 Factory reopen/browser-ready 合同 |
| Multi Runtime 完整套件 | 237 通过，30 失败，共 267 |
| Multi Runtime 默认核心合同 | 10/10；云端边界 5/5；部署路径 2/2 |
| Multi Runtime 会话 | 34/34 |
| Multi Runtime Chrome Web 冒烟 | 1/1；真实 Chrome + Web，API/Router 响应为测试 fixture，不是真实模型端到端 Run |
| data-agent | 类型检查；Node 应用 108/108；JSON 读取 4/4；运行状态 6/6；Redis 事件 4/4 |
| data-agent Python | 网关共 266（13 跳过）；目录共 56（2 跳过）；均无失败 |
| report-agent | 类型检查；Node 61/61；Python 报告 34/34 |
| Memory | 244/244 |
| Identity | 7/7 |
| Account Service | 2 通过、2 跳过（真实 PostgreSQL v1/v2 切换） |
| Artifact Preview / Skills / Plan Template | 17/17、5/5、13/13 |
| 内核发布机制回归 | 1/1；临时渠道发布/切换、独立安装与消费方 npm ci 合同 |

完整套件与专项有重叠，不应累计为独立测试总数。初次受限沙箱测试中的 listen EPERM 和 sandbox-exec 拒绝已通过放开相应测试环境复核；上述完整内核结果来自复核，剩余失败不能归咎于沙箱。

## 尚未通过的完整套件

内核失败包括严格 schema 属性顺序断言、结构化工具候选的评估投影、产物状态与旧回执预期、缺失文件 append 错误契约、目录授权断言、无进展终态、TiDB 迁移断言、PDF 字体指令、受保护 Skill 上下文预算、Skill discovery/package 评估、缺失 Skill 目录、旧 `TIDB_IDENTITY_SCHEMA_SQL` 导出引用、work-product replay 等。既有工作区有大量修改，本轮没有基线 A/B，因此没有将这些失败一概标为历史问题或全部定性为内核回归；具体语义修复仍需逐项追踪。

Multi Runtime 30 项失败分组：

- AIHOT 清单快照 1 项：实际新契约增加 effect、schema、serialization 等字段，快照未对齐。
- 身份/HTTP 4 项：旧测试使用 Router 本地 IdentityService；当前 Router migration 0006 移除本地账户表，报 `no such table: mr_identity_users`。实际 Router main 使用 RemoteIdentityService；本轮未通过重建本地账户表来绕过账户服务边界。
- 部署拓扑 5 项：Compose 要求明确的 `AGENTLOOP_RUNTIME_REDIS_URL`，旧夹具缺少它。
- 终态文案 1 项：round-limit 期望文案与当前输出不同。
- 生产运维 19 项：旧 PostgreSQL 发布路径按设计拒绝处理 native Runtime state，提示使用迁移 runbook；本轮未取消这个保护。

以上是直接错误及源码对应关系，不能替代真实生产迁移验收。失败详情保留于证据目录的 failure-summary.txt 和原始日志。

## 运行生效边界

本轮没有重启既有 data-agent（8810）、report-agent（8820）、账号服务（8795）或已安装的玄武 Desktop。发现运行进程均早于本轮安装，不能将磁盘上的 node_modules 更新当作进程已重新加载。Desktop 已安装进程使用 Application Support 下的发布 payload，也不等同于当前源码构建。Multi Runtime 未在本轮启动长期拓扑。

没有进行新的真实模型 Run、业务数据库查询、Desktop 原生安装/更新、真实 PostgreSQL cutover、云部署或容量验收。上述 Chrome 冒烟与测试中的 Run 使用 fixture/scripted model；不能据此声称真实模型端到端交付通过。

## 证据

本地目录：`/Users/zhujun/coding/agentloop/.workspace/kernel-update-20261128/`（Git 忽略）。

- `build-final.log`、`typecheck-final.log`：最终构建和类型检查。
- `provenance.json`、`consumer-installed-verification.json`：包哈希、源码哈希、安装文件逐项核对。
- `test-summary.json`、各组件 `*-tests.log`：测试结果。
- `kernel-tests-unrestricted.log`、`multi-runtime-tests.log` 及对应 `*-failure-summary.txt`：完整失败记录。
- `multi-runtime-contracts.log`、`multi-runtime-conversation.log`、`multi-runtime-web-smoke.log`：核心合同及 Chrome 冒烟。
- Web 截图：`/tmp/agentloop-cloud-only-web.png`。
