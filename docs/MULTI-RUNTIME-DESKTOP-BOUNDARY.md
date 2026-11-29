# Multi Runtime 与 Desktop 的应用边界

2026-11-28 已完成真实 Web、真实模型、双 Host 与 Redis/TiDB 历史实测：云端应用主链路通过，CSV/HTML 混合正式交付未通过。详见[真实运行验收](MULTI-RUNTIME-LIVE-ACCEPTANCE-20261128.md)，不能用 mock 冒烟结果替代该业务结论。

2026-11-28。Desktop 是唯一设备端宿主；Multi Runtime 负责云端会话和 Runtime Host 调度。代码复用通过内核、公共 Local Runtime 包和会话展示组件实现。

## 当前执行链

```text
Web → Router → Cloud Runtime Host → AgentLoop kernel
Desktop → @zhujun/agentloop-local-runtime → AgentLoop kernel
```

Desktop 管理本机账号隔离、模型和凭据、Skills、MCP、Connector、Memory、目录授权、文件与本机 Runtime 生命周期。Multi Runtime 的 Web、Router、Host 独立部署，云端 Host 共用执行状态域和工作目录；每个 Run 由单一 Host 执行。

## 已退役的旧应用链

移除 `apps/agentloop-multi-runtime/local-agent-runtime`、独立托盘/安装器源码、安装包构建与发布脚本、设备注册和 session API、反向 WebSocket 控制、Web 本机设置与执行选择、`strict_local` 直连控制和旧 Agent 下载页面。开发启动器仅启动 Router、Web、Cloud Hosts。

Desktop 的 Python 打包实现和依赖清单已迁入 `apps/agentloop-desktop`。公共 `packages/agentloop-local-runtime` 继续保留，Desktop 不依赖已退役目录。Multi Runtime 的开发 Host 工具预检仍属于云端开发启动器。

HTTP 任务构造、Router service、持久调度和 Cloud Host 均拒绝旧设备目标及本机能力输入。`/v2/tasks` 使用 `executionTarget.kind=cloud_pool` 和 `dataPolicy.mode=cloud`，模型来自云端 Host。Router 的云端附件 broker 仍负责资源归属和受控导入。

## 历史与升级

不可变迁移 ledger 和早期设备 DDL 保留，以支持原数据库按原校验和升级；保留 DDL 不代表设备服务仍然可用。旧设备记录、task、assignment、文件和历史执行位置不删除、不改写。旧本机会话不能继续执行，也不能借相同消息 ID 转为云端任务。历史字段 `local`、`strict_local` 仅用于忠实展示已有记录。

源码目录中的旧本机配置及未跟踪文件已保存在本机 Git 忽略的 `.workspace/retired-apps/multi-runtime-local-agent-20261128/`，不随提交分发。现有安装设备和服务器文件不受源码操作影响。旧 Agent 数据没有自动迁入 Desktop；迁移前须确认账号归属、凭据、目录授权及历史产物路径，不可只复制数据库并宣称完成迁移。

Web 继续托管 Desktop 的 `/downloads/desktop/` 与 `/desktop-updates/`，它们与旧 Agent 的下载清单、设备连接协议独立。

## 未来远程执行

目标链路为：

```text
Multi Runtime Web → Router → 已授权接入的 Desktop → 本机 Runtime
```

当前尚未实现。后续协议必须明确 Desktop 设备身份与账号绑定、设备端启用和撤销、允许调用的 Runtime 和能力、任务准入与幂等、取消及断线后的不确定结果、事件与产物读取权限。Desktop 保持本机权限与执行状态权威，Router 不继承设备上的全部凭据或目录授权。远程功能应作为 Desktop 的可选接入能力，不另建第三个设备宿主，也不复用旧 Agent token 冒充 Desktop 授权。

## 验证

`cloud-only-boundary.test.ts` 覆盖旧能力在落库前拒绝、同消息幂等、历史本机会话不能溢出到云端、旧 API 与页面不再提供服务、Host 拒绝绕过 Router 的本机派发。Desktop 的打包回归覆盖迁出的 Python 和 Node 工具依赖。

代码与测试通过不等同于已发布、安装或完成真实模型业务验收；本轮不自动部署、卸载旧 Agent 或重启生产服务。

本轮检查结果：

- `npm run test:contracts --workspace agentloop-multi-runtime`：原合同 10/10、新增退役边界 5/5 通过。
- Desktop 打包相关五个测试文件合计 26/26 通过，覆盖迁出的 Python 校验、Node 依赖和安装器打包约束。
- `npm run test:web-smoke --workspace agentloop-multi-runtime`：隔离 Chrome + 模拟 Router，上传附件、提交 cloud_pool 任务、终态回复及 390px 布局通过；没有设备接口请求。此测试不调用真实模型。
- 完整 Multi Runtime 套件：265 项，235 通过、30 失败。修改前 HEAD 的独立快照为 433 项、57 失败；测试总数变化来自旧 Agent 测试退役与新增边界测试。当前 30 个失败测试名称均包含在修改前失败集合中，没有观察到新增失败。
- 全仓 typecheck 仍失败：包括既有 `cloud-model-config.test.ts` 的 delete 类型约束，以及内核 human-loop/run-service/runtime-records 等类型错误。与修改前快照按文件和 TS 错误码比较，没有新增组合。未修改这些无关内核实现以掩盖失败。
- Shell/JavaScript 语法、`git diff --check` 通过；原设备 DDL 内容保持，原有其他工作区改动已逐项核对保留。

日志留在本机 `/tmp/multi-contract-verified.log`、`/tmp/desktop-packaging-final.log`、`/tmp/multi-web-verified.log`、`/tmp/multi-full-completed.log`、`/tmp/multi-baseline-full.log`；这些日志不是发布或生产验收证据。
