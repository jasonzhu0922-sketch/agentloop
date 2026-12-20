# Runtime 启动遇到退役 Run 的修复（2026-12-17）

## 问题与行为

Multi Runtime 工厂启动时把持久化 executor 账本的全部 Run ID 交给 `reconcileInterruptedRuns`。原 `recoveryScope` 对每个 ID 调用执行协议检查，连已经结束的旧 Run 也检查；任一 `retired_execution_protocol` 异常都会中断 Host 启动。单宿主的全局扫描还可能把旧协议 Run 带入普通中断处理。

现在先核对 Runtime 所有权，再仅对 running Run 做协议检查。仍在运行的退役 Run 通过现有 terminal commit 结束为 failed，错误码为 `RETIRED_EXECUTION_PROTOCOL`，同时写入包含 `retired_execution_protocol` 与所需协议的 run.failed 事件。此前已有的 output 原样保留，Canonical 历史、Results 和 Action 效果记录保留，不转换旧执行协议，也不调用模型或重放工具。已结束的历史 Run 不再参加执行协议准入。

当前协议 Run 继续走既有中断检查点／HIL 恢复流程。直接执行或恢复旧 Run 仍返回原来的 409。其他 Runtime 所有权冲突和当前协议宿主预算配置冲突继续抛错，不按退役处理。批量返回计数包含本次明确退役的 Run，重复扫描不重复提交。

## 影响范围

- 公共方法签名不变；统一影响 reconcileInterruptedRuns、reconcilePlanningRecoveries、reconcileRunInputs。
- Multi Runtime 工厂及 main.ts 的启动扫描直接使用该边界；无需在各 Host 添加异常吞掉或旧协议回退。
- Local Runtime／Desktop 的 API、工具、Prompt 布局和供应商请求不变；没有调整默认配置或正文生命周期。
- data-agent 的 src/agent.ts 也调用启动扫描，但其当前依赖是单独固定的 vendor tgz；本次未更新安装包、未验证其业务链路。

## 验证

- 内核构建通过，仓库 packages/agentloop/dist 已更新。
- 9 项内核定向回归通过：single-execution-entry 与 startup-protocol-reconciliation。覆盖全局／显式／Runtime 自动范围、Canonical 生成前的旧 Run、旧终态 Run、当前协议中断、旧 Results 精确读回、未知写入效果保持、重复启动、所有权与配置冲突。
- 4 项真实工厂回归通过，含 SQLite 和独立临时 Redis（AOF、appendfsync always、noeviction）的旧 Run 混存、Host 重开、当前 HIL 继续完成，以及第三方模块与授权目录路径。
- runtime-records-contract 的 4 项 SQLite／Redis 所有权与完整 HIL 重开定向回归通过。
- Multi Runtime、Local Runtime 和 Desktop 源码类型检查通过。
- 新增启动回归已接入常规 kernel 测试清单。本次未运行全量套件，未做真实模型业务验收，未重启现有用户服务。

## localStorage 警告

独立运行 `node --trace-warnings --input-type=module -e 'await import("docx")'` 能复现警告，栈定位在 docx/dist/index.mjs 的 deprecation 配置读取 global.localStorage；进程退出码为 0。它与旧协议导致的启动异常分别发生，本次未修改 docx 或添加 localstorage-file。
