# 子 Agent 接入的边界与优化讨论

日期：2026-12-12 起草，2026-12-13 完成核对。配套[开发与接入指引](sub-agent-development-and-integration-guide.md)。本文保留改动前观察与已确认决策。**D1–D5 已完成本次源码改造**，实测结果与部署边界见[实施记录](sub-agent-boundaries-d1-d5-results-20261213.md)；其他事项不据此宣称已实现。

**当前关注范围（2026-12-13）**：

| 范围 | 当前安排 |
| --- | --- |
| D1–D5、D8、D9 | 重点明确内核、平台和子 Agent 的职责及标准接入契约 |
| D11 | 未来协作需求，用于约束当前职责边界，当前不实现协作功能 |
| D6、D7、D10 | 开发态／部署态、制品与 SDK 工程化问题，暂缓关注；保留记录，不作为当前职责收敛的前置条件 |

## D1. 模块贡献能力与宿主控制策略的边界

**改动前观察**：[`AgentContributions`](../apps/agentloop-multi-runtime/src/platform/agent-module.ts) 允许 `modelFactory`、`plannerFactory`、工具与沙箱配置；[`createAgentRuntime`](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts) 先展开宿主配置，再展开领域配置，随后显式装配模型包装、规划和平台授权。模块的沙箱配置存在时会优先使用。Report 自身使用 required sandbox 和平台注入模型，但接口允许的范围比这一用法更宽。

**已确认的设计方向（2026-12-13，源码已实现）**：保留业务模块扩展能力，按职责限定扩展范围。`modelFactory` 不向子 Agent 暴露；规划统一由内核承担，子 Agent 仅注入领域知识、约束和规划模板；工具与 Skill 均通过标准注入和扩展机制接入。此前“plannerFactory 有界暴露”进一步明确为有界的规划输入扩展，不向子 Agent 暴露 Planner 创建、替换或执行回调。本次 SPI 已移除模块模型／Planner 工厂及模型包装入口，并以运行时白名单拒绝 JS 模块越过贡献边界。

| 能力 | 子 Agent 可贡献的内容 | 宿主／内核保留的控制 |
| --- | --- | --- |
| 模型 | 消费宿主为当前 Run 注入的模型能力；确需领域调用适配时遵守统一请求契约 | 模型配置、目录、凭据、实例创建、Run 模型绑定、重试和调用统计；模块不暴露 modelFactory，也不增加独立模型配置 |
| 规划 | 声明额外领域知识、业务约束、规划模板及其适用条件，作为内核规划输入 | 模板适用判断与实例化、领域与通用规划、模型调用、候选和依赖选择、协议、预算、Admission、正式提交及恢复 |
| 工具 | 使用标准 RuntimeTool 契约声明业务工具，或复用平台 Integration／Skill schema 动态动作；提供领域授权约束 | 注册、来源身份、目录合成、当前 grant、执行调度、Result、观测与恢复；不通过配置展开隐式替换宿主工具集 |
| Skill | 贡献业务包，并声明自身需要的 Skill，可挑选宿主已提供的内核 Skill；作为 Planner 筛选条件注入 | 包发现与身份校验、来源合成、当前授权、执行 Agent 筛选策略、任务相关性选择、激活与撤销 |
| 执行环境 | 声明所需命令、依赖、只读根和领域执行限制 | 最低沙箱、凭据和网络边界、平台授权与运行生命周期；领域配置不能降低宿主约束 |

**规划扩展的具体边界**：

- 子 Agent 提供领域知识、业务约束和规划模板，可声明模板的输入、适用条件及必要依赖语义；不根据当前任务运行一套独立规划流程，也不自行生成当前 Run 的计划提案。
- 内核基于正式用户目标、当前授权、Skill／工具目录和真实来源，判断模板适用性、绑定参数并完成规划。模板是待核验的规划材料，不能直接成为正式 Plan 或跳过必要的来源读取。
- 当前 `PlanningExtension` 同时支持 `planner_context` 与 `plan_proposal`；这描述现有内核扩展能力，不代表子 Agent 可使用全部能力。子 Agent 的标准入口应限定为知识／模板注入，由宿主适配至内核已有装配路径。平台或内核内部的模板提案机制与子 Agent SPI 分开处理。
- 模板实例化、计划生成、修复、协议校验和 Admission 均由内核负责；正式 Plan、执行、Assessment 与恢复保留原有拥有者。不能将“提案经过 Admission”作为在子 Agent 中保留独立规划器的理由。
- Report 现有 `wrapModel` 中的领域提示，应评估迁到类型化领域上下文装配路径；业务知识不应要求子 Agent 拦截规划模型调用。模型配置、凭据和调用治理仍由宿主负责。

**工具与 Skill 的标准注入要求**：两者采用一致的能力接入原则，保留各自契约。模块提供声明和实现，宿主完成校验、来源登记、目录合成与授权；工具仍按 RuntimeTool 执行，Skill 仍按包和工作流加载。注册时明确同名冲突和显式组合规则，不能由数组顺序或 `...runOptions` 覆盖隐式决定；候选可见、已获 grant 和当前激活继续分别核对。工具加入、schema 更新和撤销必须同步进入实际模型目录与执行路径，并遵守 Prefix Cache 契约。

**落地与兼容（优先）**：先梳理现有模块和测试中的 modelFactory／plannerFactory、工具与 Skill 注入调用方，再收敛 SPI 和工厂装配。modelFactory 留在宿主配置；Report 的领域知识和模板留在业务模块，Planner 创建、模型调用及当前规划上下文装配归回宿主／内核，避免把 Report 领域规则硬编码进通用内核。工具与 Skill 复用标准注册机制，避免新增业务专用装配分支。验证模型选择和统计、既有业务规划、宿主能力不被意外覆盖、实时撤权、旧 Run 恢复及真实应用交付，不能仅删除类型字段后宣称边界已收敛。

## D2. 规划上下文装配与领域知识注入的边界

**改动前观察**：Report 的 [`module.mjs`](../apps/agentloop-multi-runtime/agents/report-agent/module.mjs) 在 plannerFactory 内通过 `context.state.records.find('runs', …)` 读取 owner_user_id，再调用 SkillService 解析当前 Skill；平台工厂的规划包装也读取 Run 和执行回执并重新检查授权。模块得到的是完整 RuntimePersistence，调用方因此容易依赖表结构。

**判断**：这与规划上下文的提供方式有关，同时反映了规划职责放置不当。当前任务输入已经包含 canonicalState、availableSkills 等信息；Report 为追加领域指导又承担 Planner 包装、身份查找和 Skill 重解析，形成重复装配。不能仅据此断言缺少某一个字段，也不应通过向子 Agent 开放更多状态读取来维持这条路径。

**已确认的职责划分**：

| 参与方 | 负责内容 |
| --- | --- |
| 子 Agent | 提供额外领域知识、口径、约束和规划模板，声明其身份、版本与适用条件；不读 Run 表补全规划身份，不创建或调用 Planner |
| Multi Runtime 宿主 | 解析可信身份和当前访问策略，装配模块、Skill、工具及知识／模板来源，向内核提供正式输入；不另建业务规划流程 |
| 内核 | 维护正式状态与统一上下文，按当前任务选择所需知识和模板，完成模板实例化、规划、修复、准入和后续执行验收 |

**上下文要求**：领域知识和模板是具有来源、版本与适用范围的规划材料；当前用户目标、确认条件、授权、来源证据与失败边界继续由其正式拥有者提供。内核按当前需要选取并呈现材料，精确证据不足时明确缺口，不能由模板或领域摘要补造事实。模板中可声明需要什么来源，实际来源选择与读取仍由内核按正式契约完成。

**建议（优先）**：复用现有领域上下文和模板装配能力，收敛出子 Agent 的声明式注入入口。迁移 Report 时，保留知识／模板／Skill 声明，移出模块内 Planner 创建、运行表查询和规划期权限重解析，由宿主提供身份与权限、内核组织规划；不把领域知识搬成内核业务分支。兼容验证应覆盖知识与模板更新、候选范围收缩、撤权、HIL 后上下文刷新、旧 Run 协议及失败恢复，确保内核实际采用当前约束，而非只检查字段存在。

**源码落实**：Report 通过 planningKnowledge.forSkills 提供候选范围内的领域知识，由 Host 创建内核 Planner 并维护当前身份与授权。module.prepare 不再取得状态库或身份读取接口，startup 也不取得 RunService。

## D3. 子 Agent 的统一 Skill 挑选入口

**改动前观察**：[`skill-catalog.ts`](../apps/agentloop-multi-runtime/src/platform/skill-catalog.ts) 合并 Host 与模块包；工厂用 `skills.discovered()` 生成上报目录。Report 的 [`localExtensionSkills`](../apps/agentloop-multi-runtime/agents/report-agent/src/skill-catalog.ts) 进一步限定只允许本地业务包，并校验 discovered 身份及 package 来源。

**已确认的设计方向（2026-12-13，源码已实现）**：在内核 Planner 筛选 Skill 的流程中增加子 Agent 的选择策略入口。子 Agent 控制自己需要哪些 Skill，候选包含自身业务包和宿主已有的内核 Skill；不再将“属于本 Agent 目录”作为可用 Skill 的必要条件。知识／模板注入和 Skill 筛选策略都属于规划输入扩展，Planner 仍由内核实现。

**统一筛选链路**：

```text
宿主已加载的内核 Skill + 子 Agent 贡献包 + 其他已配置来源
  → 按当前身份、平台策略和来源适用性形成候选
  → 应用子 Agent 的 Skill 选择策略（同一入口，支持内核和业务 Skill）
  → 内核 Planner 按当前任务筛选角色、依赖和具体 Skill
  → Admission / grant / load_skill / 实际执行
```

子 Agent 的策略决定该 Agent 愿意使用的能力范围；内核在此范围内判断当前任务实际需要哪些 Skill。可按配置声明需要的 Skill，复用现有筛选扩展点落实，无需让子 Agent 重新执行规划或自行调用模型挑选。举例：报告 Agent 可以选择自己的报表 Skill 和所需内核文档 Skill，而不用复制内核 Skill 到业务目录，也不用开放全部内核 Skill。

**扩展契约**：

- 候选来自宿主实际加载的来源集合，保留 Skill 身份、版本、packageHash 和来源。子 Agent 可挑选其中所需项，不能构造未安装 Skill 或以同名包替换内核包；仅凭 sourceKind=package 无法区分内核与业务来源。
- 子 Agent 选择、平台当前授权和 Planner 任务相关性是独立条件。挑选内核 Skill 不自动获得权限，也不证明其正文已加载或动作已执行；平台撤权仍立即生效。
- 声明所需能力但对应包未加载、未授权或不满足依赖时，明确指出缺口；不静默删除后声称能力齐全，不通过补回被排除项扩大范围。若为可选能力，应按声明保留其可选语义。
- `requiredSkills`、激活、工具动作、准入和恢复均复用正式 Skill 契约。刷新版本、恢复旧 Run 或修复计划时继续应用该 Agent 的选择范围，不能只在首次规划生效，也不能冻结旧授权。
- 管理目录和诊断保留“宿主已提供、Agent 已选择、当前授权、当前叶激活”的区别，作为同一筛选链的可核对视图，不再把目录展示差异作为 D3 的主要改造目标。

**源码落实**：模块使用声明式 skillSelection（name + origin），Host 复用 SkillService.selectVisibleSkills 统一应用当前 Agent 策略和来源选择。来源从实际发现记录映射到不可变包身份，避免将包缓存路径误分类。Report 已移除本地筛选和动作授权索引，kernelSkillNames 可选择内核包；未加载的选择项在装配时明确拒绝。

验收至少覆盖：同一子 Agent 同时使用业务和所选内核 Skill；未选择的内核 Skill 不进入该 Agent 的规划范围；所需包缺失或撤权时报告具体缺口；同名包不能冒充；依赖、版本更新、旧 Run 恢复和最终产物交付保持一致。保留既有应用默认行为，新增策略的缺省语义单独明确，不静默将“仅业务包”切成“全部内核 Skill”。

## D4. 沙箱命令执行统一开放

**术语修正**：当前没有独立于内核工具和 Skill schema 动态动作之外的第三套“声明动作”机制。此前文档中的“声明动作”指 `agentloop.executors.json` 内的 executor/action 声明及其由内核生成的动态工具，容易被理解为还需额外注册一套动作，现统一称为 **Skill 动态动作**。

**实际执行关系**：[`createSkillActionTools`](../packages/agentloop/src/tools/skill-action-tools.ts) 从 Skill 的 executor/action schema 生成带类型化输入的工具，绑定 skillId/packageHash/executorId/actionId、当前 grant 和 Skill 激活要求；将参数序列化为既有 `computer_run_command` 的输入，通过 `executionDelegate` 复用内核命令执行器。`skillActionBinding` 是内核在这条路径上附加的来源与动作绑定信息，不是要求模型或子 Agent 再次声明的动作。

**改动前差异**：平台工厂没有模块 authorizeTool 时拒绝 computer_run_command；general-agent 要求命令具有匹配当前工作流的 Skill 动态动作绑定；Report 允许当前授权与沙箱内的工作区辅助命令。Report 在 startup 建立的动作表仅用于识别这些已有 Skill 动态工具并校验权限，不是另一套动作注册或执行系统。辅助脚本直接使用的仍是内核命令工具。

**已确认的设计方向（2026-12-13，源码已实现）**：具备沙箱执行器后，所有子 Agent 统一开放 `computer_run_command`，直接使用内核沙箱执行链。模块不再通过 `authorizeTool` 启用、放行或拒绝该工具，也不要求命令必须绑定 Skill 动态动作。Skill 动态动作仍提供类型化参数、包身份及业务证据绑定，直接运行工作区脚本无需先声明成 Skill 动作。

**职责归属**：平台继续校验当前 Agent 访问和 Run 身份；内核完成命令输入检查、执行范围、沙箱、Result 与证据记录；宿主提供沙箱执行器及环境边界。命令在这条统一路径内执行，不增加子 Agent 级别的命令审批或自定义动作门槛。沙箱无法装配时明确失败，不退回宿主无隔离执行。Skill 的选择、激活与动态动作身份仍按其已有协议校验，不能将执行任意辅助脚本等同于取得某个 Skill 的证据。

**本次改造范围**：

- 移除平台工厂“缺少 authorizeTool 就拒绝 computer_run_command”的分支；命令启用不再依赖模块是否实现授权钩子。
- 同步解除 `allowCommands: contributions.authorizeTool !== undefined` 与部署 Run 的 `allowDangerousTools` 之间的钩子存在性耦合，将沙箱命令作为统一 Runtime 能力装配，避免只删工具层拒绝分支后命令仍无法使用。
- general-agent 和 Report 不再对 computer_run_command 附加模块级拦截，也不强制提供 Skill 动态动作绑定。若保留 authorizeTool 处理其他领域工具，不能再将其作为命令控制入口；平台当前账号／Agent 访问核验继续在自己的层次执行。
- Skill schema 动态动作继续复用同一执行器、正式身份与证据机制，无需为开放命令另建动作种类或重复注册系统。

验收覆盖无 authorizeTool 的最小模块、general-agent、Report 均可执行沙箱内命令；直接辅助脚本与 Skill 动态动作都可正常交付；越出沙箱范围的访问由执行器阻止，Agent 撤权仍由平台生效，Skill 绑定和证据不能伪造。无模块钩子的命令执行及产物交付、v1 Run 在 v2 宿主重开均已加入消费路径回归；完整证据见实施记录。

## D5. 直接升级为统一 Agent 访问与共享策略

**改动前观察**：[`registry.ts`](../apps/agentloop-multi-runtime/src/platform/registry.ts) 同时支持新 `agent-access + agent-settings` 和旧 `grant`。新访问记录使用 Agent 共享 Skill 策略，旧 grant 则保留用户 Skill／存储域限制并与 Agent 策略求交；旧 grant 更新会移除相应的新访问记录。AgentSettings 缺失时 skillNames 默认为 `["*"]`。

**已确认的设计方向（2026-12-13，源码已实现）**：直接升级到 `agent-access + agent-settings`，无需保留旧 grant 兼容。不再双读、回退、求交或提供新旧模式开关，也不把是否升级留作待定问题。

| 事项 | 升级后的唯一归属 |
| --- | --- |
| 用户能否使用 Agent | 用户 Agent 清单中的 agent-access；包含启用与撤销 |
| Agent 使用哪些 Skill／MCP | Agent 共享策略 agent-settings；Skill 按 D3 挑选，MCP 只绑定平台统一管理的服务 |
| 新会话使用哪个存储域 | Agent 配置与当前部署解析 |
| 已有会话／Run 的执行位置 | 其正式持久绑定；不再从旧用户 grant 推导访问或存储域 |

**升级范围**：删除旧 grant 的运行时读取与写入、`/grant` 管理入口、部署配置 grants 初始化，以及授权／moduleAccess 中的双轨分支。用户管理、Agent 管理、部署脚本与测试同步使用新模型；旧配置由升级步骤直接改成新结构，升级后不继续接受旧授权协议。该决定针对 D5 的平台授权模型，不将它扩大为删除内核执行 grant 或重写 Run 协议。

**存量处理**：如环境存在旧授权数据，升级时一次性整理用户的 Agent 启用／撤销关系至新记录；Skill 与新会话存储域统一配置到 Agent，不保留旧的逐用户 Skill 限制或存储域授权语义，也不将各用户的 Skill 列表简单求并集作为共享策略。升级完成后旧记录不再参与决策。已有会话／Run 的正式绑定和业务内容保留，后续访问统一按当前新授权模型核验；这是保留正式业务事实，不是运行旧授权兼容路径。

**验收**：用户授权与撤销、Agent Skill／MCP 策略、D3 内核 Skill 选择和新会话存储域均只由新模型决定；旧 grant 不再改变有效权限，旧 `/grant` 与旧配置入口不再可用；重启不恢复已撤销访问；已有会话／Run 按正式绑定读取、恢复和交付。以升级后的单一路径验证应用，不继续要求旧 grant 行为兼容。

**源码落实**：平台配置使用 agentloop.platformConfig/v2；旧 /grant 返回 unknown_admin_action，运行时不读取旧记录。Router/0011 只在升级时迁移访问开关并删除旧 grant，已保存的新访问和撤销优先；不并入旧 Skill 列表，也不迁移已有 Run 的执行绑定。现有服务／数据库尚未由本次源码验证自动升级。

## D6. 本地 latest 与生产不可变 Release 的身份语义

**状态：暂缓。** 属于开发态与部署态工程化，本轮保留问题记录，不展开方案或实施。

**观察**：[`local-report-hosts.mjs`](../apps/agentloop-multi-runtime/scripts/local-report-hosts.mjs) 默认刷新未设置 localSourceRefresh=false 的 Report Host；[`registerLocalLatestRelease`](../apps/agentloop-multi-runtime/src/platform/registry.ts) 在限定 Report 开发身份下允许同 releaseId 刷新摘要，并清理旧 Skill 目录。生产注册接口保持 Release 不可变。

**边界问题**：本地开发便利与“releaseId 固定代码”的认知不同；通用启动器和注册表存在 Report 专用分支。源码刷新是否可能让开发者误判历史任务重开所用版本，需要单独验证，不能据此直接断言发生了回归。

**后续备忘（暂缓）**：考虑版本化的通用开发模式，显式区分开发会话和生产发布，或每次生成新的开发 releaseId。先验证本地历史 Run／HIL 重开，再设计替代方案；不能把现有特殊分支静默推广到其他 Agent，也不能破坏现有启动习惯。

## D7. Release 元数据和实际制品校验的覆盖程度

**状态：暂缓。** 属于部署制品和运行环境核验，本轮不扩展制品校验方案。

**观察**：库存核验覆盖清单及所列文件；Release 的 kernel/skills/python/executionConfig 当前为字符串引用，注册主要检查存在性。Host 不会仅凭这些字段自动验证所有包外 Node/Python 依赖；Report requirements 也不是完整依赖 lock。

**边界问题**：元数据描述了依赖，不等于宿主实际安装了对应依赖。库存校验也不自动限制入口只 import 库存文件。

**后续备忘（暂缓）**：建立构建产物与运行环境的可核验映射，优先复用已有 Release 和镜像身份；安装时记录实际 Kernel、依赖 lock、配置指纹和已加载包摘要。不要先增加一组无法核验的新 hash 字段。生产镜像／挂载只包含审查过的代码和依赖，验证 import 解析及篡改场景。

## D8. 业务 API 迁入 MCP：平台统一管理、子 Agent 选择绑定

**术语修正**：Report 的 Python `connectors.py` 和 connectorConfig 是对现有业务 API 的调用封装，不是平台 126 邮箱那类 Connector 模块。此前把这两者放进“是否适配平台 Connector”的同一讨论中不准确。当前公司／账套目录继续使用既有主数据 MCP；其他报告业务 API 已迁至独立的 `shared-mcp/report-data-mcp`，Skill 不再声明 Connector 或配置上游 API。

**设计与源码实现（2026-12-13，部署及真实业务验收另行核对）**：这些业务 API 后续统一通过 MCP 提供。MCP 由平台统一管理，子 Agent 选择绑定所需服务，不管理 MCP 配置、凭据、连接或生命周期。D8 不再以迁入 126 邮箱式 Connector 体系作为改造方向。

| 参与方 | 负责内容 |
| --- | --- |
| 业务 API／MCP 服务实现方 | 封装 API，维护业务参数、字段、数据口径、输入输出 schema、真实来源与错误语义 |
| 平台管理与 Runtime Host | 统一登记 MCP 服务、配置 endpoint／transport／凭据、启停与连通性检查；按 Agent 绑定装配工具，执行当前权限和配置变更核验，维护连接生命周期 |
| 子 Agent | 从平台已登记且可绑定的 MCP 中选择所需服务，保存服务 key 绑定；通过知识／Skill 声明如何使用其业务能力，不自行创建、注册或管理 MCP |
| 内核 | 根据注入工具的 schema 与当前目标规划调用，维护正式 Result、证据、执行和验收协议 |

**统一接入链**：业务 API 封装为 MCP → 平台登记和管理 → 子 Agent 选择绑定 → Host 注入所绑定 MCP 的当前工具 → 内核规划与执行 → Result 及正式交付。可复用现有 `AgentSettings.mcpServerKeys` 表达绑定；绑定引用平台服务身份，不复制服务配置和密钥到模块。

**本次实现**：独立 MCP 提供财务报告、供应商附件、企业信息和 HR 的固定操作；上游鉴权、固定 SQL、HR 组织目录与选择签名移入服务。Report 仅保留 MCP 客户端、业务计算和渲染，删除 Skill 的 `connectors` 声明与 API 直连配置。Host 以通用只读 MCP 通道注入脚本环境，沿用平台绑定印记检查；不增加内核业务特例。大结果通过服务内不可变分块读取并校验完整 SHA-256，不把摘要或引用当成已提供正文。详见 [D8 实现与验证记录](sub-agent-d8-mcp-results-20261213.md)。

**验收**：平台可统一登记、更新、停用和撤销 MCP；子 Agent 绑定的服务生效，未绑定服务不进入其工具范围；所需 MCP 缺失或不可用时报告具体缺口；凭据轮换和配置变更按真实 Host 装配机制生效；迁移后的真实查询、状态、Result 传递及报告交付与业务要求一致。当前集成配置印记变化会要求 Host 重装配，不宣称已支持无重启的完整热更新。

## D9. 产物与交付统一由内核管理

**观察**：业务 runner 返回 artifacts 与业务状态，内核 register_artifacts 返回正式引用，submit_step_candidate 进入 Assessment，Web 还可以生成 ZIP 下载。Report empty 可能有说明文件和退出码 0。

**已确认的职责（2026-12-13）**：产物登记、身份与版本、来源／证据绑定、候选提交、Assessment、正式交付状态及恢复，是内核统一能力。子 Agent 没有一套独立交付协议，也不需要自己实现这些环节或额外开发交付适配库。此前建议容易将内核职责下放，现予以收敛。

| 参与方 | 负责内容 |
| --- | --- |
| 子 Agent／Skill | 声明业务产物类型、内容口径和必要质量要求；通过标准工具／动态动作产生实际文件和业务结果。业务字段不成为另一套 Run／交付状态 |
| 内核 | 管理文件登记与不可变引用、目标／版本／来源绑定、证据、候选、Assessment、正式交付、失败修复和恢复；统一解释动作状态与任务完成之间的关系 |
| 平台应用 | 消费内核正式产物和状态，提供列表、预览、下载及 ZIP 打包；不重新决定任务是否通过验收 |

业务脚本生成文件、工具返回 Result、模型调用 register_artifacts 或 submit_step_candidate，均可发生在内核管理的执行过程中；这不要求子 Agent 编排自己的交付流水线。核心能力不以每个模块重复写一份 Prompt、回执 schema 或客户端绑定代码才能成立。Skill 中可以声明业务格式和质量要求，通用提交协议由内核在当前 Run 中提供。

**当前实现的归位**：Report 的 artifacts／业务状态是输入内核的结果材料，`report-agent.delivery/v1` 是当前业务回执，不是新子 Agent 必须复制的协议。成功、无数据、部分成功和失败如实进入标准 Result／证据，由内核按用户要求和业务声明评估是否满足交付；退出码 0、有文件或业务回执 success 均不自行改变 Run 完成状态。

**落实与验收**：复用现有内核产物、候选和 Assessment 契约；发现通用缺口就在内核对应能力中补齐，平台按标准消费，不新增子 Agent 专用交付框架。用 Report 和其他 Agent 验证同一条交付链，覆盖空数据、部分成功、多文件、目标绑定、候选拒绝后重提、恢复与预览下载；只更换业务声明与产物内容，不更换交付机制。

**2026-12-14 实施进展**：内核动态 Skill 工具直接展示正式输出槽位与文件参数的映射，Report 不再重复编写通用候选提交协议。源码测试覆盖多文件候选及重提，平台模块与登记产物读取测试通过；恢复回归存在失败，空数据／部分成功完整链、真实模型及部署消费尚未验收，D9 尚不能标为整体完成。细节见 [D9 实施记录](sub-agent-d9-delivery-results-20261214.md)。

## D10. SPI 版本化、开发模板和文档漂移

**状态：暂缓。** 属于开发工具包与发布工程化；当前可明确 SPI 的职责边界，无需先建设版本化 SDK 或模板生成体系。

**观察**：AgentModule 是应用内 TypeScript 接口，Report 以 mjs 导出；最小第三模块示例不含业务工具。部分既有 README 仍描述 5 个包、旧目录或固定模型目录版本，与当前代码不完全一致。

**边界问题**：开发者缺少一个清楚声明支持 Host／内核版本的业务开发包；复制 Report 容易同时复制领域特例、过期说明及不需要的扩展。

**后续备忘（暂缓）**：在明确 SPI 稳定范围后再提供版本化类型包、带真实契约的模板与独立候选包验证入口。生成或核对必要目录信息，避免维护多份事实；不要用接口重命名和新抽象掩盖真实消费路径未验证的问题。已有 README 历史证据仍应保留其时间边界。

## D11. 未来跨 Agent 协作与当前职责边界

**当前范围**：各 Agent 独立运行。用户选择业务 Agent，经 Router 调度到绑定 Host；同一 Agent 内的多个 Skill 可以协作，但当前没有通用 Agent 向其他 Agent 委派任务或统一规划跨 Agent 工作的协议。本次不提前实现跨 Agent 调度。

**已明确的未来需求（2026-12-13）**：通用 Agent 可接受用户目标并向子 Agent 下达任务，由统一规划协调不同子 Agent 的工作和依赖，并提供统一产物视图。具体协议与产品实现属于未来专题；当前设计应把通用机制放回内核，让独立 Agent 后续能通过标准契约参与协作。

| 事项 | 内核职责 | 平台职责 | 子 Agent 职责 |
| --- | --- | --- | --- |
| 规划与委派 | 未来统一规划跨 Agent 任务、依赖、输入输出与执行契约，管理交接和收敛 | 提供受信任的 Agent 能力目录、部署与路由 | 声明业务能力、知识、约束和模板；接受标准任务输入，不实现独立 Planner 或对等调度框架 |
| 身份与权限 | 将授权范围绑定到正式任务和执行，维护证据与来源边界 | 校验当前用户及 Agent 访问、Skill／MCP 策略，提供可信身份 | 在当前绑定范围内执行；不从通用 Agent 的自然语言指令或摘要推导权限 |
| 上下文与结果交接 | 统一来源、版本、scope、Result 与依赖绑定，提供所需精确内容及可信读回 | 负责跨 Host 传输和可达性，保持正式身份 | 返回标准工具结果和业务产物，不自行复制历史、改写上游事实或拼接交接协议 |
| 生命周期 | 管理任务状态、取消、失败、未知效果、重试与恢复语义，执行独立评估及整体完成判断 | 管理 Host 生命周期、容量与实际调度 | 执行业务动作并如实返回结果，不维护第二套任务状态 |
| 统一产物 | 提供正式产物身份、版本、lineage、任务关联和访问契约 | 依正式记录聚合展示多个 Agent／Run 的产物，提供预览下载 | 按统一产物契约提供结果，不实现专属产物中心或自行宣布整体交付完成 |

**当前必须保持的边界**：

- 通用 Agent 未来承担交互入口和业务角色，跨 Agent 规划与协调机制仍由内核实现，不能迁到通用 Agent 的业务 module 中。子 Agent 的个性集中在领域知识、模板、所选 Skill、MCP 绑定和确定性业务逻辑。
- 当前独立运行与未来被委派执行应消费同一套规划、执行、Result、Assessment 和产物契约。未来通过新增标准调用入口接入协作，避免要求每个子 Agent 重写一套被调用模式。
- 统一产物视图是基于正式产物和任务关联的聚合视图，保留各 Agent／Run 的身份、版本、来源与权限，不以复制文件、重复登记或合并所有 Run 状态来实现。汇总视图不成为另一套交付事实源。
- Agent 间依赖应依赖实际 Result／产物和精确输入，不把聊天中的“完成了”作为证据；交接不改变当前授权，撤权和未知效果继续遵守统一执行规则。
- 现阶段落实 D1–D5、D8–D9 的归属与标准扩展入口即可；不为尚未实现的协作预造父子 Run 身份、委派协议或额外状态仓库。

**后续专题验收**：未来协议单独设计和版本化，覆盖通用 Agent 调用单个业务 Agent、多 Agent 依赖协作、部分失败与恢复、撤权、未知效果，以及统一产物视图与各独立 Agent 正式产物的一致性。当前只能说明职责已为未来需求划清，不能宣称跨 Agent 协作已具备。

## 建议讨论顺序

当前聚焦 D1–D5、D8、D9，统一模型与规划归属、Skill 挑选、沙箱命令、平台授权、MCP 管理绑定和内核交付契约。D11 的未来协作需求约束这些边界，功能留待未来专题。D6、D7、D10 暂缓，不列入当前推进顺序，也不作为前置条件。每项当前变更列出真实消费方和验收样本；D5 已确定直接升级、移除旧授权兼容，其他事项按其影响范围处理兼容。

## 本次核对与验证记录

以下为前期仅编写指引时的历史记录；后续 D1–D5 源码实施与最新验收以[实施记录](sub-agent-boundaries-d1-d5-results-20261213.md)为准。

- 范围：Multi Runtime AgentModule SPI、Runtime 工厂、平台 registry、部署加载与打包、Host 启动、管理 API、Report 模块、规划扩展、4 个声明包及业务回执链；未读取或记录业务凭据与业务数据。
- 基线：当前工作区含已有未提交改动；本次文档描述该工作区，不断言发布包或已启动服务具备相同行为。
- 首次执行：`node --test tests/report-agent-module.test.ts tests/agent-runtime-factory.test.ts tests/module-package.test.ts tests/agent-authorization.test.ts tests/platform-directory-registration.test.ts`，共 21 项，19 通过；2 项被外层执行沙箱阻止（本地监听 EPERM、sandbox-exec 不允许嵌套），不是据此认定业务断言失败。
- 沙箱外复验：执行 `node --test tests/report-agent-module.test.ts tests/platform-directory-registration.test.ts`，Report 模块 5/5 通过，包含真实平台 Runtime 装配、当前授权及撤销、macOS required sandbox 内模拟报告生成，以及两模型协议的实际发送体检查（供应商 HTTP 被测试替身接收，并非真实模型调用）。目录注册测试仍在浏览器断言处失败：等待“当前部署”标题 30 秒超时；此前 CLI 幂等注册、不可变目录、无执行授权及目录列表断言已执行通过。源码中未发布详情分支显示“尚未部署”，需后续对齐 UI 与测试预期，本次未修改应用代码。
- 综合这两次执行，21 项独立测试中 20 项已通过，目录注册浏览器测试 1 项未通过；不能报告为全链路全部通过。
- 文档检查：两份文档的本地文件链接全部存在，3 个 JSON 配置示例可解析，最小 module.mjs 通过 Node 语法检查与 import/prepare 检查；README 变更通过 git diff --check。占位符配置仍需替换真实构建值，未作为真实部署运行。
- 本次不改变内核 API、默认行为或业务授权，不部署、不重启、不执行真实模型或业务查询；类型检查、完整回归、Redis 分支、Linux／容器、Desktop／Local Runtime 和业务数据端到端验收不在本次验证范围。
