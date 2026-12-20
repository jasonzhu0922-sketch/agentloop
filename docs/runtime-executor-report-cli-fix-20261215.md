# Report 共享 CLI 启动失败修正

## 问题与首次断点

用户在启动 report-06 时遇到 `runtime_executor_check_failed:markitdown:exit=71`。用该实例的实际 Python 配置复现：沙箱外 `markitdown --version` 为 0，沙箱内为 71；系统错误为 `sandbox-exec: execvp() ... failed: Operation not permitted`。

Report 的主解释器来自 `data/report-runtime-python/bin/python`，而 markitdown 命令来自 `data/local/runtime-tools/bin/markitdown`，脚本 shebang 使用后者自己的 Python。标准准备逻辑只收集主 Python 和模块显式目录，虽然已经解析出声明命令的位置，却没有授权命令文件及其独立环境。第一个断点在系统启动该命令之前，不是 markitdown 业务运行报错，也不是用户缺少授权。

上轮完整工具链检查采用通用 Runtime 的共享 Python，主环境恰好覆盖了 markitdown 的安装目录；未覆盖 Report 主环境与共享 CLI 的组合。这是上轮兼容验证的缺口，不能以当时通过的通用环境检查推断 Report 启动可用。

## 修正

在 `prepareRuntimeExecutor` 中统一处理声明命令：

1. 为可信命令入口增加精确只读范围，不授权命令文件的任意父目录。
2. 有界读取操作系统 shebang 头，识别绝对解释器及常规 env / 未加引号 env -S 形式。
3. Python console script 按其所属解释器探测安装与模块目录，并在当前准备调用内复用相同入口的探针。
4. 保留主 Python 绑定和 CLI 原始启动路径，不把共享命令改成由 Report Python 强行运行，不复制或重写脚本。
5. 保留系统沙箱、原有命令预检、后端兼容和真实启动检查。不能识别或尚未声明的依赖仍需宿主补齐，并由实际检查决定是否可用。

启动失败继续保留原消息前缀，补充 `reason` 及有界 `AppError.details`：实例、后端、命令、退出码、signal、timeout 和 stderr 长度/hash。权限错误分类是诊断信息，不据此补造 Action 的未启动或无效果证明。诊断不包含 stdout/stderr 正文、凭据或私有推理。

没有增加 markitdown 或 Report 专用内核判断，没有跳过失败检查，没有放开整个 home、仓库或账户目录。

## 消费与兼容影响

- 公共配置、工具名称和入参保持不变；新增逻辑属于受信宿主准备阶段。
- `runner` 后端保留原有 transport，不在本机额外探测其远端 CLI 环境。
- 旧命令接口、canonical executable 与可选 entrypoint 语义不变。
- Desktop / Local Runtime 同样消费准备逻辑，需覆盖其构建、类型和实例环境路径。
- 无 Prompt、Plan、持久化 Run、上下文生命周期或产物协议变化；相关前缀回归继续检查。

## 验证

证据目录：`verification/runtime-executor-report-20261215/`。

| 范围 | 结果 |
| --- | --- |
| 同一 Report 配置与同一 markitdown | 修复前沙箱退出 71；修复后退出 0，输出 markitdown 0.1.7；沙箱外退出码均为 0 |
| 新混合环境回归 | 两个独立虚拟环境，CLI 必须导入自己环境专有模块；主 Python 仍属于原环境；未授权兄弟文件仍不可读 |
| 执行器核心 | 9 项通过，包含混合环境及不泄露正文的失败诊断 |
| 执行器、沙箱、旧 transport、Prefix Cache | 53 通过、2 项已有 DNS/HTTPS 条件测试跳过 |
| 云端 / Report 消费 | 20 项通过，含实例装配、旧 Run 重开、Report 模块、MCP 和代理 |
| Desktop | 21 项通过，覆盖账户隔离、开发/打包工具与 Runtime 设置消费 |
| Local Runtime | 23 项通过，覆盖实例管理及账户托管 Python 依赖 |
| 实际 Report 配置启动 | 按 report-06 的实际声明，13 项命令、4 项 Python import、7 项 Node import 通过；公共 Runtime 装配及隔离 HTTP `/healthz` 正常 |
| 通用 Runtime 完整环境 | 13 项命令、20 项 Python import、7 项 Node import 通过 |
| 类型检查 | 内核、Multi Runtime、Local Runtime、Desktop 与 data-agent 候选内核检查通过 |

Report 启动复验使用 `host-report-06-20261213.json` 的实际模块配置及依赖声明；不把通用 Runtime 的额外 Python 依赖强加给 Report。没有调用模型或获取业务数据。`reproduction.json` 保留修复前证据，`reproduction-after.json` 和 `report-startup/summary.json` 为修复后凭据。

已重新构建 `packages/agentloop/dist`，覆盖用户堆栈中的执行文件。原服务、原 Run 和已安装 Desktop 未被此次隔离验证改动；不能将本次启动验证等同于线上报告生成业务验收。上轮 data-agent 的 11 项 worker 基线失败仍保留，本次类型检查不替代其业务验收。
