# Multi Runtime 子 Agent 开发与接入指引

版本：v1；2026-12-12 起草，2026-12-13 完成核对。以当前工作区的 Multi Runtime Report-agent 为案例，面向业务模块开发者、平台集成者和部署维护者。

本文的“子 Agent”指 Multi Runtime 中可注册、授权、发布并拥有独立工作区的业务 Agent。它通过 `AgentModule` 接入平台，由宿主通过 `@zhujun/agentloop-agent` 装配实例。一个节点可承载多个实例，当前各 Agent 独立运行；未来需支持通用 Agent 下达任务、统一规划不同子 Agent 的工作及统一产物视图。未来协作尚未实现，但其职责边界约束当前开发，详见[讨论 D11](sub-agent-boundary-discussion-20261212.md#d11-未来跨-agent-协作与当前职责边界)。

D1–D5 与 D8 的源码改造及验证边界分别见[实施记录](sub-agent-boundaries-d1-d5-results-20261213.md)和 [D8 记录](sub-agent-d8-mcp-results-20261213.md)。现有服务未因此自动升级，其他事项按各自状态处理。

标记约定：**现行契约**来自当前源码；**开发约定**是本文提炼的接入要求；**待讨论**见[边界与优化讨论](sub-agent-boundary-discussion-20261212.md)。示例中的 `<…>` 必须替换为真实构建值；示例地址和路径不是部署结果。

**当前讨论重点**：内核、平台与子 Agent 的职责及标准接入契约。讨论项 D6、D7、D10 涉及开发态／部署态、制品核验和 SDK 工程化，暂缓关注；本指引已有相关说明保留作参考，不作为当前职责收敛的前置条件。D11 仅以未来协作需求约束当前边界。

## 1. 先判断需要开发哪一层

| 需求 | 优先落点 | 判断依据 |
| --- | --- | --- |
| 在现有助手中增加一种报表、查询或文档工作流 | Skill | 复用相同的 Agent 身份、平台策略和运行环境 |
| 建立独立业务助手，具有业务规则、Skill 集、数据接入或隔离要求 | AgentModule + 独立 Host 部署 | 平台可独立发布、启停、授权和路由 |
| 提供 Report 这类业务 API 能力 | 封装为 MCP，由平台统一管理 | 子 Agent 选择绑定；平台的 126 邮箱等 Connector 是另一类现有集成，不将业务 API 封装混称为该类 Connector |
| 增加通用规划、执行、证据、评估或恢复机制 | 内核 | 多个应用共享的协议或机制，不能靠某个业务 Prompt 代替 |
| 定制助手选择、模型设置、任务列表、下载或管理界面 | Multi Runtime 应用 | UI 与控制面属于应用，通常不进入业务模块 |

**接入完成的最低结果**：用户经平台授权进入业务助手，选择平台模型并提交任务，绑定正确的 Release/实例/存储域，业务能力在当前权限下执行，证据和产物经过正式验收，最终可从平台读取交付结果。

## 2. 三层职责与正式运行链

| 层次 | 拥有的职责 | 子 Agent 的使用方式 |
| --- | --- | --- |
| AgentLoop 内核 | CanonicalRunState、通用及领域规划、模板选用与实例化、PlanDraft/Admission、Action/Result、Skill/grant、工具执行、HIL、工作产物、Assessment、恢复与上下文协议 | 注入业务知识和模板，由内核规划；不另建 Run 状态或完成判定 |
| Multi Runtime 应用 | 账号和可信身份、Agent 目录、Release/Deployment、用户访问、Agent 策略、模型与 Integration 管理、路由和实例绑定、上传传输、Web 展示与下载 | 由应用装配模块；不为每个业务助手复制一套控制面 |
| 业务 AgentModule | 固定业务规则、Skill 包、额外领域知识与规划模板、确定性业务代码、所需运行依赖、领域执行授权 | 通过标准入口注入知识与能力；不创建 Planner、RunService、登录服务或 HTTP 服务 |

**面向未来协作的要求**：规划、委派与依赖协调、上下文／Result 交接、状态、评估和产物身份属于内核；平台负责可信目录、授权、路由与统一展示；业务模块只贡献领域能力。未来通用 Agent 发起任务时仍复用这些机制，不在通用 Agent 或各子 Agent 中分别实现调度器、任务状态和交付协议。统一产物视图由平台基于内核正式产物及任务关联聚合，保留来源、版本和访问边界。当前接入不增加跨 Agent 调度或虚构父子任务身份。

```mermaid
flowchart TD
  U[用户选择业务 Agent 并提交任务] --> R[Router：账号校验、当前访问策略、会话绑定]
  R --> H[绑定的 Runtime Host：核验部署与模块库存]
  M[AgentModule：业务规则、Skills、规划与授权扩展] --> F[createAgentRuntime]
  F --> H
  H --> P[内核 Planner 与 Admission]
  P --> E[内核执行：当前授权、Skill 动态动作、工具与沙箱]
  E --> S[业务脚本 / 当前业务 API 封装 / 平台 MCP]
  S --> V[Result、证据回执、文件与产物登记]
  V --> A[候选提交与 Assessment]
  A --> D[正式交付、归档和平台展示]
```

Report 的具体流程：Planner 选择匹配的报告 Skill 和交付目标，Skill 在执行期处理自身取数和生成流程。公司名称、地区或账套范围未解析时，Skill 先调用当前 Runtime 授权目录中具有相应能力的 MCP 工具，依据完整实际 Result 确认范围；MCP 不可用或无法唯一匹配时不能猜测公司代码。Planner 不需要读取 Skill 正文或规划账套查询细节。

Report 业务 API 已独立封装为 `shared-mcp/report-data-mcp`；平台统一管理 MCP，子 Agent 只选择绑定。部署与真实业务验收单独执行。

## 3. Report-agent 的现行参考实现

源码唯一入口为 [`apps/agentloop-multi-runtime/agents/report-agent/`](../apps/agentloop-multi-runtime/agents/report-agent/README.md)，旧 `examples/report-agent-module/` 只保留迁移说明。

| 文件 / 目录 | 可借鉴的职责 |
| --- | --- |
| [`module.mjs`](../apps/agentloop-multi-runtime/agents/report-agent/module.mjs) | `prepare`、模型包装、运行环境、当前授权与启动期动作索引 |
| [`src/report-system-prompt.mjs`](../apps/agentloop-multi-runtime/agents/report-agent/src/report-system-prompt.mjs) | 固定报告规则、真实状态区分、候选交付要求 |
| [`src/report-planning-context.ts`](../apps/agentloop-multi-runtime/agents/report-agent/src/report-planning-context.ts) | 领域 PlanningExtensionContext、候选范围保留、Resolver 与 Planner 提示边界 |
| [`src/skill-catalog.ts`](../apps/agentloop-multi-runtime/agents/report-agent/src/skill-catalog.ts) | 发现带正式声明的业务包，按包来源和当前权限过滤 |
| `skills/` | 业务声明、完整 Skill 正文、动作清单、脚本、模板与静态资产 |
| [`python/report_agent_runtime/runner.py`](../apps/agentloop-multi-runtime/agents/report-agent/python/report_agent_runtime/runner.py) | 报告执行、逐主体状态、文件摘要与证据回执 |
| [`python/report_agent_runtime/mcp_client.py`](../apps/agentloop-multi-runtime/agents/report-agent/python/report_agent_runtime/mcp_client.py) | 消费 materialize_result_json 保存的原生 MCP Results；精确匹配请求参数、保留来源回执，大结果完整读回并校验 SHA-256；脚本不连接 MCP、不持有上游配置 |
| [`scripts/package-report-agent.ts`](../apps/agentloop-multi-runtime/scripts/package-report-agent.ts) | 从维护源码产生不可变库存包 |

本次源码核对发现 **4 个**业务声明包：`prepay-overdue-report`、`banned-supplier-report`、`enterprise-info-query`、`hr-report`。历史接入记录中的“5 个包”和原模块 README 中的账套目录 Skill 描述已过时；本次已修正模块 README，公司／账套目录查询现走 Runtime MCP。`hr-report` 是 Report 的 Skill，不表示另一个 HR Agent 已接入。

## 4. 标准交付结构

业务模块建议按以下结构组织；可在独立业务仓库开发，但交付时应能由明确的文件白名单构建：

```text
agents/example-agent/
  module.mjs
  README.md
  src/
    system-prompt.mjs
    planning-context.ts          # 可选：领域知识／规划模板声明，不实现 Planner
    skill-catalog.ts            # 仅在需要自定义可见性时提供
  skills/example-report/
    agentloop.skill.json
    SKILL.md
    agentloop.executors.json    # 有稳定脚本动作时才需要
    scripts/
    assets/
  python/example_runtime/      # 可选；其他语言同理
  requirements.txt              # 使用 Python 时提供依赖声明
  module-recipe.json            # 经审查的打包白名单
```

包外另交付部署配置、密钥引用、依赖锁定证据、测试记录和回退方案。`.env`、凭据、venv、模型密钥、数据库、运行输出及历史记录不得打入源码库存包。

Report 当前有独立 `requirements.txt` 和 venv；这不等于已提供完整依赖 lock。生产交付应补足可重建的依赖锁定或镜像 digest，不能把本机安装状态当作版本证据。

## 5. 实现 AgentModule

### 5.1 最小可装配模块

以下是可直接作为 `module.mjs` 的无业务工具起点，仅用于验证平台注册、会话和模型链路：

```javascript
export default {
  manifest: {
    schema: 'agentloop.agentManifest/v1',
    agentId: 'example-agent',
    displayName: '示例业务助手',
    description: '说明本助手处理的业务目标。',
    capabilities: [],
  },
  prepare() {
    return {
      runOptions: {
        systemPrompt: '依据当前用户要求回答；缺少业务来源时明确说明缺口。',
        timeZone: 'Asia/Shanghai',
      },
      skillSelection: [],
    };
  },
};
```

此模块不贡献 Skill 或业务数据连接。Host 统一提供 required sandbox，computer_run_command 无需模块授权钩子或 Skill 动态动作绑定；实际命令仍受内核执行契约和沙箱范围约束。

### 5.2 SPI 对照表

以 [`agent-module.ts`](../apps/agentloop-multi-runtime/src/platform/agent-module.ts) 和 [`runtime-factory.ts`](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts) 为准。该 SPI 当前位于 Multi Runtime 应用内，尚不是独立版本化开发 SDK。

| 扩展点 | 用途及约束 |
| --- | --- |
| `manifest` | 业务身份与目录元数据；`capabilities` 是声明，不是授权证明 |
| `requirements` | 声明 commands、pythonModules 或 pythonLibrary。宿主绑定解释器和模块根，通过实际执行器验证 |
| `prepare(context)` | 接收受控 moduleConfig、preparedSkills 和可选 imageGeneration。领域服务由受信工厂注入 |
| `skillOptions` | 仅贡献 Skill 目录、包根或包声明；宿主合并来源，模块不替换 SkillService 存储或可见性实现 |
| `skillSelection` | 声明 `{name, origin}`，origin 为 agent/kernel/host；宿主以实际加载来源、包身份及当前策略统一筛选。undefined 使用宿主候选，[] 不选任何 Skill |
| `planningKnowledge` | name 及至少一项 forSkills(已选 Skill) 或 resolverGuidance；仅投影领域知识，不接收模型、Run 状态或持久化接口，不返回计划提案 |
| `tools` | 标准 RuntimeTool 数组，增补 Host 与平台 Integration 工具；同名冲突明确拒绝，不覆盖原工具 |
| `runOptions` | 仅允许 systemPrompt 和 skillActionContinuation。环境和执行器由宿主配置 |
| `runToolProvider`、`modelToolFilter`、`domainContext` | 按已授权连接分配工具来源，按 Run 收窄工具并从正式事实生成领域视图 |
| `authorizeTool(call)` | 可补充非命令领域工具约束；computer_run_command 不经过该模块钩子，平台当前访问仍先独立核验 |
| `startup()` / `close()` | 初始化和关闭模块资源，不注入 RunService 或状态访问；Host 统一负责 drain、HIL／恢复检查和退役 |

**配置归属**：模型配置、目录、凭据、实例创建和 Run 模型绑定统一由 Host/平台管理，子 Agent 直接消费注入能力，不额外配置模型。运行评估方式、`promptLayout` 和新 Run 的 `planningDraftProtocol: "v2"` 同样由 Host/平台管理。

**已确认的扩展边界**：

- **modelFactory 不向子 Agent 暴露。** SPI 已移除该字段；JS 模块传入该字段或 wrapModel 也会在装配时被明确拒绝，不通过 moduleConfig 另建模型配置和创建路径。
- **规划能力只通过知识／模板注入扩展。** 子 Agent 提供额外领域知识、业务约束和规划模板及适用条件；内核负责按当前任务选择、实例化、生成计划及修复。此前“plannerFactory 有界暴露”明确为有界输入扩展，不向子 Agent 提供 Planner 创建、替换或执行回调，也不要求其自行生成 PlanProposal。当前 PlanningExtension 的 plan_proposal 能力不能直接当作子 Agent 的标准入口。
- **工具与 Skill 通过标准机制注入和扩展。** 工具复用 RuntimeTool、平台 Integration 或 Skill schema 动态动作，Skill 复用包声明与加载机制。宿主统一校验来源、合成目录、处理冲突和当前授权，模块贡献领域实现与限制。不能依赖 runOptions 展开或数组覆盖替换宿主能力，也不能把注册等同于授权或激活。
- **子 Agent 可挑选所需内核 Skill。** 在 Planner 筛选 Skill 的流程中应用子 Agent 的选择策略，统一处理业务包与内核已有包；子 Agent 声明需要的能力范围，内核再按任务选择具体 Skill、角色和依赖。选择策略不创建 Planner，也不扩大平台授权。
- **沙箱命令统一开放。** computer_run_command 由内核沙箱执行器承接，子 Agent 无需实现 authorizeTool，也不要求命令绑定 Skill 动态动作；平台身份与访问核验、沙箱执行和证据记录各自在原有层次落实。
- **平台授权直接升级。** 统一使用用户 Agent 访问和 Agent 共享策略，删除旧 grant 双读、求交与回退。D5 不保留旧授权协议兼容；内核执行 grant 和已有 Run 的正式绑定保持各自职责。
- **MCP 由平台统一管理，子 Agent 选择绑定。** Report 业务 API 已在源码中通过独立 MCP 提供；子 Agent 只引用平台服务 key，不负责服务注册、地址／凭据配置、连接或生命周期管理。
- **交付能力由内核统一提供。** 子 Agent／Skill 只声明业务产物和质量要求，通过标准工具产生文件与结果；登记、引用、证据绑定、候选、Assessment 和正式交付复用内核，不实现独立交付流程或协议。
- **当前独立，未来复用同一契约协作。** 通用 Agent 委派、多 Agent 工作规划和统一产物视图是未来需求；现在将规划、状态、交接和产物机制归内核，平台负责实际调度与视图，子 Agent 不预埋自己的协作框架。

完整字段归属和迁移要求见[讨论 D1](sub-agent-boundary-discussion-20261212.md#d1-模块贡献能力与宿主控制策略的边界)。D1–D5 的 SPI、装配与授权改造及 D8 的 MCP 迁移已落实到源码；D9 和 D11 按各自状态处理。

### 5.3 实现业务版时的步骤

1. 校验 `moduleConfig`，明确必填项、可选项和错误码。Report 只要求绝对路径 `python`；上游 API 地址、凭据、分页和 HR 组织目录由独立 MCP 服务维护，不能写入模块配置或 Skill。
2. 注册本模块的 Skill 包来源，并声明自己需要哪些 Skill，包括宿主已有的内核 Skill。使用正式来源与包身份匹配；Report 的 moduleConfig.kernelSkillNames 可显式选择内核 Skill，业务包与内核包经过同一个筛选入口。
3. 每次发现、规划和工具执行时重新查询当前访问策略。可缓存不可变动作描述，不能缓存用户权限或凭据。
4. 按标准机制贡献 Skill 和工具，并声明额外领域知识、约束或规划模板。由宿主装配来源、内核组织规划，不在模块内读取 Run 表补全规划上下文或实现 Planner。工厂最终创建唯一 `RunService`、`SkillService`、归档与 RuntimeHostService。
5. 在 `startup` 中初始化必要资源，在 `close` 中清理自身资源。Skill schema 动态动作由内核生成和注册，模块不额外建立一套动作定义或执行器。准备失败应使 Host 无法进入可用状态，不能带缺失依赖接收业务任务。

### 5.4 统一挑选业务与内核 Skill

子 Agent 的两种贡献分开处理：**增加包来源**用于提供新的业务 Skill；**声明选择范围**用于挑选本 Agent 需要的 Skill，可以包含已由宿主提供的内核 Skill。使用内核 Skill 无需复制其源码或重新打包一份业务副本。

统一流程为：宿主合成真实来源和当前可用候选 → 内核筛选时应用子 Agent 的选择策略 → Planner 按任务确定具体 Skill、角色和依赖 → Admission、grant、激活与执行。子 Agent 控制自己的候选范围，当前任务规划继续归内核。

例如，报告 Agent 可选择报表业务包和需要的内核文档 Skill；未选中的内核 Skill 不进入该 Agent 的规划范围。选择只表示该 Agent 需要该能力，不代替平台授权、Skill 加载或实际执行证据。

使用声明式 skillSelection，由 Host 复用 SkillService.selectVisibleSkills 执行筛选。origin 与实际加载来源匹配，并核对 discovered 身份及 packageHash；不能将同名私有包或包缓存路径误认为内核来源。已声明但未加载的包在装配时报告 selected_agent_skill_unavailable；当前权限独立生效，规划重新校验原候选范围，避免刷新时扩大候选。

Report 已移除本地专用可见性／授权钩子和动作索引，moduleConfig.kernelSkillNames 默认 []，可设置如 ["docx"]。所选项还须被 Host 加载且符合 Agent 当前 Skill 策略。详见[讨论 D3](sub-agent-boundary-discussion-20261212.md#d3-子-agent-的统一-skill-挑选入口)；旧模块的 selectSkills／wrapModel／plannerFactory 入口已移除，发布前须更新业务模块包。

## 6. 开发 Skill 和确定性动作

### 6.1 三份声明各管什么

这里的动作指内核基础工具和基于 Skill schema 生成的动态动作；不存在独立的第三套“声明动作”。Skill 包内的 executor/action 是动态接口的定义来源，内核据此生成输入 schema、动作身份和执行绑定，并复用既有命令工具；子 Agent 不再额外注册同一动作或重复声明绑定。

| 文件 | 负责内容 |
| --- | --- |
| `agentloop.skill.json` | `skillDeclaration/v1` 身份、语义召回、workflow roles/sourceKinds/artifactKinds/qaKinds/requiredSkills、兼容证据及可选执行清单引用 |
| `SKILL.md` | 完整业务规则、数据口径、输入解释、操作流程、异常语义、交付和验收要求 |
| `agentloop.executors.json` | 现行 `skillExecutors/v2` 的确定性 command/script/actions；输入 schema、参数序列化、effect、replayPolicy、证据与交付输出声明 |

可从 [HR 声明](../apps/agentloop-multi-runtime/agents/report-agent/skills/hr-report/agentloop.skill.json)、[HR 动作](../apps/agentloop-multi-runtime/agents/report-agent/skills/hr-report/agentloop.executors.json) 和[企业查询动作](../apps/agentloop-multi-runtime/agents/report-agent/skills/enterprise-info-query/agentloop.executors.json) 对照开发。没有稳定动作接口的 Skill 应省略 `execution`，不根据 `scripts/` 的存在推断权限。

动作设计要求：

- 让模型提交业务参数，由 Runtime 按声明序列化。结构化对象使用 `serialization: "json"`，不让模型重复编码为 JSON 字符串或拼接 shell 命令。
- 声明可接受的主体、期间、范围、枚举和上限；确定性代码负责数据获取、参数校验和计算。失败应指出需要修正的输入或依赖。
- 输入到输出路径的关系使用 `deliveryOutputs` 等现有声明表达；不能仅靠 stdout 中出现路径让 Runtime 推断正式交付。
- 如实声明 `effect` 和 `replayPolicy`。Report 当前动作使用 `replayPolicy: "never"`；恢复读回已有 Result，不重放原工具来“找回”输出。
- 外部发送、写入或未知效果必须遵守当前授权、确认和执行策略；业务脚本不要增加自己的隐藏审批或隐式重试路径。

### 6.2 回执与状态

`report-agent.delivery/v1` 是 Report 当前业务回执，不是新子 Agent 必须定义或复制的交付协议。新模块复用内核 Result、工具证据和产物契约；确需表达的业务字段作为结果内容保留，不另建任务状态或交付流水线。`agentloop.toolEvidenceReceipt/v1` 是 Report 接入内核证据的现有契约。

报告回执的有用内容包括请求参数、逐主体结果、来源调用、真实 `dataMode`、实际 artifacts 的 path/sha256/bytes，以及 evidenceReceipt。回执不得包含凭据。

| 状态 | 正确含义和后续行为 |
| --- | --- |
| `success` | 该业务动作成功；仍需文件检查、登记、候选与 Assessment |
| `empty` | 源查询成功但业务记录为零；可交付无记录说明，不能称正式报告已生成 |
| `partial` | 仅部分主体成功；保留成功产物与明确失败项，不宣称全部完成 |
| `failed` | 真实执行失败；传播具体错误和已有证据，不能伪造报告兜底 |

Report runner 对 `empty` 也可能返回退出码 0。因此“进程退出成功”不能单独证明业务成功。`transport=http` 也不能证明 `dataMode=live`；只有来源明确回执为 `mock` 时才标模拟，缺失保持未知。

### 6.3 授权与命令沙箱

平台负责 Agent 访问和当前执行绑定，内核负责统一工具执行、grant、沙箱和结果记录。具备沙箱执行器的子 Agent 统一开放 `computer_run_command`，不需要 `authorizeTool` 再控制命令，也不需要先将辅助脚本声明为 Skill 动态动作。模块可为其他领域工具贡献业务约束，命令执行直接复用内核路径。

脚本型模块声明依赖。宿主使用标准执行器绑定必要只读根、解释器和环境，输出留在被授权工作区。Report 由宿主验证虚拟环境、模块内 python 库和沙箱依赖。Linux 还须实际验证 bubblewrap 和 user namespace 条件。

Report、general-agent 和其他沙箱 Agent 均可直接运行工作区辅助命令。工厂不再根据 authorizeTool 是否存在启用命令，模块钩子也不拦截 computer_run_command。Skill 动态动作继续委托同一个内核命令执行器，保留类型化参数、包身份和业务证据绑定。直接辅助脚本无需这类绑定，执行后仍按真实 Result、文件和正式候选流程验收。详见[讨论 D4](sub-agent-boundary-discussion-20261212.md#d4-沙箱命令执行统一开放)。

模块本身作为受信任代码在 Host 进程内 import；命令沙箱不隔离模块的 `prepare/startup`。应通过独立进程／容器、最小凭据和挂载隔离业务域。

## 7. 规划、上下文和模型适配

遵守仓库 [AGENTS.md](../AGENTS.md) 的统一上下文和 Prefix Cache 契约：业务字段、范围、口径和依赖由模块或 Skill 声明；内核负责通用来源、授权、need/provision、执行和验收机制。

- **内核 Planner** 结合正式上下文与注入的领域知识／模板，决定目标、输入、方法和必要依赖；**Admission** 从决策和当前权限推导执行契约；**Runtime** 取得真实结果；**Assessment** 对照要求与证据验收。领域任务也由内核规划，不要求子 Agent 实现领域 Planner。
- 子 Agent 只声明知识、约束、模板及适用条件；内核完成适用判断、当前参数绑定和计划生成。模板不是已执行查询、当前事实或正式 Plan。知识和模板保留来源、版本和适用范围，当前身份、授权、证据与失败边界由正式拥有者提供。
- 新 Run 和真实模型规划验收使用 `agentloop.planDraft/v2`。旧 v1 仅保留读取检查，不能恢复执行。技术续跑要求正式 checkpoint 和有效归属。
- Report 的 PlanningExtensionContext 标记为 `planner_guidance_only`；plan seed 不是授权、正式 Plan 或已完成的来源查询。领域扩展不得覆盖用户权威和正式状态。
- Resolver 和正式 Planner 分别遵守各自工具协议。Report 仅向非 `plannerRequest` 的 planning 调用追加 Resolver 指导，避免把 `sourceBinding/operation` 等字段污染正式 PlanDraft。
- Planner 筛选 Skill 时统一应用子 Agent 的选择范围，支持所需内核包与业务包；在此范围内按任务相关性选择。刷新 Skill 时保持该范围；权限或必需候选失效时明确缺口，不扩大为全部 Skill 重新选择。
- 用 `appendDynamicPromptSection` 等结构化函数同步更新完整 content 和 sections。动态身份、授权、版本、时间和错误不能放在静态规则／精确 Skill 正文之前。
- 模型包装须使 complete、streamComplete、estimateInputTokens、requestLogContext 使用同一转换；保留模型能力与工具结果原生配对。两种 OpenAI 协议的最终 HTTP 发送体均须核对。
- 保留当前必要精确内容，来源不足标记 read_required/unsatisfied/unknown。摘要、hash、目录和读取入口不能代替所需原值。业务模块不自行启用新正文释放策略。

## 8. 数据、MCP 与凭据接入

统一契约为：**业务 API 通过 MCP 提供，平台统一管理 MCP，子 Agent 选择绑定**。Report Skills 不声明平台 Connector，也不配置上游连接。独立服务位于 `~/coding/shared-mcp/report-data-mcp`；既有主数据 MCP 继续负责公司／账套身份目录。

| 能力 | 配置与执行归属 | Report 案例 |
| --- | --- | --- |
| MCP 服务管理 | 平台登记服务、管理地址／transport／凭据、启停、探测和连接生命周期；Host 按绑定装配工具并核对当前配置印记 | 公司／账套目录使用既有主数据 MCP；财务报告、附件、企业信息及 HR 使用独立 report-data MCP |
| 子 Agent MCP 绑定 | 从平台目录选择所需服务，保存 mcpServerKeys 等引用；不复制配置、凭据或创建 MCP 客户端管理逻辑 | 只注入绑定服务的工具，内核依其实际 schema 规划调用 |
| Runtime MCP 与脚本消费 | Runtime 复用管理端注册与 Agent 绑定工具，取数和读回均核验当前配置；materialize_result_json 无损保存正式 Results，脚本通过 input-file 消费 | Report 的 prepare 动作声明精确领域参数；脚本仅计算／渲染，不建立本地桥接、不注入 URL/token。Skill 声明 `runtime_tool_use` 后，Admission 从该声明推导现有 authorized_tool_use 方法；Run 授权仍独立生效 |
| 平台现有 Connector | 如 126 邮箱，按其现有插件／连接管理契约运行 | 属于其他集成能力；D8 不要求将 Report API 改造成此类 Connector |
| 上传与文件来源 | Router 维护用户上传和传输，Host 经授权导入 Run 工作区，内核维护正式来源绑定 | 不通过挂载 Router 全部文件目录绕过上传授权 |

Skill 工作流需要在执行期使用 Runtime 已授权工具时，可以在 `agentloop.skill.json` 的 `compatibility.executionProfiles` 中声明 `runtime_tool_use`。这只让 Admission 推导执行能力，不登记 MCP、选择服务或增加授权；服务仍由平台管理、Agent 选择绑定。旧 Skill 不声明时保持既有行为；使用新枚举的 Skill 包需要先安装支持它的内核，旧内核可能拒绝解析该新包。具体业务流程放在 Skill 正文，Planner 依据 Skill 声明选择工作方法，不复制 Skill 的步骤。

平台管理员先登记 MCP 服务，再在子 Agent 配置中选择绑定已有服务 key。服务注册配置和 Agent 绑定是两种独立操作；更换绑定不修改平台服务定义，子 Agent 不管理 MCP。当前 `mcpServerKeys` 缺失仍保留部署文件行为，显式空数组与缺失不同；旧 Router 还存在文件回退，这是当前覆盖边界，不能作为子 Agent 自管 MCP 的开发路径。

迁移 Report 时逐项保留 API 参数、来源、dataMode、状态和证据语义，改为调用平台绑定的 MCP，并验证实际 Result 到计算／渲染／交付的传递。业务计算与报告生成仍由确定性业务代码负责。详见[讨论 D8](sub-agent-boundary-discussion-20261212.md#d8-业务-api-迁入-mcp平台统一管理子-agent-选择绑定)。

中央 Integration 变更或撤销后，已有工具在执行前遇到印记不匹配会报 `integration_changed_or_revoked_restart_host`；按部署流程重启装配新工具。不要将这一行为描述为无需重启的全量热更新。

MCP 配置和凭据由平台管理并按服务提供给执行所需组件，子 Agent 仅保存绑定引用。其他必要业务运行配置保留包外；不在 Prompt、Skill 目录元数据、管理 API、日志或打包清单中放密钥。容器内绝对路径可以是受控挂载路径；生产版本证据应使用制品／依赖摘要，不能用开发者本机路径代替。

## 9. 打包不可变模块

以下命令均在 `apps/agentloop-multi-runtime/` 执行。先确认 Node、已安装内核、业务依赖及当前候选源码是否一致；Node 版本还需支持仓库现用的直接 TypeScript 执行方式。

Report 使用专用打包器：

```sh
npm run package:report-agent -- ./data/report-agent/releases/<new-release-directory>
```

其他 Agent 使用通用 recipe。将下例保存为 `agents/example-agent/module-recipe.json`；先按第 4、6 节创建其中列出的文件，不需要的文件应从白名单删除：

```json
{
  "schema": "agentloop.moduleRecipe/v1",
  "sourceRoot": ".",
  "destination": "../../data/example-agent/releases/example-r1",
  "entryPath": "module.mjs",
  "files": [
    "src/system-prompt.mjs",
    "skills/example-report/agentloop.skill.json",
    "skills/example-report/SKILL.md",
    "skills/example-report/agentloop.executors.json",
    "skills/example-report/scripts/main.py"
  ]
}
```

```sh
node scripts/materialize-agent-module.ts agents/example-agent/module-recipe.json
```

recipe 路径相对 recipe 所在目录解析。入口单独写入 `module.mjs`，不要重复列进 `files`。最小无 Skill 模块可使用 `files: []`。

打包结果含 `module-inventory.json`、逐文件 SHA256、`inventorySha256` 和 `packagedAt`。Release 的 `module.sha256` 填**库存文件摘要**，不是 `module.mjs` 摘要；Host 的 `modulePath` 指向**库存文件**。Host 先核验库存摘要和列出的所有字节，再 import 入口。

产物目录必须为新目录。清点所有静态及动态 import、脚本、模板和资产，依赖解析须能在目标环境成立；库存并不自动打包 Node/Python 依赖，也不自动证明包外动态依赖已锁定。生产制品应通过镜像或只读挂载保持不可变。

## 10. 注册、部署、授权和启用

### 10.1 五种身份不能混用

| 身份 | 含义 |
| --- | --- |
| `agentId` | 长期业务身份和目录入口 |
| `releaseId` | 一次固定的模块、内核、Skill、Python 和执行配置组合 |
| `storageDomainId` | 数据作用域；它本身不自动创建物理存储隔离 |
| `runtimeId` | 一个实际执行实例；同 Release 可以有多个实例 |
| `protocolVersion: 2` | Router↔Host 调度协议，独立于 PlanDraft v2 与各文件 schema 版本 |

新会话从当前部署和 Agent 配置解析范围；已有会话和 Run 保留原绑定。调整当前版本或新会话存储域，不迁移已有会话。

### 10.2 平台配置骨架

以下为“登记但尚不选为当前版本”的配置。替换占位符后写入包外受控配置，例如 `data/private/example-agent/platform.json`：

```json
{
  "schema": "agentloop.platformConfig/v3",
  "legacyGeneral": true,
  "agents": [
    {
      "schema": "agentloop.agentManifest/v1",
      "agentId": "example-agent",
      "displayName": "示例业务助手",
      "description": "说明本助手处理的业务目标。",
      "capabilities": []
    }
  ],
  "releases": [
    {
      "schema": "agentloop.agentRelease/v1",
      "agentId": "example-agent",
      "releaseId": "example-r1",
      "module": {
        "specifier": "workspace:agents/example-agent",
        "sha256": "<inventorySha256>"
      },
      "packagedAt": 0,
      "kernel": "<exact-kernel-artifact-reference>",
      "skills": "<skill-inventory-reference>",
      "python": "<locked-environment-reference-or-none>",
      "executionConfig": "<reviewed-execution-config-reference>",
      "modelKeys": []
    }
  ],
  "deployments": [
    {
      "agentId": "example-agent",
      "releaseId": "example-r1",
      "storageDomainId": "example-domain",
      "runtimeId": "example-01",
      "protocolVersion": 2,
      "modelKeys": [],
      "capabilities": []
    }
  ],
  "initialActive": [],
  "currentReleases": [],
  "runtimes": [
    {
      "runtimeId": "example-01",
      "endpoint": "http://127.0.0.1:8801",
      "serviceTokenEnv": "EXAMPLE_RUNTIME_TOKEN",
      "maxConcurrentRuns": 2
    }
  ]
}
```

`packagedAt` 的 0 必须替换为打包输出的 Unix 毫秒。注册的 manifest 应与模块保持一致。Release/Deployment 的 `modelKeys` 为历史兼容元数据；当前中央模式下，新任务模型来自共享平台目录，Run 固定自身模型版本，不能把空数组直接解读为平台无可用模型。

```sh
node --env-file-if-exists=.env scripts/register-platform.ts data/private/example-agent/platform.json
```

该 CLI 直接写入所配置的 Router 控制数据库。必须核对与实际 Router 使用同一环境和数据库；它不是向正在运行的 Router 发 HTTP 注册请求。可先只登记 manifest，目录出现不等于已可执行。

平台配置使用 agentloop.platformConfig/v3。用户访问使用 user-agents 管理路径。旧配置按[部署指引](../apps/agentloop-multi-runtime/deploy/platform/README.md)离线转换。

### 10.3 Host 配置和启动

每个 Host 在 `agentloop.agentHost/v2` 中按实例列出装配项。以下示例只有一个实例。

```json
{
  "schema": "agentloop.agentHost/v2",
  "runtimeId": "example-01",
  "instances": [
    {
      "deployment": {
        "agentId": "example-agent",
        "releaseId": "example-r1",
        "storageDomainId": "example-domain",
        "runtimeId": "example-01",
        "protocolVersion": 2,
        "endpoint": "http://127.0.0.1:8801",
        "serviceTokenEnv": "EXAMPLE_RUNTIME_TOKEN",
        "modelKeys": [],
        "capabilities": []
      },
      "release": {
        "schema": "agentloop.agentRelease/v1",
        "agentId": "example-agent",
        "releaseId": "example-r1",
        "module": {
          "specifier": "workspace:agents/example-agent",
          "sha256": "<inventorySha256>"
        },
        "packagedAt": 0,
        "kernel": "<exact-kernel-artifact-reference>",
        "skills": "<skill-inventory-reference>",
        "python": "<locked-environment-reference-or-none>",
        "executionConfig": "<reviewed-execution-config-reference>",
        "modelKeys": []
      },
      "modulePath": "<模块库存文件的绝对路径>",
      "moduleConfig": {}
    }
  ]
}
```

`release` 必须与平台已登记的完整对象一致，包括占位符替换后的摘要和 packagedAt；其 agentId/releaseId 和部署必须一致。`modulePath` 相对 Host 配置文件解析，也可以使用容器内绝对路径；它不是相对当前 shell 目录。Report 在 moduleConfig 中只另填 python，并在平台 Agent 设置中绑定 report-data MCP。

通过角色专用 env 文件或密钥注入提供以下设置，再执行 `npm run start:runtime-host`：

| 设置 | 要求 |
| --- | --- |
| `AGENT_HOST_CONFIG_PATH`、`RUNTIME_ID`、`PORT`、`HOST` | 与已登记 Host 配置和可访问 endpoint 对齐 |
| `ROUTER_URL` | Host 可达的 Router 地址 |
| `RUNTIME_DISPATCH_TOKEN` | 与 Deployment.serviceTokenEnv 指定变量在 Router 侧解析的同一服务身份一致 |
| `RUNTIME_ATTACHMENT_TOKEN` | 当前 Host 入口仍要求提供；部署 Agent 上传导入实际使用绑定 dispatch token |
| `PLATFORM_MODEL_CATALOG_ENABLED=1` | 使用共享平台模型目录；否则走本地 provider 配置兼容路径 |
| `AGENTLOOP_RUNTIME_STATE_BACKEND` | 显式选择 sqlite 或 redis；不要依赖默认 Redis 连接 |
| `DATABASE_PATH` / `AGENTLOOP_RUNTIME_REDIS_NAMESPACE` | 分别指定 SQLite 执行库或唯一 Redis 作用域，避免不同业务实例共用默认 namespace |
| `RUNTIME_CATALOGUE_FILE`、`SKILL_PACKAGE_STORE_ROOT` | 独立目录／包存储 |
| `WORKSPACE_ROOT`、`RUNTIME_ARCHIVE_ROOT` | 与业务域和实例绑定一致，具备所需保留与读回能力 |
| `MAX_CONCURRENT_RUNS` | 与 Router 登记容量一致，避免调度与宿主判断不一致 |

Router 使用 `AGENT_PLATFORM_CONFIG_PATH` 加载平台配置，并持有所需服务 token 变量。当前平台部署还要求 Router 与账号服务正确配置 `ACCOUNT_ADMIN_SERVICE_TOKEN` 和 `PLATFORM_ADMIN_SUBJECTS`；该管理凭据不分发给 Web 或业务 Host。

本地整套启动可配置 `AGENT_HOST_CONFIG_PATHS` 为 JSON 路径数组，再运行 `npm run start:local`。此变量由本地启动器消费；单个 Host 读取的是 `AGENT_HOST_CONFIG_PATH`。Report 本地启动有专用源码刷新行为，固定发布包应设置 `localSourceRefresh: false`；它不是所有新 Agent 自动具备的热更新机制。

### 10.4 当前版本、Agent 策略与用户访问

推荐按以下顺序接入：

1. 登记 Manifest、Release 和 Deployment，暂不选择当前版本、不授予业务用户访问。
2. 启动 Host，核验模块摘要、依赖、模型、Integration、独立存储和实际命令沙箱；确认实例心跳与上报 Skill 目录。
3. 将 `currentReleases` 改为 `[{"agentId":"example-agent","releaseId":"example-r1"}]`，通过受信任部署注册更新当前版本。首次指定可能同时启用 Agent；保持普通业务用户未授权，先让指定验收账号完成验证。
4. 在管理端设置 Agent 的 Skill 策略、MCP 选择和新会话存储域，再给验收用户配置访问；使用实际用户链路验收。
5. 验收通过后为业务用户开放；未通过则停用、修复并发布新版本。

现行管理 API 均要求平台管理员身份：

| API | 输入与含义 |
| --- | --- |
| `GET /v1/platform/admin` | 读取当前 Agent、部署、策略、目录与实例状态；不要据此假定业务已通过 |
| `POST /v1/platform/admin/agent-settings` | agentId、skillNames、可选 storageDomainId/mcpServerKeys、expectedRevision、可选 catalogReleaseId；变更 Agent 共享策略 |
| `POST /v1/platform/admin/user-agents` | tenantId、userId、agentIds、可选 expectedAgentIds；管理用户可用 Agent 清单，不混入 Skill/存储设置 |
| `POST /v1/platform/admin/activate` | agentId/releaseId；启用当前部署选定版本，不能任意切换已有当前版本 |
| `POST /v1/platform/admin/disable` | agentId；停用访问 |

**目标契约**：所有子 Agent 统一使用“Agent 共享策略 + 用户 Agent 访问”，直接升级，不保留旧 `grants`、`/grant` 和 moduleAccess 新旧求交逻辑。用户只决定能否访问 Agent；Agent 侧配置所需 Skill、平台 MCP 的选择绑定及新会话存储域，并落实 D3 的 Skill 选择范围。MCP 服务定义和生命周期仍由平台统一管理。

**已实现**：旧 grant 读写、API、配置初始化和运行时回退已移除。Router/0011 数据迁移一次性复制旧用户启用／撤销关系，已有新访问记录优先，并移除旧记录；不迁移逐用户 Skill／存储域授权语义，Agent 共享策略单独配置。已有会话／Run 保留正式绑定，以新模型核验当前访问。详见[讨论 D5](sub-agent-boundary-discussion-20261212.md#d5-直接升级为统一-agent-访问与共享策略)。

## 11. 正式交付闭环

这是**内核统一执行链**，不是子 Agent 需要实现的一组服务。子 Agent／Skill 只声明产物类型、业务内容和必要质量要求，并通过标准工具／动态动作提供实际文件和结果。内核管理的模型执行过程按当前 Run 暴露的工具 schema 完成以下环节：

1. Skill 动态动作或当前获授权的内核工具产生真实文件和来源／业务回执，检查请求主体、期间、范围、状态与文件内容。
2. 内核 `register_artifacts` 登记实际文件并返回 artifactRefs，管理正式身份和版本。执行过程使用真实引用，不能构造引用、复用旧 Run 目标或把内部路径直接作为交付。
3. 当前协议提供带 deliveries 的 `submit_step_candidate` 时，执行模型依内核给定 schema 提交 output，并将当前步骤的 targetId 映射到真实 artifactRefs；内核校验目标与版本绑定，模块不另建提交接口。
4. 内核 Assessment 验证用户目标、证据、质量及交付；被拒绝时由内核执行／修复流程处理。候选字段错误时复用已有已登记文件，不重复生成报告。
5. 正式交付与归档后，由平台展示、预览和下载。Web 的 ZIP 打包是应用下载能力，不自动成为内核的交付目标。

旧 Run 由内核按冻结协议恢复，不要求模块实现恢复适配。纯文本或数据任务同样复用内核相应协议。命令成功、业务回执成功、产物登记、候选提交、Assessment 通过和平台下载可用是不同事实，内核与平台各自在负责的边界维护。Report 自有业务回执不作为每个新子 Agent 必须复制的结构；发现通用交付缺口应补充内核能力。详见[讨论 D9](sub-agent-boundary-discussion-20261212.md#d9-产物与交付统一由内核管理)。

动态 Skill 动作的 `deliveryBindings` schema 由内核从 `deliveryOutputs` 生成，公开每个槽位对应的完整路径输入；这一步不登记文件或批准交付。Report 不再重复内核的候选提交协议。当前验证和未完成边界见 [D9 实施记录](sub-agent-d9-delivery-results-20261214.md)。

## 12. 验证与验收

### 12.1 可复用回归入口

以下是开发者可运行的入口，并非每次文档更新都需要全量执行：

```sh
# 当前目录：apps/agentloop-multi-runtime
npm run test:report-agent
node --test tests/agent-runtime-factory.test.ts tests/module-package.test.ts tests/agent-authorization.test.ts tests/platform-directory-registration.test.ts
node --test tests/agent-platform-process.test.ts tests/platform-integrations.test.ts tests/prompt-prefix-proxy.test.ts
npm run typecheck
```

涉及内核或上下文／Prompt 协议时，另按仓库 AGENTS.md 运行 context-projection、context-presentation、prefix-cache-contract、history-prefix-contract 等相关回归，并验证 Desktop、Local Runtime 及实际下游消费路径。不得以独立内核测试代替应用验收。

### 12.2 每个新 Agent 的验收矩阵

| 验收层 | 至少检查 | 可以证明什么 |
| --- | --- | --- |
| 源码和类型 | 接口、打包白名单、动作 schema、调用方类型检查 | 源码契约成立 |
| 候选包 | inventory 核验、目标机器 import、锁定依赖、required sandbox 执行动作 | 候选制品可装配和执行 |
| 平台消费 | 目录→当前部署→用户访问→模型→任务→绑定实例 | 真实应用入口连通 |
| 权限与隔离 | 未授权用户、执行前撤权、同名包、跨用户/Agent 文件、MCP 撤销 | 当前策略生效，越界被阻止 |
| 平台授权升级 | 单一 agent-access／agent-settings 路径，旧 grant 无效、旧入口移除、重启不恢复撤权，已有 Run 使用正式绑定 | D5 直接升级完成，无旧授权兼容分支 |
| Skill 选择 | 子 Agent 同时挑选业务与内核 Skill；未选择项排除、必需项缺失／撤权、依赖和版本更新；实际 load_skill 与动作执行 | 同一筛选入口控制 Agent 所需能力，规划和执行范围一致 |
| 业务与交付 | 已知主体、待解析主体、真实取数、empty/partial/failure、内容校验、登记、Assessment、下载 | 用户要求得到真实交付或明确缺口 |
| 恢复与升级 | HIL 后重开、崩溃读回、旧 Release 会话、v1 Run 在 v2 Host 恢复、draining 与回退 | 已有数据和任务兼容 |
| 模型与开销 | 首次规划、无效修正、Run 状态、实际耗时、Token/usage 覆盖、实际发送布局 | 模型首次决策和交付质量；缓存收益需真实供应商 usage |

对同一业务目标分别保留“已知代码直接生成”和“先查目录再生成”的真实模型样本。按业务正确性、成功率和有效修复衡量，不能只统计工具调用少了或上下文变短。mock 和合成模型样本分别标注，不能计为真实数据／真实模型验收。

### 12.3 本次指引的验证边界

D1–D5 已改造 Multi Runtime 的模块 SPI、宿主装配、Report 与平台授权；没有修改通用内核 API，也没有发布或重启现有服务。应用消费回归、内核上下文／Prefix Cache 回归及真实模型配模拟数据验收分别记录；全仓类型检查与明确范围的消费方检查结果分开报告。实际命令、结果和未验证边界见[实施记录](sub-agent-boundaries-d1-d5-results-20261213.md)。

## 13. 发布、排空与回退

模块、内核、Skill、Python 或执行配置改变时，创建新 releaseId 与新库存，按运行位置选择 runtimeId；通过 `currentReleases` 选择新版本，新会话使用新绑定。保留旧 Host、存储、归档及依赖供原会话和恢复使用。

排空先停止新调度，再检查活跃执行、开放 HIL、恢复状态和未消费 checkpoint。`activeRunCount=0` 不足以退役。崩溃后以相同 runtimeId/Release/存储恢复，不凭租约到期猜测其他实例可以接管未知效果。回退通过受信任部署选择旧 Release，不覆盖旧库存，不删除新增持久绑定。

每个交付至少附以下记录：Agent/Release/Runtime/存储域、库存与依赖摘要、配置 revision、兼容性影响、测试命令与结果、安装重启状态、真实模型和业务验收样本、未验证边界、回退步骤。发布和重启属于实际环境操作，本文本身不执行部署。

## 14. 开发交付检查单

- [ ] 已判断新增 Skill 还是独立 Agent，并明确内核／平台／业务各自负责的行为。
- [ ] 模块仅通过 AgentModule 贡献能力，没有独立登录、模型管理、HTTP 服务或 RunService，也不配置或暴露 modelFactory。
- [ ] 子 Agent 仅注入领域知识、约束和规划模板，不创建或调用 Planner；内核基于正式上下文完成规划与模板实例化。工具和 Skill 通过标准机制注入，宿主能力不会被隐式替换。
- [ ] 子 Agent 可统一挑选所需业务及内核 Skill，未选择项不进入规划范围；必需项缺失和撤权可诊断，加载、动作执行及恢复路径与选择策略一致。
- [ ] 领域口径、动作输入输出、证据和交付声明清楚，确定性参数由代码绑定和传递。
- [ ] 产物登记、候选、Assessment 和正式交付复用内核；模块仅提供业务产物／质量声明及实际结果，没有独立交付协议或状态。
- [ ] 当前授权在发现、规划、执行路径生效，命令策略与沙箱均有实际验证。
- [ ] 平台授权已统一为用户 Agent 访问和 Agent 共享策略，旧 grant 读写、入口、配置初始化和回退已移除；存量访问关系已完成一次性升级。
- [ ] computer_run_command 统一走内核沙箱执行器，无需模块 authorizeTool 或 Skill 动态动作绑定；平台身份校验、Skill 证据及正式交付协议仍各自成立。
- [ ] 所需 MCP／Connector 能力和缺失行为明确，凭据与数据保留在包外。
- [ ] 业务 API 的 MCP 接入与平台 Connector 术语已区分；MCP 由平台管理，子 Agent 仅选择绑定平台服务，未重复管理配置、凭据和连接。
- [ ] 新 Run 使用 PlanDraft v2，历史协议和正式事实／授权来源保持兼容。
- [ ] 构建库存可核验，依赖可重建，平台与 Host 配置及实际安装包一致。
- [ ] 新用户入口到 Assessment 和下载全链路通过，异常、撤权、重开与升级场景有证据。
- [ ] 当前 Agent 保持独立运行，业务模块未自建跨 Agent 调度、任务状态或产物中心；未来委派可沿同一正式输入、Result、评估和产物契约设计接入。
- [ ] 如实列出未验证应用和环境；所有边界疑问进入讨论，不以文档建议冒充已实现机制。
