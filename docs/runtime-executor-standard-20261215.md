# Runtime 执行器标准与实施记录

独立设计方案见 [Runtime 标准执行器方案](runtime-executor-standard-plan-20261215.md)。本文保留实现契约、实际验证证据及安装边界。

后续 report-06 的共享 CLI 启动失败及混合环境覆盖缺口已在 [修正记录](runtime-executor-report-cli-fix-20261215.md) 中单独记录；下列初次通过结果不能替代该组合的验证。

## 目标和边界

每个受管 Runtime 实例绑定一个标准命令执行器。工具环境、解释器、隔离后端及执行检查由宿主管理；模型只选择工具和参数。Desktop Local Runtime、Multi Runtime 共用契约。MCP、Skill 业务规则、CanonicalRunState 和现有 Action/Result/Assessment/交付链不迁入执行器。

真实失败样本为 `e7d48c7a-3c90-4a81-b9ed-15805f6b112b`：附件成功物化；沙箱内 `python3` 命中不可读 pyenv shim，退出 126；绝对命令路径被预检拒绝；恢复没有改变环境前提。隔离探针已复现：沙箱外 pypdf 6.18.1 可用，原沙箱失败，指定 Runtime Python 并提供其必要安装目录后成功。此探针不等于原 Run 业务验收。

## 契约

- `agentloop.runtimeExecutor/v1` 明确实例绑定、后端、受信可执行文件、非敏感环境及只读工具目录。每个实例单独绑定；安装目录和后端服务可共享，工作区/Run/授权继续按现有链隔离。
- 后端分别为系统沙箱、宿主 transport 和旧接口原生执行。新受管 Desktop/Multi Runtime 使用系统沙箱；旧直调内核默认行为不变。宿主 transport 拒绝或不可用不得回落到本机 spawn；不能将系统沙箱配置叠加后静默绕过自定义 transport。
- Python 绑定保留虚拟环境入口，记录并核对其真实文件身份；发现 sys.prefix/base_prefix 与模块安装目录后作为受信工具范围。禁止将用户 home、账户数据或根目录整体加入工具读取授权。
- Node 按宿主声明的包及其依赖解析安装目录，覆盖 monorepo 符号链接。原有嵌套依赖解析优先；只读目录按已有覆盖关系去重，不授权整个仓库。工具目录和可执行文件的真实目标在准备时绑定，检查与实际执行均核对符号链接目标。
- 启动检查使用实际执行器、相同解释器/环境/隔离后端。检查能力与业务验收分开；Python、Node 依赖按宿主声明检查，不宣称未检查的能力可用。
- 超时、取消、文件变更、stdout/stderr、效果未知、Result 身份及产物验收复用现有 ComputerExecutor/Action 契约，不另建任务、回执或发布体系。
- HIL 是缺失用户输入或可申请授权的入口；批准必须由 Runtime 映射为明确权限，重新检查后才能继续。模型不得自行扩大授权，工具环境损坏不能靠普通确认解决。本期不新增沙箱提权功能。

## 兼容与迁移

新配置可选；既有 computerExecutableAliases/CommandEnvironment/CommandRunner/CommandSandbox 保留。新旧配置同时提供时拒绝歧义。运行数据和 v1/v2 Plan 协议不变，不改变 Prompt 布局或默认上下文策略。data-agent 继续使用专用查询 transport 和隔离通用命令后端；它的旧入口必须有回归覆盖，不能被统一沙箱覆盖。

Desktop 使用打包/开发工具环境及账户托管 Skill 环境；Multi Runtime 使用启动器准备的 Runtime 工具和模块配置，Report 的专用环境保留。环境切换在实例重启时重新绑定和检查。

`HostCommandRequest.executable` 保留原来的 canonical 目标语义；标准 host 后端增加可选 `entrypoint` 表达保留虚拟环境的受信启动路径。旧直调 transport 不增加该字段，无需修改。标准 host 后端拒绝 `undefined` 回落，旧直调 `HostCommandRunner` 的既有回落约定不变。配置中不携带凭据；准备环境的探针也执行同一非敏感环境校验。

## 宿主装配

```ts
const executor = await prepareRuntimeExecutor({
  id: runtimeId, // 复用 executionRuntimeId
  python: hostPython,
  environment: hostToolEnvironment, // 非敏感、宿主拥有
  nodeModules: declaredNodeModules,
  sandbox: { mode: "required" },
});
const verification = await verifyRuntimeExecutor(executor, {
  workspaceRoot,
  pythonModules: declaredPythonModules,
  nodeModules: declaredNodeModules,
});
const runs = new RunService({ ...options, executionRuntimeId: runtimeId, runtimeExecutor: executor });
```

新配置与旧命令字段混用、实例身份不一致、双重后端、工具目标变化或声明依赖不可用均明确拒绝。检查只证明当时声明能力可启动/import，不代替包版本锁定、每次工具效果判断或业务内容验收。依赖版本仍由既有打包、安装和发布拥有者管理。没有声明的能力不计入检查覆盖。

Local Runtime 摘要增加可选 `executorVerification`，Desktop Runtime 详情展示“执行环境启动检查已通过”；停止实例不沿用旧检查结果。云端 `/healthz` 增加可选执行器检查摘要，保留原 `status`；不包含环境、凭据、正文或宿主工具路径。新 Run 的 `run.started` 记录绑定 id/backend，历史记录缺失时不补造。

## 验证记录

证据目录：`verification/runtime-executor-20261215/`。

| 边界 | 实际结果 |
| --- | --- |
| 内核、Local Runtime、Desktop 构建 | 均通过；Desktop、Multi Runtime、data-agent 候选内核类型检查通过 |
| 执行器、旧 transport、系统沙箱与 Prefix Cache | 51 通过、2 跳过；跳过项为需要指定外部 DNS/HTTPS 目标的已有测试 |
| 扩展命令、转换与 Skill 动作 | 106 通过、3 既有失败；失败项见下文基线对照 |
| Desktop | 21 通过：账户隔离、开发工具、打包工具配置、Runtime 设置呈现；不等于已安装 App 验收 |
| Local Runtime | 51 通过、1 既有失败；含新绑定事件、重开、托管环境和模型设置；旧测试对模型调用次数 >=3 的断言仍失败 |
| 云端及 Report | 20 通过：装配、v1/v2 Run 重开、MCP、代理及 Report 模块 |
| 真实完整工具链 | 系统沙箱中 13 项命令检查、20 项 Python import、7 项 Node import 通过；包括工作区 Plan Template 包的符号链接依赖 |
| data-agent | 候选内核类型检查通过；22 项执行测试中 11 通过、11 失败，与当前已安装内核基线的失败集合一致；失败为既有 Python worker 停止，不宣称完整兼容或业务验收 |

扩展内核工具测试另有 3 项既有失败（未授权工具错误断言、缺失文件追加错误断言、visible directory 拒绝断言）。它们和上述 Local 调用次数失败，经进程内移除本次装配/启动路径改动后仍复现。保留 `baseline-loader.mjs` 与 `baseline.log`，没有重写用户工作区来构造基线，未将这些失败改成成功。

### 原失败样本的模型复验

用户明确授权后，在隔离公共云端 Runtime 装配中使用原始两份 PDF、原模型 `model-74da0574`、原请求“把两份文件合并吧”、v2 规划和标准沙箱执行器。新 Run `621d7970-da6f-4dcd-aa1d-b2335ed66e1c` 完成执行、独立模型评估和正式登记；原 Run 没有改动。

正式产物通过 RunService 登记产物读取链下载，得到 1,653,202 字节 `merged.pdf`。两份源文件的 SHA-256 均与原 Run 物化回执一致；源文件分别为 14、6 页，合并文件 20 页；逐页内容流、页面尺寸和旋转信息与原文件序列一致。未做逐页视觉渲染对比，不扩大为所有 PDF 特性验收。执行中有一次 `invalid_tool_argument` 预检拒绝后修正；没有 pyenv 权限故障或绝对命令路径拒绝，不宣称首次决策完全无修正。

初版验收脚本误按旧 `role=final` 筛选登记产物，未执行读回；更正为既有 `registration.status=registered` 契约后，以原归档配置重开并本地读回，未重新调用模型。`live-pdf/summary.json` 的 `readbackVerifiedAt`、`accepted=true` 与 PDF 校验记录为最终凭据；保留原日志，不把脚本初始 false 误写成模型 Run 失败。

### 安装与未验证边界

本次没有发布包、替换已安装 Desktop、升级 data-agent 的已安装依赖或重启现有服务。模型复验时发现本地 Router/Host 已不在运行，改为只读加载同一模型目录启动隔离 Runtime；没有启动或关闭原服务。Desktop 安装包的重建/安装/重启、Linux/Windows 实机、data-agent 生产问数/导出与远程隔离执行器部署仍未验收。

源码标准、受管实例接入、构建及上述验证已落实；源码验证与安装生效分别记录。
