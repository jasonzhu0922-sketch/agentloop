# AgentLoop 标准 Agent 接入与多实例 Runtime 设计方案

2027-01-01 · 架构设计稿 · [配套改造方案](agent-adapter-runtime-migration-20270101.md)

**创建 Agent 只产生定义。部署把一个不可变的 Release 绑定到 Runtime。Runtime 通过 Adapter 装配出 Agent Instance，任务在该实例上运行。** 一个 Runtime 可以同时运行多个 Agent，同一个 Release 也可以部署到多个 Runtime。独占和共享由部署策略选择。

本地分支已实现公共装配、复合部署键、按实例装配 RunService 和会话绑定。下文保留原设计，实际实现与尚未验收的范围见[分阶段验证记录](verification/agent-adapter/P7-P8.md)。

## 1. 设计目标和范围

用户在 Web、Desktop 或独立应用选择助手并提交任务。业务开发者只维护一份领域定义和模块源码。部署人员配置宿主资源与隔离要求。只要模块版本、依赖和授权满足契约，同一业务模块可以跨宿主装配。

| 用例 | 应当发生的事 | 验收观察点 |
|---|---|---|
| 新建助手 | 保存身份、模块和依赖声明，制作 Release 后可部署 | 无模型调用、无 Run、无自动授权或环境安装 |
| 添加到现有 Runtime | 校验兼容性，装配新实例 | 已运行的其他实例无重启、工具目录无变化 |
| 新建 Runtime 并部署 | 宿主创建资源，再走同一部署入口 | 创建成功而部署失败时保留可诊断状态，不暴露半就绪实例 |
| 同一助手横向扩容 | 同一 Release 在不同 Runtime 独立就绪 | 新任务按可用资源路由，旧任务的控制仍能找到原执行方 |
| 更换执行环境 | 宿主准备新环境并通过真实检查后切换 | 业务定义不变，不把执行中的动作转移到新后端 |
| 接入复杂问数 | 领域模块、受控数据服务、隔离执行器分别装配 | 问数证据、权限、连续追问和产物保持完整 |

本期覆盖受信模块的标准接入、两类宿主共用装配、独立 data-agent 应用复用、运行隔离与升级。跨 Agent 自主委派、浏览器远控个人电脑、任意第三方代码市场、统一所有管理界面均另行设计。模块部署到两端不授予 Web 访问本机的权限。

## 2. 架构与依赖方向

```mermaid
flowchart TB
  W[Web] --> R[Router 与云端控制面]
  R --> H[云端 Runtime Host]
  D[Desktop] --> L[Local Runtime 管理器]
  A[独立应用] --> B[应用宿主]
  H --> RT
  L --> RT
  B --> RT
  subgraph RT[每个宿主可管理一个或多个 Runtime]
    M[实例管理与容量] --> AD[公共 Agent Adapter]
    P[身份、模型、存储、业务服务和执行环境] --> AD
    AD --> I1[实例 A · 独立装配的 RunService]
    AD --> I2[实例 B · 独立装配的 RunService]
    I1 --> K[同一内核实现 · 各 Run 独立状态]
    I2 --> K
    K --> T[当前工作获准的 RuntimeTool]
    T --> E[Executor · 命令与脚本隔离]
    T --> S[受控服务 · 查询、生图、MCP]
    T --> F[受控文件与 Result 访问]
  end
  G[Agent Release] --> AD
```

图中三个宿主入口表示复用同一套装配代码。它们分别拥有自己的资源和身份域。浏览器只使用应用 API，受信后端加载模块。Adapter 没有常驻 HTTP 服务，执行期资源通过装配时注入的受限接口访问。

| 对象 | 唯一职责与正式事实 | 无权决定 |
|---|---|---|
| Application | 展示、交互、管理工作流和用户输入 | 伪造主体、Grant、执行结果或正式发布 |
| Runtime Host | 管理进程或设备、账号、Runtime 生命周期、资源供给，云端另有 Router 负责调度 | 推断业务意图或覆盖已绑定任务 |
| Runtime | 具有稳定身份、容量和资源策略的逻辑运行环境，管理实例、核实当前资源与授权 | 凭实例已安装授予用户权限 |
| Agent / Release | 领域知识、业务工具、Skill、约束和依赖的定义及不可变制品 | 自选宿主路径、凭据、执行后端或替换内核 |
| Deployment | 哪个 Release 在哪个 Runtime、存储域运行及适用的部署配置 | 替代当前用户和动作授权 |
| Agent Instance | 已装配的服务、依赖句柄及生命周期，一个实例服务多个 Run | 共享用户决策、可变工具集或跨 Run 凭据 |
| Adapter | 校验、解析、组合贡献，绑定宿主端口，交付可释放的实例 | 调模型、接管调度、维护任务账本或代理所有调用 |
| Kernel | Resolver、Planner、Execution、Admission、正式 Action/Result、技术续跑、交付核验 | 决定组织权限、业务口径默认值或宿主部署政策 |
| Tool | 定义一个可调用操作，解析参数并在受限上下文内执行 | 自增权限或自行宣布任务完成 |
| Executor | 标准工具环境与真实隔离，进程、网络、文件、资源限制及命令回执 | 领域选择、Run 状态、业务验收或自动改换后端 |

**大脑只能有一个。** 同一语义决定只由负责阶段作出一次。每实例一个 RunService 是隔离配置的工程方式，各自复用同一内核代码。每个 Run 只有一条正式执行链。增加实例不增加单次任务的模型决策阶段。

## 3. 身份、部署与事实来源

```mermaid
erDiagram
  AGENT ||--o{ RELEASE : versions
  RELEASE ||--o{ DEPLOYMENT : deployed
  RUNTIME ||--o{ DEPLOYMENT : hosts
  DEPLOYMENT ||--o| AGENT_INSTANCE : materializes
  AGENT_INSTANCE ||--o{ RUN : executes
  CONVERSATION ||--o{ RUN : contains
```

图表示正常服务时的关系。实例可销毁和重建，历史 Run 的归属由正式绑定保持。一个进程可管理多个实例，进程、容器、机器都不充当业务身份。

| 事实 | 目标标识与权威来源 | 规则 |
|---|---|---|
| 业务定义 | Agent 目录的 `agentId` | 可编辑草稿，禁止改写已发布版本 |
| 可执行版本 | `(agentId, releaseId)` 指向不可变 Release | 固定模块制品、依赖锁、Skill 版本及摘要、接入协议要求。制品按平台差异构建，声明支持的平台和依赖，不承诺二进制通用 |
| 运行资源 | Host 注册的 `runtimeId`，本机沿用既有账号隔离和执行身份映射 | 端点、容量、凭据引用属于 Runtime。一个端点可服务其多个部署 |
| 部署 | 复用 `AgentExecutionBinding` 的 `(runtimeId, agentId, releaseId, storageDomainId)`，记作 B | 在宿主管理域内唯一。序列化使用既有规范编码，协议版本另行校验。无额外可变的实例 ID 参与业务路由 |
| 实例 | 正式部署 B 对应的活跃物化对象 | 同一 B 至多一个接单者。并行副本先用不同 Runtime。重开用原 B 和有效租约，旧持有者不得写回 |
| 会话 | 宿主已有主体与 conversationId 关联 `(agentId, releaseId, storageDomainId)` | 新会话选有效版本。旧会话逐次核验访问和可续性。切助手创建或返回该助手会话 |
| 任务与 Run | 云端 Task、Assignment、dispatchKey、Run 受理记录和回执，本机及独立应用使用自身既有受理记录 | 每个 Run 持久绑定 B、可信主体和已有策略版本。客户端不能自报 owner、Release、目录或执行器。控制操作从正式记录反查 |
| 决策和证据 | 用户权威、CanonicalRunState、Plan、Action、Result、HIL、正式产物及回执 | Adapter 不复制意图、进度、工具历史、授权或交付真相 |

建议部署配置采用不可变资源引用及版本。变更影响执行语义时先排空同一 B，再重新装配。若要并行保留新旧配置，使用独立 Runtime 或新 Release。即时撤权独立生效，旧配置不能恢复已撤权限。无论版本是否相同，切换存储域均须显式迁移，不从相同路径、名称或内容推断所有权。

**示例。** Runtime R1 同时有 `(R1, general, g1, S)` 和 `(R1, report, r2, S)`。当 Report 的 Python 检查失败，R1 仍能受理通用任务。若 R2 也部署 r2，只有尚未派发且具备相同授权及输入可达性的新工作可以选择 R2。R1 已受理的任务继续按原绑定查询、取消和恢复。

## 4. Adapter 双向契约

建议公共包 `@zhujun/agentloop-agent` 依赖内核公共类型。Multi Runtime、Local Runtime 和独立应用依赖该包。内核不导入应用、Router、账号系统或任何 Agent。业务模块通过公共包定义贡献。模块源码可以独立仓库维护。

### 4.1 Runtime 如何加载 Agent

以下是目标接口草图，省略只读修饰和已有类型的导入。沿用现有 AgentModule 和 AgentContributions 的概念，在各宿主同步迁移，避免额外的包装协议。

```ts
interface AgentModule {
  manifest: AgentManifest
  requirements?: AgentRequirements
  prepare(context: AgentModuleContext): AgentContributions | Promise<AgentContributions>
}

interface AgentContributions {
  skillSelection?: readonly AgentSkillSelection[]
  planningKnowledge?: AgentPlanningKnowledge
  tools?: readonly RuntimeTool<unknown>[]
  runToolProvider?: RunToolProvider
  domainContext?: { mode: DomainContextMode, provider?: DomainContextProvider }
  modelToolFilter?: RunModelToolFilter
  systemPrompt?: string
  skillActionContinuation?: RunOptions["skillActionContinuation"]
  startup?(): Promise<void>
  close?(): Promise<void>
}
```

| 接口 | 公共规则 | 迁移取舍 |
|---|---|---|
| Manifest | 名称、描述、版本化 schema、能力和服务需求的短说明 | 目录可见性来自宿主。展示标签不能用于 grant 或推测工具归属 |
| Requirements | 分开声明必要与可选的运行依赖、服务契约及隔离下限 | 指明命令、包、版本约束及服务类型。绝对路径、环境变量值、网络白名单和密钥由宿主管理 |
| Prepared Skills | 宿主按 Release 解析包根、来源、版本、摘要和声明，先核验制品再加载模块 | 复用已准备包。开发目录经同一准备流程。拒绝重名、来源及摘要不符、动态动作绑定冲突 |
| 领域贡献 | 默认可为空。受控注入 Resolver 知识、规划知识、领域投影、确定性业务结果解释及专属工具 | 禁止任意展开 RunOptions。时区等运行配置由部署配置承载。已存在的模块限制逐项迁为只收窄的领域规则或宿主政策 |
| 生命周期 | 准备、校验、启动、停止接单、释放。故障按获取顺序逆向释放 | startup/close 只管理实例资源，不传 RunService。共享资源由宿主按租用关系归还，关闭实例不停止其他使用者 |

简单模块只需提供 Manifest 和返回空贡献的 prepare。既无领域需求也无专属工具时，不强制添加空目录、规划知识、状态提供器或新模型调用。

### 4.2 宿主装配入口

建议宿主只调用一个公共实例工厂。下面的 HostAssemblyInput 是宿主私有输入，只有其中的 AgentModuleContext 会传给模块。接口草图中的服务名由受信模块的依赖声明约束，不能通过字符串访问任意服务。

```ts
interface AgentModuleContext {
  preparedSkills: readonly PreparedAgentSkill[]
  moduleConfig: Readonly<Record<string, unknown>>
  services: BoundServiceFactories
}

interface HostAssemblyInput {
  binding: AgentExecutionBinding
  module: AgentModule
  context: AgentModuleContext
  executor: RuntimeExecutorConfiguration
  host: HostResources
}

interface AgentInstance {
  readonly binding: AgentExecutionBinding
  readonly runs: RunService
  readonly skills: SkillService
  drain(): void
  canRetire(): Promise<boolean>
  close(): Promise<void>
}

declare function assembleAgentInstance(input: HostAssemblyInput): Promise<AgentInstance>
```

HostResources 表示宿主已绑定的持久化、模型、授权、受控工作空间、归档和宿主工具等既有依赖。工厂不得把它整体下传。BoundServiceFactories 只包含该模块声明且宿主允许的服务类型。实例句柄仅对宿主内部可见，应用通过已有控制端口调用，业务模块不能调用 runs 或自行启动第二次任务。

以视觉设计为例，模块准备时取得生图服务工厂，定义工具及其参数。用户真正调用时由工具把可信 ToolExecutionContext 交给工厂，宿主据此校验当前用户、部署、模型授权与服务状态并发起请求。模型只填写画面描述。撤权后关闭入口，不能继续使用装配时的旧凭据。

### 4.3 Agent 如何使用 Runtime 资源

**双向指能力交换，权限随作用域收窄。** 模块只能获得本阶段所需的服务句柄。受信后端从当前正式上下文解析实际对象。模块不持有可以任意切换用户或指定远端地址的 Runtime 管理对象。

| 阶段 | 注入内容与现有承载 | 失效与检查 |
|---|---|---|
| 加载与 prepare | 已核验的模块元信息、已准备的 Skill 清单、非敏感配置、可用服务的工厂 | 不提供用户、数据库、模型工厂、通用命令接口、全局可写工作区或长期凭据 |
| 实例启动 | 依赖检查结果、必要服务的受限客户端、按实例隔离的资源 | 部署撤销、资源配置变化或关闭时释放。共享客户端不能缓存某一用户身份 |
| Run 准入 | 宿主在受理事务内绑定主体、会话、场景、允许连接和业务设置版本 | 重试沿用原受理记录，恢复时验证原版本和当前授权。场景变更不得沿用原用户的绑定 |
| 决策与上下文 | 使用 DecisionHost、DomainContextProvider、已有受控正式事实读取与领域存储 | 按 runId、owner、当前 intent/plan/step、revision 校验。提供精确所需事实，隐藏无关历史和凭据 |
| Action 执行 | RuntimeTool.execute 获得 ToolExecutionContext，调用绑定服务、受控文件/命令接口或已授权 Result reader | 每次按当前 grant、来源和版本复验，动作结束后句柄不能被其他 Run 复用 |
| 提交后 | 通过 updateAfterToolCommit、已有 Run 终态和正式产物事件触发投影或记忆处理 | 按正式事件或回执身份幂等，写入失败保留可诊断缺口，不覆盖原始结果 |

服务绑定采用已有工具来源、Skill 包和宿主集成配置。类型化服务工厂只解决实现注入，例如生图、语义查询。不得再维护一份业务能力到工具名称的映射。宿主可限制或拒绝，模块没有放行命令、授予模型访问和关闭沙箱的权限。

## 5. 工具、上下文与执行器

### 5.1 工具定义权和选择权

[RuntimeTool 与 ToolRegistry](../packages/agentloop/src/tools/tool-registry.ts) 是操作契约和运行注册入口。工具定义者维护名称、用途、能力、参数 schema、解析、执行和必要的结果解释。注册、向模型展示、工作准入、实际授权和交付核验分别有独立依据。

| 来源 | 唯一定义者 | 接入方式 |
|---|---|---|
| 内核基础操作 | 内核的文件、命令、Result、控制及交付工具 | 使用既有内建工具工厂和当前工作投影 |
| Agent 领域操作 | 模块提供者，如 Design 的 imageTool 和 Data 的语义工具 | 通过 tools 或按 Run 的受控 provider 贡献 RuntimeTool |
| 宿主公共操作 | 宿主已启用的浏览器、搜索、Connector 等集成 | 沿用宿主静态、动态和按 Run 来源，保留当前授权 |
| 外部 MCP | 远端声明操作，受信适配器负责协议映射 | 复用 MCP loader，保留原业务字段、来源及撤权语义 |
| Skill 声明动作 | Skill 包的 executor/action 声明 | 内核按已验证版本生成动作工具，受控委托命令执行，不手工重建 schema |

**工具来源如何合并**

 宿主依据正式连接绑定，将连接集合按已登记来源分组，每个 provider 仅收到归它处理的子集。拒绝未知来源和冲突归属。空子集不调用。内核现有 RunToolProvider 仅在有连接时解析，固定语义连接由宿主在受理时绑定，不能要求模型或前端重填。对各来源产生的操作在本实例、本 Run 的有效注册范围查重，发生同名冲突时定位来源并拒绝受影响的装配或准入。不同实例可有同名操作。静态和动态工具走同一规则，不能靠覆盖顺序决定。

Runtime 按工具声明派生能力目录。规划只看合法候选和必要摘要，Execution 只看当轮获准的 schema。领域过滤器只能收窄自身工具的可见集合，不能删掉必要的内核控制、修正和交付入口。已授权不等于必须使用。检查实际调用时仍需核验主体、Grant、包版本、当前配置和服务权限。

### 5.2 决策与正式事实

| 阶段 | Runtime 确定性提供 | 模型真正决定 |
|---|---|---|
| Resolver | 当前用户权威、有效更正、输入及短能力视图 | 本轮改变的目标或约束 |
| Planner | 已生效目标、输入候选、Skill 与业务能力摘要 | 仅在需要时决定未决方法或 v2 工作图 |
| Execution | 当前工作、已绑定方法、精确输入、真实回执、可用工具 | 局部方法、业务选择、必要修正、候选与定稿 |
| 有限审阅与发布 | 正式候选、必要证据、实际覆盖和交付回执 | 可选审阅给出建议，Execution 决定采纳。Runtime 核验发布条件 |
| 技术续跑 | 原任务绑定、checkpoint、租约与 fence、版本和当前权限 | 业务修正仍由 Execution 负责，技术恢复不引入新的决策者 |

新 Run 维持 execution-led-v1，auto_approve 无内部审阅调用。advisory 沿用现有次数和条件。工作变更沿用 request_work_transition。正式提交后才更新领域投影。引用、摘要、局部窗口均不替代同版本同范围的精确证据。历史读取不重放原动作。Adapter 不添加 Prompt 串接层，不改变默认布局、工具顺序、上下文释放或缓存规则。Chat 与 Responses 都在最终请求边界核对。

### 5.3 Executor 的职责和信任边界

沿用 [Runtime Executor](../packages/agentloop/src/computer/runtime-executor.ts) 和 ComputerExecutor。一个 Runtime 按既有执行身份绑定经验证的命令环境，各实例共享满足要求的资源。命令依赖兼容时可共享，若两个助手要求互斥的解释器或隔离策略，首版拒绝冲突部署，明确建议新建满足条件的 Runtime。不得运行中修改进程全局环境来切换 Agent。

1. 宿主解析声明，绑定可信入口、实际目标、必要依赖和只读根。安装变更通过部署管理执行，不由模型寻找解释器或安装依赖。
2. 通过 prepareRuntimeExecutor 固定配置。受管实例采用标准沙箱或受信 host transport，禁止叠加双后端或因拒绝而改用本机执行。
3. 通过 verifyRuntimeExecutor 走真实执行路径验证声明。远端或容器后端由宿主分配符合后端规则的专用检查工作区，无真实用户数据。记录能力、环境版本和检查结果。只验证已声明项，不能用一张测试图证明 Office 可用。
4. 运行时将工作区、只读 Skill、显式可见目录、网络和资源限制绑定到实际后端。命令、脚本、复合工具内部命令使用同一受控路径。检查虚拟环境目标未替换，禁止把宿主 home、整仓或凭据目录加入允许范围。
5. 后端处理超时、取消、子进程清理、输出限制和执行安全。动作失败按真实错误和回执返回。无确定回执时不由 Adapter 换实例重试或伪造成功。内核继续使用已有 Action/Result，不引入额外效果分类。

**能力边界。** 系统沙箱、Docker 和远程后端能强制的网络、资源和文件限制不同。宿主按可验证能力匹配部署，未证实的隔离要求视为未满足。必要依赖失败只阻断依赖它的实例或共用受损资源的实例。可选依赖缺失要从工具视图移除并提示限制，不能把明确要求的交付静默换成低规格结果。

**模块边界。** 宿主进程内的 JS/TS 可以直接访问操作系统。Executor 只保护经它执行的操作，TypeScript 接口、签名或入口摘要不能隔离恶意模块。首版仅装载来源受信、依赖树和制品可核验的代码，在 import 前验证。非受信模块需要独立进程或容器、受限通信、资源配额和撤权机制，完成前拒绝加载。共享进程也无法保证进程崩溃只影响单实例，强故障隔离用独立宿主进程。

## 6. 接单、执行、恢复和升级

### 6.1 部署与就绪

部署流程为选择或创建 Runtime → 解析 Release 和资源 → 验证制品与环境 → 准备贡献 → 校验冲突 → 启动实例 → 注册就绪。实例管理器按 B 合并同一启动请求。异常停止在失败实例，逆序清理临时资源，保留失败阶段和可操作原因。完成检查前不进入路由候选。

| 运维状态 | 新任务 | 已绑定任务 |
|---|---|---|
| 准备中、失败或离线 | 不接单 | 保留绑定和证据，恢复时重新核验 |
| 就绪 | 检查授权、版本、能力与剩余容量后受理 | 按原绑定控制 |
| 排空中 | 禁止新 Run | 允许仍具授权的已有 Run、HIL 和技术续跑，执行前重新占用容量 |
| 已停止 | 不接单 | 历史可按权限检查，禁止跨版本自动执行 |

以上为由部署意图、宿主存活、实例检查和现有运行记录派生的运维视图。排空不同于紧急撤权，后者立即阻止已失效权限的使用。运行态不另建一套业务任务状态。

### 6.2 正常任务与控制路径

```mermaid
sequenceDiagram
  participant U as Web 或 Desktop
  participant H as 可信宿主或 Router
  participant M as Runtime 实例管理
  participant I as 已绑定的 Agent Instance
  participant K as Kernel
  participant T as Tool 与实际后端
  U->>H: 选择助手，提交会话、消息和请求标识
  H->>H: 认证、幂等、会话版本、授权、容量
  H->>M: 按正式部署绑定派发
  M->>I: 核验实际绑定、当前可用性和租约
  I->>K: 受理时持久化归属及必要业务版本
  K->>K: 继承有效目标，按需规划和选择方法
  K->>T: 依据当前工作和实时授权执行
  T-->>K: 结果或真实错误
  K->>K: 提交正式记录，更新领域投影并核验交付
  K-->>H: 正式事件、结果和产物句柄
  H-->>U: 授权后的用户视图
```

- **容量。** 先检查全 Runtime 可用槽位，再检查实例限额。Runtime 总上限取配置与实际能力中较小值，各实例上限不得相加当总量。在同一准入临界区扣除尚未计入快照的保留量，接单端再次核实。重复提交、已计入的预约不重复计数。暂停等待用户不占执行槽，仍保留恢复所有权。恢复、重试和新任务争用同一限制。
- **重试。** 相同作用域和请求标识且指纹一致时返回原任务。更换 Agent、输入、场景或其他有效参数引发冲突。派发确认丢失时用原 assignment 和 dispatchKey 查证，禁止凭超时推断未执行。宿主保留受理和绑定失败的可检查记录，未完整提交前不得调用模型或工具。
- **控制。** 查询、SSE、取消、补充输入、HIL、checkpoint、历史和产物读取均从已受理绑定定位，再查当前主体授权。前端当前选中的 Agent 不参与旧 Run 寻址。HIL 以正式等待及当前请求版本为准。子续跑继承原部署来源，独立核验权限与 fence。
- **持久化。** 在同一存储事务写入可原子提交的绑定和引用。跨 Router 与 Host 使用既有预约、接单、确认和对账，禁止假定跨库原子性。重启时先恢复归属，再仅向对应实例交付其 Run。无法证明归属时保持只读并记录原因。
- **历史和工作区。** 主体、Agent、存储域及会话共同限制可见性，data-agent 另有授权场景。历史搜索、记忆、上传、临时文件、导出、预览和下载逐项校验。已固定的底层归档内容可共享字节，来源和权限不能合并。

### 6.3 版本切换、排空与回退

1. 新 Release 使用新 B 并行准备。通过真实能力检查和最小业务验收后，切换新会话的默认版本。会话沿用原 Release，不默默切换业务定义。
2. 若旧会话仍可继续，旧部署保持可服务这些会话。进入排空前明确截止策略。排空后已有 Run 仍可处理授权内的 HIL 与续跑。旧会话发起新 Run 必须命中同版本可用部署或得到明确的开新会话提示。
3. 核对该 B 的未确认派发、执行中 Run、开放 HIL、未消费检查点、技术恢复和未提交交付。全部处理完才关闭实例。历史与归档按既有保留规则管理。
4. 新版本有问题时将后续新会话指回经复验的旧版本。已受理工作继续绑定原版本。缺失依赖、身份或权限时报告具体限制，不把新版本任务交给旧代码执行。
5. 确需撤销访问时立即更新授权，在下一决策、工具调用及读取前复验。正在执行的请求按后端取消能力处理，取消失败不得声明实际已停止。

## 7. 四个 Agent 如何接入

| Agent | Agent 所有 | 宿主与服务所有 | 部署检查 |
|---|---|---|---|
| General | 最小 Manifest，默认空贡献 | 已开放的基础工具、公共 Skill、模型、浏览器、连接器 | 无专属工具时仍可工作，避免把其他助手专属资源并入 |
| Report | 专属 Skill、named-actions、知识、输入缺口、空数据、交付集合与证据解释 | 受信 Python 环境、只读依赖、连接及授权 | 解释器目标、模块可导入、业务脚本及多文件交付、交互续跑 |
| Design | 设计知识、Skill 和生图工具定义 | 受控生图服务、模型凭据和受信运行依赖 | 生图缺失时保留独立可用的矢量或 HTML 能力。有生图授权时检查完整响应及 PNG |
| Data | 问数方法、领域投影、语义工具、证据解释、查询记忆规则 | 身份场景绑定、数据服务、历史及受控存储、隔离容器 | 跨用户和场景隔离、目录版本、SQL 只读网关、正式结果承接、计算、导出及绘图 |

### 7.1 Data Agent 的两条执行路径

```text
同一 Run / 当前任务的正式授权
  ├─ 语义工具 → 受控业务服务 → 语义目录、只读查询、结果计算与完整导出
  └─ 通用命令 → ComputerExecutor → 受信 transport → Broker → 隔离任务容器
共同返回既有 Action / Result → 领域投影 → 定稿、核验与交付
```

- 模块只声明领域需求。场景选项由应用提供，宿主验证权限后固定实际主体与场景。既有查询契约、工具过滤、编译设置和记忆策略按 Run 保留，恢复时读取已提交版本。
- 数据服务保管连接和私有脚本，处理确定性绑定、编译、只读、审计、来源范围及回执。业务口径由当前智能体结合语义库决定。已采用字段、时间和关系从正式结果继承，记忆提示不构成已采用证据。
- 专属语义连接由宿主绑定，不能在通用 MCP 授权中扩大。模块不得将整份私有 Skill 脚本公开给通用命令。保留当前拒绝私有目录直接执行的政策，并以实际容器挂载、文件和服务边界兜底。复合转换工具同样受约束。
- 查询、计算和导出在已授权的正式输入上完成。大表局部预览不足以证明全量交付。查询证据和完整文件均需实际回执。隔离绘图不可用时可保留已核实查询结果，不能宣布整项工作完成。
- 独立 data-agent 对外提供的 MCP query 会创建完整 Run。它与内核调用底层语义工具分开。标准接入不在同一问数决策里递归启动第二个 Agent，不增加模型审阅或重新规划。

## 8. 产品入口和完成标准

管理端保留 Agent、版本、Runtime、执行环境和部署的独立视图。部署入口提供“绑定现有 Runtime”和“新建并部署”，展示不满足的依赖、影响范围、可用服务和排空条件。用户只看到获准的助手、所在环境及可用性。Desktop 允许用户在本机选择授权 Runtime，显示实际助手和执行位置。Web 不显示未经授权的设备。切换助手时隔离草稿、上传引用、连接偏好、事件游标与当前请求。

可观测数据沿用现有 Run、request、attempt、assignment 和部署维度。记录装配耗时、检查覆盖、工具来源与数量、授权拒绝原因、首轮决策、修正次数、完整交付、模型调用、耗时和 usage 覆盖。不记录私有推理、凭据、完整 SQL、业务正文或文件内容。诊断按层返回一个可定位原因，包括阶段、受影响范围、可修复项及已有正式回执引用。

验收需要同时覆盖简单助手的接入成本、同一 Runtime 的多实例隔离、同一 Release 跨宿主业务一致性、实际执行环境、data-agent 问数与证据质量、旧任务的授权读取和原绑定续跑。详细测试和发布条件见[改造方案](agent-adapter-runtime-migration-20270101.md)。

### 设计依据

- [仓库最高层约定](../AGENTS.md)和[决策与修正范式](decision-and-repair-paradigm-20261220.md)
- [既有模块接入指引](sub-agent-development-and-integration-guide.md)和[模块边界实施记录](sub-agent-boundaries-d1-d5-results-20261213.md)
- [云端和本机的应用边界](MULTI-RUNTIME-DESKTOP-BOUNDARY.md)及[标准执行器实施记录](runtime-executor-standard-20261215.md)
- [正式结果驱动下一步](standard-execution-paradigm-20261218.md)及[执行自主恢复记录](verification/execution-owned-recovery/20261231/README.md)
