# AgentLoop 标准接入与多实例 Runtime 改造方案

2027-01-01 · 原实施计划 · [本地实施与验证进度](verification/agent-adapter/P7-P8.md) · [架构与接口设计](agent-adapter-runtime-design-20270101.md)

**推荐顺序为先证明运行归属可以隔离，再抽取公共装配，最后开放共享接单。** 先用 General 和 Report 在同一 Runtime 并发、重启、HIL、撤权和排空。Data Agent 的受控服务与隔离执行作为第一轮契约验证样本，完整业务迁移在公共接口稳定后实施。Desktop 和独立应用复用同一个装配包。

## 1. 现状及最先要解决的问题

依据本次工作区源码。AgentLoop 分支 `codex/context-compression-engine` 的 HEAD 为 `a652ee7d`，相邻 data-agent 仓库 main 的 HEAD 为 `4d5f4c1a`，两处均有未提交改动。data-agent 的 package.json 引用本地归档 `zhujun-agentloop-0.1.0-9f4eb76b9591.tgz`。这些信息只用于定位阅读起点，不能将工作区当作相应提交、运行服务或生产版本。实施前重新锁定基线。

| 当前实现与入口 | 多实例风险 | 目标改动 |
|---|---|---|
| [AgentModule](../apps/agentloop-multi-runtime/src/platform/agent-module.ts)、[贡献校验](../apps/agentloop-multi-runtime/src/platform/module-contributions.ts) | 模块协议被云端部署、镜像服务和 RunOptions 耦合，单机无法直接消费 | 抽公共契约与校验，保留 JS 运行时白名单。拆出宿主提供的服务与运行配置 |
| [云端工厂](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts) | 同时创建 SkillService、RunService、派发存储、归档、维护任务和 Host，简单循环创建会重复扫描、回收与对账 | 按实际资源归属拆开，单实例工厂只装配实例服务 |
| [部署配置](../apps/agentloop-multi-runtime/src/platform/deployment-config.ts)、[注册表](../apps/agentloop-multi-runtime/src/platform/registry.ts) | agentHost/v1 读取单个 deployment。注册、Skill 盘点及管理查询使用 runtimeId 查唯一部署 | 每个 Runtime 接收多个部署。完整绑定 B 查找和校验，端点信息归 Runtime |
| [Router 控制面](../apps/agentloop-multi-runtime/src/router/persistence/control-plane-store.ts)、[心跳类型](../apps/agentloop-multi-runtime/src/router/ports/control-plane-contracts.ts) | deploymentReady 只看节点，预约只验证节点就绪和容量 | 同时要求节点和目标 B 就绪，处理过期、缺项、实例排空和总量约束 |
| [Host 服务](../apps/agentloop-multi-runtime/src/runtime-host/service/runtime-host-service.ts)、[派发存储](../apps/agentloop-multi-runtime/src/runtime-host/persistence/host-dispatch-store.ts) | 单 deployment 校验，ownedRunIds 按 runtimeId 扫描。续跑关联另有正式记录 | 保留单实例严格校验，在上层分发。按原派发或续跑绑定精确筛选，不能只看节点 |
| [RunService](../packages/agentloop/src/runtime/run-service.ts) | Execution Runtime 身份保障节点归属，无法单独区分同节点多个实例。部分重开路径可能扫描全节点 | 检查初始化、恢复、控制、事件和维护入口，必要时在通用受信归属接口处补最小约束 |
| [本机工厂](../packages/agentloop-local-runtime/src/service/local-runtime-factory.ts)、[本机准入](../packages/agentloop-local-runtime/src/service/local-run-admission.ts) | 每个 Runtime 直接持有一套 runs。本机重启直接调用无参数 reconcileInterruptedRuns | Runtime 管实例，准入后精确路由。保留实时浏览器工具、账号存储和既有目录授权 |
| data-agent 的 src/agent.ts 与 src/data-agent-runtime-integration.ts | 独立装配、场景授权、固定语义连接、领域过滤、按 Run 版本及记忆结算依赖宿主 | 抽领域贡献，宿主保留可信身份、受理和服务管理。不向模块泄漏完整持久层 |
| data-agent 的 src/command-boundary.ts 与 deploy/executor/broker.py | 问数脚本不能由普通命令调用。通用预检目录不符合 Broker 的会话路径约束 | 受控业务服务与通用命令分别验证，保留严格挂载和拒绝回退 |

**高风险反例。** R 同时有 A、B。若仍只按 runtimeId 调用 ownedRunIds，A 的启动对账可能处理 B 的任务，B 的 HIL 也可能阻止 A 下线。若只看节点 heartbeat，A 健康会掩盖 B 依赖损坏。以上是从源码推导的风险，需要通过第一批回归验证，尚未在真实服务复现。

## 2. 目标代码归属

| 目录 | 目标职责 | 保留边界 |
|---|---|---|
| `packages/agentloop` | 保留内核公共类型、RunService、ToolRegistry、SkillService、执行器契约、正式证据与技术续跑 | 通用归属或预检扩展须有消费方反例。禁止引入 Agent 名、语义查询业务字段及 Router 表 |
| `packages/agentloop-agent`（新增建议） | contracts 定义最小模块和宿主端口，assembly 组合已有契约，lifecycle 管理单实例装配及释放，testing 提供公共契约夹具 | 不依赖 apps、HTTP、Router、用户表、Desktop 凭据或 data-agent |
| `apps/agentloop-multi-runtime/src/platform` | 制品、Release、部署配置、授权目录、Skill 版本管理 | 迁走公共契约和校验，清理重复定义，保留平台错误到 HTTP 的映射 |
| `apps/agentloop-multi-runtime/src/runtime-host` | 多实例装配、路由、总量控制、心跳、附件、历史、租约及控制 | Adapter 只能获得受限资源，不传 HostDispatchStore 给业务模块 |
| `packages/agentloop-local-runtime` | 本机 Runtime 生命周期、实例绑定、持久化、目录授权、连接和实时工具 | 继续通过 Desktop 主动管理设备，禁止恢复旧 Web 本机执行协议 |
| `apps/agentloop-desktop` | 本机 Agent 目录、选择、会话和设置可见性 | 账号管理、密钥、文件选择及本机确认仍留在应用 |
| 现有 General、Report、Design 模块及相邻 data-agent 仓库 | 领域声明、工具实现和证据解释，独立构建 | 先迁依赖方向，目录移动单独提交。无需将外部业务仓库复制进内核 |
| Docker 后端（按复用证据独立打包） | 向宿主提供已有 HostCommandRunner 形式的隔离执行和真实预检环境 | 共享 Broker 协议与清理逻辑，私有查询 Worker、数据库、语义库和业务网关不进入公共包 |

依赖关系为应用 → 公共接入包 → 内核，领域模块仅依赖公布的契约和自身业务库。更新 workspace、exports、构建顺序、类型声明、安装包和锁文件。打包检查 dist、候选 tgz、ESM 加载、相对资源寻址及重复内核依赖。禁止以源码路径测试通过代替独立应用安装验证。

## 3. 数据与协议改造

### 3.1 正式绑定及运行归属

记 B 为 `(runtimeId, agentId, releaseId, storageDomainId)`。业务路由复用 AgentExecutionBinding，使用规范编码的完整元组作为部署记录键。若存储键长有限，可按既有 releaseKey 方式编码摘要，读取后必须回验完整元组。协议版本作为校验条件，不能从客户端拼接路径或用显示名称定位。避免为每个助手虚构新的 runtimeId。

| 正式记录 | 写入与读取约束 |
|---|---|
| Runtime 注册 | 每 runtimeId 保存一个实际端点和凭据引用，保留当前节点容量。一个端点不能被不同 Runtime 冒用 |
| Deployment | 每 B 一份不可变发布绑定和资源配置引用。节点管理操作作用于全部实例，实例管理操作必须带完整 B |
| Skill 盘点 | 先验证实际上报 B 已部署，再按同一 Release 校验 Skill 包集合。一份 Release 的版本清单和每实例实际健康分别处理 |
| Session / Task | 沿用 mr_platform_sessions 与 mr_platform_task_bindings 的作用域和请求指纹。允许同一存储域内可达的副本接新请求，既有会话版本保持 |
| Assignment | 复用 mr_platform_assignment_bindings 的 binding_json、原 endpoint 及已有 dispatchKey。先保留再派发，确认丢失沿原键核对 |
| Host Run | 从 runtime_executors 的执行归属和已提交 dispatch envelope 反查 B。子续跑沿用平台 continuation 记录及原绑定。缺失、矛盾或跨域不得控制 |
| 本机 / 独立应用 | 在现有持久受理或 Run 关联记录中绑定 B，保留 owner、conversation、原请求标识及场景版本。需要索引时由正式记录派生，不维护第二套 Run 状态 |
| 工作区、历史、记忆与归档 | 沿原业务主体作用域核验并隔离 Agent。既有路径未含 Agent 时，以可核实的历史归属建立显式映射。不可把同目录内容开放给全部新实例 |

**运行归属算法。** 先从受信请求解析调用主体，查当前访问权，再按正式 Run 反查 B、owner 和会话，验证 Runtime、控制头、原调度、租约与当前授权。控制头只用于一致性核验。读取历史可以走原授权归档，不要求启动旧模块。所有能执行的控制入口都必须命中原 B。按 B 精确列出拥有的 Run，禁止无参数全量恢复或在空集合时退回全量。启动对账前检查后台订阅、事件批处理、租约回收、维护和记忆 worker 的作用域。

### 3.2 宿主配置、心跳和派发

以下版本名为建议，实施前核对占用。可沿用的协议直接沿用。结构改变的由生产者和消费者同步切换。

| 接口 | 建议迁移 |
|---|---|
| platformConfig/v2 → v3 | 单列 runtimes，节点字段从 deployments 移出。deployments 引用 runtimeId、发布作用域与资源策略。active Release 的控制语义保持 |
| agentHost/v1 → v2 | 同一 Host 配置为一个 runtimeId 和多个装配项，每项引用已核验的 Release、模块、资源及准备后的 Skill。重复 B、跨节点配置或未知制品明确拒绝 |
| 受管心跳 | 节点状态、总上限和使用量保留。附本次完整实例清单，每项含 B、就绪或排空、实际能力摘要、可选实例限额和有界故障码。按节点认证、现有租约或有效代次、接收时间及单调序列拒绝过期快照 |
| 受管派发 | 优先沿用 runtimeDispatch/v2 已有 binding 和 controlBinding。无需新增模型参数。更新 Router、Host、内部模型、附件、集成、管理与历史控制的全链路校验 |
| 内置 General | 明确创建受管部署，使用可核对的内置版本来源。禁止把“查不到任何部署”当成通用助手的隐式许可。旧无绑定消息和历史只能按迁移证明处理 |
| 执行器及无关协议 | 保持现有标准执行器、可信自定义 transport、既有直调内核入口和模型代理协商约定。接入包只产生一份明确后端配置，不混合旧命令字段和 runtimeExecutor |

心跳只更新内存中的存活事实，不能更改持久化部署。完整清单缺项视为该实例当前不可接单。过期状态受既有 TTL 约束。节点可调度须同时满足节点健康、未排空、目标 B 精确存在且就绪、版本与能力可用、访问有效，且总量和实例限额均有余量。预留与并发计数复用现有预约与实际受理，不把心跳、数据库和当前进程的同一次工作重复相加。

**容量例。** R 总上限 4，A 和 B 上限各为 3。A 已执行 2，B 已执行 1，另有 A 尚未在心跳内体现的有效预约 1，则节点余量 0。重复提交原请求返回原预约。预约转为已执行后仍只计一次。已暂停的 HIL 释放执行槽但保留原实例归属。

### 3.3 一次性迁移和旧记录

1. 停止新增部署变更及受影响范围的新受理，核对实际运行版本，备份配置、发布制品、部署目录、会话及受理绑定、权限引用、状态存储和归档索引。验证备份可恢复，保留租约和未决执行的检查清单。
2. 先只读预演。按 Runtime 校验端点、凭据引用、总容量、Release、Skill 摘要与存储域。按来源列出唯一可转、冲突、缺失及不能继续的记录。重复或不确定归属停止受影响范围切换。
3. 在现有迁移框架追加新版本，禁止改写已生效迁移。单节点单部署可由原完整记录一对一生成 B。旧内置 General 仅从已有内置注册、固定构建和存储记录证明来源。缺证据的保留历史原貌。旧本机默认助手须以原账户、storageKey、会话归属和版本依据核实。
4. 对照 Session、Task、Assignment、Host Run、子续跑、HIL、产物和旧请求指纹。只补有唯一正式依据的引用。保护历史原件和审计。未能证明的历史明确标记不可执行或协议退役，不按当前活跃版本自动补值。
5. 以存储域为批次原子提交或用现有迁移记录分段恢复，记录输入输出数量、键冲突、未决项和校验摘要。迁移重复运行必须幂等。跨库切换前完成一致性核对。若存在需要旧进程完成的在途任务，先排空或保持原受控服务至处置完成，再切该范围。
6. 新生产者和消费者一次切换。移除被取代的配置读取、单部署默认推断和旧装配入口，不长期双读、双写或用静默降级兼容。旧数据检查与可执行新协议分开。

## 4. 建议实施批次

各批次为可独立评审的变更单元。涉及同一线上协议的批次必须作为一组发布，不能把新旧生产者混合投入服务。P0–P2 初期只在隔离配置中装配，完成 P3–P5 后再允许云端多实例接单。

| 批次 | 前置 | 核心交付 | 离开本阶段的条件 |
|---|---|---|---|
| P0 基线与反例 | 无 | 现有权威来源清单、四类助手基线、共享运行失败样本 | 可重现单部署限制和归属风险，记录基线失败与未验证边界 |
| P1 公共接入契约 | P0 | 提取 AgentModule、校验、Skill 与工具组合、装配工厂 | General 最小模块、Report 和 Design 等价装配，Data 扩展契约可表达 |
| P2 执行器与服务边界 | P0、P1 | 宿主依赖绑定、真实后端检查、隔离命令与受控业务服务 | 标准沙箱、容器与自定义 transport 的正反例通过 |
| P3 归属与持久化 | P1 | 精确 B、一次性迁移、受理和控制路径校验 | 错误实例下读取、取消、恢复、重放全部被阻止 |
| P4 实例管理 | P2、P3 | 同 Runtime 多个 RunService，独立启动、释放、恢复及容量管理 | General 与 Report 并行，故障、排空和重开不串任务 |
| P5 云端接入 | P4 | Router、Host、部署管理、心跳、Web 全链路 | 双实例共享、一项多副本、滚动升级和真实 Web 用例通过 |
| P6 Local Runtime 与 Desktop | P4 | 本机管理和部署、选择助手、会话及历史隔离 | 同一 Release 跨宿主完成业务，账号切换及重启保持授权 |
| P7 Data Agent 完整迁移 | P2、P4，跨端验收依赖 P5、P6 | 独立应用改用公共装配，业务模块可部署，保留私有数据面 | 问数、计算、完整导出、绘图与恢复按全 Run 等价验证 |
| P8 制品与发布 | P5–P7 | 文档、制品、升级演练、运维与证据清单 | 按宿主完成独立验收，未验证范围不开放 |

### P0 · 先把边界变成可复现测试

- 固定两仓源码、候选依赖、模型设置、Prompt 布局、Skill、目录和测试数据版本。保存已有类型错误和失败清单。隔离工作区执行，不把其他并行改动混入接入包。
- 创建 R1 同时装配 General 和 Report 的最小夹具。两个助手可声明同名工具、不同实现。一个 Run 进入 HIL，另一个正常交付。模拟重启、错配控制请求、丢确认和单实例失败。增加同助手 R2 副本验证原任务归属。
- 以 Data Agent 的语义工具和 Connector 并存、按 Run 模型过滤、只读绑定 Result、专属脚本拒绝与容器探针作为扩展压力用例，先确定现有公共 API 能否满足，不因夹具向内核写入业务特例。
- 记录每阶段输入生产者、正式来源、重复字段、移除项和目标消费者，详见第 5 节。按首次有效决策、完整交付、授权正确性和实际开销比较。

### P1 · 从云端工厂提取公共装配

1. 从 platform/agent-module.ts、module-contributions.ts、skill-catalog.ts 提取公共部分。拆出平台错误映射、Deployment 和 Release 管理、imageGeneration 具体实现。原模块不再引用云端工程内部路径。
2. 从 runtime-factory.ts 提取单实例装配函数。输入为已验证的 Release、受限模块配置、准备好的 Skill、宿主服务与内核配置。输出为宿主私有实例句柄、能力清单和释放操作。公共包没有 Router URL、附件 token、TiDB 配置或账号登录逻辑。
3. 保留单一 RunService 选项装配点。默认 Resolver、Planner、工作策略、模型、预算、审阅、布局和授权由宿主提供或统一选择。Agent 仅贡献领域内容。对 JS 和 TS 同步检查未知字段、重复工具、缺失 Skill、版本不符、错误扩展归属及降低安全策略。
4. 保留 RunToolProvider、动态工具、Connector 和回执的既有语义。按来源分组并按 Run 组合。原 data-agent 只接受专属语义连接，不能把 Desktop 全部连接列表直接传给它。
5. 同步迁移通用助手、Report、Design、第三方示例及打包脚本。Report 保留自有 Python 库和正式交付判定，Design 保留按授权注入生图能力。不向每个宿主复制工具说明。校验候选包导出及独立安装。

### P2 · 标准执行环境与隔离

- [现有执行器](../packages/agentloop/src/computer/runtime-executor.ts) 保留标准准备、验证和实际执行。Report 中解释器探测、路径与只读根配置迁向受信宿主，业务依赖由模块声明。对需要特定源码目录的资源使用已核验包内引用。
- 分开验证固定业务入口和任意命令。data-agent 的私有语义操作走语义工具和业务服务，通用绘图、转换走 Broker。检查现有受控命令入口的真实调用者，保留必要的可信调用限制。禁止把私有脚本重新暴露给普通命令。
- Docker 探针以宿主分配的专用、无业务数据的受控路径执行，符合 Broker 校验的 users/…/conversations/… 结构。优先用现有验证入口传入受控父目录，核查临时子目录、挂载和环境能否覆盖真实调用。若仍不满足，再为验证入口增加受信工作区提供方式，拒绝放宽 Broker 路径规则或伪造用户权限。
- 执行真实 Python、Node、文件读写和 PNG 生成。负向检查断开 Broker、目标替换、跨会话目录、网络访问、凭据暴露、超时和取消。外部 transport 拒绝后不得回退。声明依赖缺失和实际服务未授权分别报告。
- 标准 worker 与服务的防护由后端执行。模块挂载前先校验制品白名单及完整依赖树，宿主只加载受信包。提取 Docker 后端时保持现有 socket 身份检查、无网络、只读根、资源限制和任务清理。

### P3–P4 · 先隔离运行归属，再允许多个实例

| 修改入口 | 应完成的工作 |
|---|---|
| [HostDispatchStore](../apps/agentloop-multi-runtime/src/runtime-host/persistence/host-dispatch-store.ts) | 复用 envelopeForRun 与子续跑绑定，按 B 过滤 owner、清单和容量统计。全节点计数与实例计数区分。禁止从新配置重建旧 envelope |
| [RuntimeHostService](../apps/agentloop-multi-runtime/src/runtime-host/service/runtime-host-service.ts) 和 [Host API](../apps/agentloop-multi-runtime/src/runtime-host/api/runtime-host-api.ts) | 受信入口先按绑定分发，再由单实例服务严格复核。所有 Run 控制、事件、历史、工具参数、命令输出、附件、产物和续跑入口检查同一绑定 |
| [RunService](../packages/agentloop/src/runtime/run-service.ts) | 逐个检查构造期后台工作、initializeRunEvents、reconcileInterruptedRuns、控制及 checkpoint 路径。能用现有精确 Run 集合的直接传入。若仍有全节点副作用，先补通用归属校验和反例。不改 runtimeExecutor.id 与 executionRuntimeId 一致性 |
| [Host main](../apps/agentloop-multi-runtime/src/runtime-host/main.ts) 和实例管理器 | 按 B 单次初始化、按 B 排空。账户或存储域共享服务只启一次。释放失败实例时不关闭其他实例仍在使用的监听、模型客户端和存储 |
| 历史、归档、记忆、维护 | 按存储域确定唯一维护者。需要读取 Run 的回调从正式绑定找到对应实例或历史 reader。实例私有的投影、订阅、工作缓存和 Skill 目录禁止用当前默认实例兜底 |

建议实例管理器提供装配、受理定位、控制定位、排空、关闭及就绪快照六类宿主内部操作。实例缓存以 B 为键，失效后从正式配置和记录重建。防止异步启动重复创建、过期回调重新发布 ready、排空期间遗漏正在受理的工作。生命周期互斥复用已有租约和持有权。若宿主缺乏跨进程单写保障，首版限制同一 B 只能由一个受控进程启动。

### P5 · 云端控制面和 Web

- 修改 [Router 启动](../apps/agentloop-multi-runtime/src/router/main.ts)、[Router 服务](../apps/agentloop-multi-runtime/src/router/service/router-service.ts)、[控制面存储](../apps/agentloop-multi-runtime/src/router/persistence/control-plane-store.ts) 和内部 Host 路由。全量检索按 runtimeId 单值查 deployment、按 endpoint 去重、默认 General 分支和仅节点就绪的旧假设。
- [Skill 部署管理](../apps/agentloop-multi-runtime/src/platform/skills/process-skill-deployment.ts) 的 launch、restore、就绪等待、激活和 stop 按 B 区分。共享节点只卸载目标实例，不能直接杀掉承载其他部署的进程。模型、MCP、资源导入和用户授权均按目标实例复验。
- Web 保留助手目录和选择体验。管理端把节点容量、实例就绪、部署版本、依赖错误和排空条件分开展示。禁止下发执行入口、包路径和凭据。验证两个助手同时在线、同名会话、跨标签页、刷新、历史下载和撤权。

**旧会话与排空。** 切换新会话的默认版本时保留仍接受旧会话的同版本实例。显式进入排空后，拒绝该实例上的新 Run，允许按原绑定处理已受理的任务。暂停中的用户确认不占执行槽，但在关闭检查中必须计入。旧会话没有同版本可用实例时展示受限原因和新建会话入口，不能自动把下一条消息发给新版。

### P6 · Local Runtime 和 Desktop

- [LocalRuntimeManager](../packages/agentloop-local-runtime/src/service/local-runtime-manager.ts) 和 [Supervisor](../packages/agentloop-local-runtime/src/service/runtime-supervisor.ts) 继续管理本机实例与 storageKey。将原来一对一的 runs 访问迁为可信实例定位，保留账户级模型、Memory、MCP、浏览器实时贡献和目录权限。老配置按第 3 节一次性迁移。
- [LocalRunAdmission](../packages/agentloop-local-runtime/src/service/local-run-admission.ts) 在幂等和受理事务内固定 B，授权后的助手选择进入有效请求指纹，原请求重试不会落到新助手。共享容量保留 Runtime 级总闸门。重启不自动给新 Agent 继承所有历史可见目录。
- [Desktop API](../apps/agentloop-desktop/src/api/desktop-api.ts) 和 [前端](../apps/agentloop-desktop/web/app.js) 增加授权 Agent 目录及选择。新会话传选择，后续控制从会话或 Run 解析。草稿、附件、连接偏好、轮询及 HIL 绑定账号、Runtime、Agent 和会话。另测退出登录、换账号、切换窗口、可见目录撤权、本机重开与打包后依赖。

### P7 · data-agent 拆分与接入

以下路径相对于相邻 data-agent 仓库。先在独立应用中验证等价装配，后复用同一模块接入云端及本机。原应用入口和对外 API 继续服务现有调用者，内部只保留迁移后的单一装配链。

| 现有生产者 | 迁移位置及不可丢失的事实 |
|---|---|
| src/agent.ts、src/main.ts | 宿主负责身份、场景、配置、模型、并发、请求幂等、历史、持久化与终态通知。受理时固定问数契约、编译策略、记忆策略和过滤版本 |
| src/application-decisions.ts | 复用内核的默认决定者。模块贡献既有领域指导，核对来源 ID 及实际 Prompt，不再创建独立决策工厂 |
| src/data-agent-runtime-integration.ts | 直接迁入公共扩展契约，拆分可信 decisionHost、领域投影、按 Run 工具来源和只收窄的工具过滤，消除旧装配桥 |
| src/domain-context.ts、src/application-context.ts | 保留领域状态写入及投影。把对整个 RuntimePersistence 的依赖逐项收窄为原作用域内的事实读取和领域存储。提交后更新，重开读回 |
| src/mcp/semantic-retrieval/ | 保留语义工具的唯一 schema 与实现、版本回执、正式输入读取、查询、计算和完整导出。保持 data-analysis 受控工具路径，不重复开放脚本动作 |
| src/skill-policy.ts、src/command-boundary.ts、src/shared-python.ts | 保留应用的命令收窄和证据保护。受控 Worker 只供受信服务。不得仅依靠模块 authorizeTool 截获命令，隔离命令环境不能访问私有入口 |
| src/isolated-command.ts、deploy/executor/ | 标准 host transport 适配已有隔离后端，验证真实容器并保留取消、文件写回和无本机回退 |
| src/mcp/transport.ts、查询记忆及结算 | 外部 query 保持独立 Run 与 HIL 语义。记忆按原授权范围读写，已有后台复核单独计量，不注入当前任务的新决策链 |

交付前逐项验证本机与云端是否具备授权数据服务。首版可用本机受信服务实现或经授权的远端服务端口。若需要远端传输，另行验证身份委托、工作区文件传输、结果范围及撤权。禁止把数据库密码或任意宿主路径交给 Desktop。未提供相应服务时拒绝宣称该部署可用。

## 5. 结构回归和真实验收

### 5.1 模型上下文迁移清单

| 阶段 | 当前来源与消费 | 必须保留 | 应消除或拒绝 |
|---|---|---|---|
| 模块加载 | AgentModule、Release、已准备 Skill → 实例工厂 | 包版本、来源、能力声明、故障边界 | 模块自报授权、明文凭据、任意 RunOptions 透传 |
| Resolver | 正式用户权威、resolverKnowledge 与短目录 → 默认解析器 | 有效更正、助手相关指导、当前输入 | Adapter 重写用户原话、重复领域规则、完整工具 schema |
| Planner | 正式目标、输入、领域 planningKnowledge 及候选 → 默认规划器 | 已定约束及未决选择，必要时使用 planDraft/v2 | 重选确定性输入、业务宿主再建 Planner、无条件前置规划 |
| Execution | 现有 RunToolProvider、Skill、Grant、DomainContextProvider、Result → 单次执行视图 | 已选方法、当前输入精确值、未决失败、获准 schema、原生工具配对 | 跨实例工具、重复历史、手填主体和路径、失效 Skill、引用冒充精确内容 |
| 定稿和发布 | 正式候选、结果证据、应用显式检查及发布记录 → Execution 与 Runtime | 实际范围、证据、必要回执与产物身份 | 独立审批裁决、根据文件存在或摘要宣布交付 |
| 恢复与历史 | 原绑定、checkpoint、当前授权、正式证据 → 现有续跑路径 | 原 Run 及子续跑关联、有效决策、未知结果 | 自动换 Agent、丢失回执时重放、重新激活过期规则 |

迁移前后在 Chat Completions 和 Responses 实际发送边界比较。仅实例处理顺序、revision 或时间变化时，静态区及工具顺序应符合原布局。内容变化、授权撤销须在下一请求生效。检查 usage 中真实零值与未报告、摘要/范围完整性和动态尾部角色。不得为节约 token 添加缓存命中推断或删除关键证据。

### 5.2 必测用例

| 编号 | 操作 | 判定条件 |
|---|---|---|
| A01 | 同 Runtime 两实例注册同名工具，交错执行相同输入 | 各自的 schema、实现、回执和产物匹配本实例。同实例多来源重名被拒 |
| A02 | A 正常、B 缺依赖或心跳缺项。随后恢复 B | A 正常接单，B 就绪前不接单，恢复后按目标 B 路由 |
| A03 | 节点和实例并发打满，叠加重复请求、失联确认和 HIL 恢复 | 无超配、无重复 Run 或执行。原请求可对账，HIL 恢复重新占槽 |
| A04 | 篡改助手、Release、运行位置、租户、场景、来源、控制头及产物 ID | 受理、事件、取消、预览、下载、输入、续跑全链路拒绝错配 |
| A05 | A 等待 HIL、B 执行中，重开宿主并排空 A | 只恢复正式拥有的 Run。原问题和修订保持，B 不被 A 扫描、停止或清理 |
| A06 | 新旧 Release 并行，切换默认、撤权、切回旧版 | 新会话用正确版本，存量绑定不变，旧授权不能复活 |
| A07 | Connector 与语义工具并存，执行中撤销 Skill、模型、目录或连接 | 下一请求及时收窄，实际动作再次拒绝失效权限。不改写其他有效决定 |
| A08 | 直接命令、Skill 脚本和复合转换走真实后端，断开 Broker、取消长任务 | 无原生回退、无越界写入、无私有凭据。进程清理和文件变化可核对 |
| A09 | General 在 Web 和 Desktop 使用附件生成文件并重开 | 来源读回、版本、实际内容、发布与下载一致。无额外模型阶段 |
| A10 | Report 多文件报告、空数据、补充输入后继续。Design 生成 PNG、HTML 和无生图服务路径 | 保持正式目标和交付集合，真实文件可读。能力缺失明确呈现 |
| A11 | Data 连续追问，更改期间，跨场景交叉访问，撤销目录版本 | 继承有效绑定，仅失效部分重定。错误场景拒绝，SQL 与证据范围一致 |
| A12 | Data 查询后计算、全量表导出和绘图，检查完整 Run | 数值、口径、行数、文件内容、结果来源和最终回答分别验证。不得靠重查原动作补回历史 |
| A13 | 旧配置、历史归档、未决派发和子续跑迁移两次并演练失败恢复 | 重复迁移无新增副作用，归属无法证明的只读，旧事实不丢失 |
| A14 | 同一模块制品在不同宿主安装、冷启动、运行后卸载一个实例 | 公开包可独立解析，其他实例资源和账户隔离不受影响 |
| A15 | 两个实例交错调用 Chat、Responses，分别更新 Skill 正文、撤权和切换用户 | 实际请求无串用，稳定区、动态尾部、原生配对、usage 与正式提交分开核对 |

### 5.3 现有回归入口和新增测试

下列是实施阶段的起点，以仓库各自锁定的 Node 版本和已构建公共包为前提。本稿没有运行这些命令。数据库、真实服务、容器和实模测试使用隔离资源及对应授权，不能从开发机默认配置推断测试许可。

```bash
# AgentLoop 根目录
npm run typecheck
node --test packages/agentloop/tests/{runtime-executor,domain-context,context-projection,context-presentation,execution-owned-recovery,prefix-cache-contract,history-prefix-contract}.test.ts
node --test apps/agentloop-multi-runtime/tests/{agent-module-contract,agent-runtime-factory,agent-platform,agent-platform-http,agent-platform-process,agent-authorization,runtime-control,prompt-prefix-proxy}.test.ts
npm run test:contracts --workspace agentloop-multi-runtime
npm run test:report-agent --workspace agentloop-multi-runtime
npm run test:design-agent --workspace agentloop-multi-runtime
npm test --workspace @zhujun/agentloop-local-runtime
npm test --workspace agentloop-desktop

# data-agent 独立仓库根目录，使用候选安装包和隔离配置
npm run typecheck
node --test tests/{shared-python,isolated-command,skill-policy,runtime-capabilities,query-tool-filter-integration,mcp-contract-progress,query-result-navigation,run-settings-integration}.test.ts
npm run verify:executor
```

新增测试放在契约拥有方。公共装配包负责 A01、A14 的模块部分。云端 Host 和 Router 负责 A02–A06、A13。Local Runtime 和 Desktop 补相同归属反例、账号切换和重开。内核负责公共执行器、授权及请求编码。应用负责 A07–A12、A15 的真实消费流程。已有测试命令覆盖不到的新接口必须加入相应 workspace 测试脚本。

验收分层保存证据，建议目录为 `docs/verification/agent-adapter/<批次>/`。记录提交、候选包摘要、版本组合、测试环境、通过/失败/未验证、失败原因和原始证据位置。区分源码单测、模拟模型、真实后端、候选包安装、真实模型、真实业务、服务重启和生产发布。关键流程需实际浏览器或 Desktop 操作、授权数据以及真实产物读回。

用冻结的题集、相同模型与推理设置、同一目录及数据版本作前后配对。对每项记录完整 Run 正确率、成功交付率、首次动作、无效修正、模型请求数、总 token、首响应与总耗时、启动与资源占用。报告样本数、失败样本、缺失 usage、分位值与波动。不足以推断收益时如实标注。硬门槛为隔离与授权反例全部通过、正式证据不丢失、基线已通过的核心流程无未解释退化、装配不引入额外模型调用。性能阈值待基线测量后按宿主确定。

### 5.4 第一轮集成演练

在一个隔离存储域中准备 R1、R2。R1 装配 General g1、Report r1，R2 只装配 Report r1。用两个授权主体分别登录，注入可识别的测试工具结果，禁止使用生产凭据。以下步骤可直接拆成一次端到端测试。

1. 在 R1 的 General 会话上传附件并开始文件任务，同时让 Report 进入正式 HIL。检查两份实际模型请求、工具来源、工作目录、事件游标与正式绑定。
2. 模拟 R1 接单成功后确认丢失。用原请求 ID 重试，核对远端 Run 数量仍为一，R2 未收到重复派发。改动同一请求的 Agent 字段，预期冲突。
3. 重启 R1。以 General 的控制绑定尝试回答 Report 的 HIL，预期拒绝。将 Report r1 在 R1 上排空，验证其 HIL 仍能按原授权回复且不会转到 R2。
4. 新开 Report 会话，确认选择已就绪的 R2。下线 R1 的 Report 后继续 General，验证模型、文件工具、工作区与历史读取均不受影响。
5. 将 R2 的 Report 授权撤销，验证下一模型请求不再携带撤销的方法，或整次请求在发送前遭拒。核验下载同样受限，历史记录仍在。导出脱敏的受理、动作和回执关联证据。

## 6. P8 发布、回退与交付

### 6.1 切换顺序

1. 在隔离环境重建当前基线并验证备份。检查旧版本在途 Run、HIL、技术 checkpoint、任务租约、制品和不可读历史。先跑迁移预演及回退演练。
2. 产出版本相互匹配的内核、接入包、模块制品、Host、Router、Desktop 和独立应用依赖清单。发布前核验生产者与消费者，保留前一套可恢复制品。避免同时变更模型、语义库、默认审阅、上下文策略或用户权限。
3. 在独立部署范围先验证 General 单实例，再验证 General 与 Report 同节点、Design 和 Data。采用与目标环境一致的存储和隔离后端。使用 Redis、TiDB 或 PostgreSQL 的路径要分别实测，缺失后端只标注对应范围未验证。
4. 通过迁移、对账和全链路验收后，按宿主和部署范围逐步开放新会话。观察授权拒绝、确认丢失、容量、长任务和恢复。区分版本可用、已安装、已生效和已发布。

### 6.2 失败处置

| 故障 | 立即处置 | 恢复条件 |
|---|---|---|
| 单模块加载失败、依赖缺失 | 该 B 停止接单并清理部分资源，保留诊断 | 真实依赖和最小业务检查通过后再上报 |
| 共享命令环境故障 | 使受影响能力不可用，暂停依赖它的接单。禁止降为裸机 | 原授权后端通过探针及受影响任务回归 |
| 错误归属、越权或跨实例内容 | 冻结影响范围，撤销暴露入口，保全审计与未确认回执 | 完成正式绑定核对、权限检查和反例复验 |
| 新版业务质量退化 | 新会话切回已验证的旧 Release，排空新实例 | 新版已受理 Run 在原绑定下处置，失败样本复验完成 |
| 持久化或协议切换失败 | 停止新受理，确定最后一致迁移点。不得直接让旧程序读取新结构 | 尚无新写入可恢复配套快照。已有新写入优先向前修复，确需回退须逐笔保全新增事实、回执及外部效果，核对完成后才恢复服务 |

**第一批可执行交付**为 P0 的双助手隔离反例、现有四个模块的贡献对照、Docker 预检可行性验证，以及 P1 的最小公共装配包。第一批无需生产切换。每批结束复核兼容性，更新[架构设计](agent-adapter-runtime-design-20270101.md)、接入指引、部署配置样例、应用 README 与验证记录。只有对应验收完成后，才可将设计条目改写为已实现能力。
