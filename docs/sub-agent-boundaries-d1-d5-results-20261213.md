# 子 Agent 边界 D1–D5 实施与验证记录

日期：2026-12-13。依据[边界讨论](sub-agent-boundary-discussion-20261212.md)中已确认的 D1–D5 决策实施，配套[开发与接入指引](sub-agent-development-and-integration-guide.md)。D6、D7、D10 暂缓；本次不实施 D8 的 API MCP 化、D9 的后续通用能力补充或 D11 的跨 Agent 协作。

## 结果

D1–D5 已落实到 Multi Runtime 源码及 Report 模块。业务模块不再管理模型或 Planner，不读取内核状态来拼装规划身份；通过领域知识投影、来源明确的 Skill 选择和标准工具贡献扩展能力。沙箱命令不依赖模块授权钩子。平台授权已改为单一访问与共享策略，旧 grant 不再参与运行决策。

应用消费回归 74 项：**73 通过、0 失败、1 个已有归档样本跳过**。内核上下文／Prefix Cache 回归 **64/64 通过**。真实 DeepSeek v4 Flash 配显式模拟数据的 Report Run 完成，首次正式规划成功，1 份 DOCX 正式登记并通过交付。

这是源码与隔离验证结果。**未发布新模块包、未重启当前服务、未迁移当前运行数据库**，不能据此声称现有线上／本机常驻实例已升级。

## D1：宿主拥有模型与运行策略，模块标准贡献能力

主要实现：

- [AgentModule SPI](../apps/agentloop-multi-runtime/src/platform/agent-module.ts)：移除模块 modelFactory、plannerFactory、wrapModel、selectSkills 及宽泛 RunService/provider 扩展入口；Skill 配置只允许来源声明，工具使用顶层标准 RuntimeTool 数组。
- [贡献校验与知识编码](../apps/agentloop-multi-runtime/src/platform/module-contributions.ts)：同时约束 TS 与 JS 模块，非法贡献在装配时拒绝；工具增补 Host 和平台能力，重复名称明确报错。
- [Runtime 工厂](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts)：保留宿主模型、布局、评估、预算和插件拥有权，命令执行强制 required sandbox；模块只增补必要依赖根和环境。

prepare 只取得 deployment、release、workspaceRoot、moduleConfig。startup 不再取得 RunService／SkillService。新模块无需也不能通过 SPI 另配模型、访问内核数据库或接管规划。

## D2：领域知识注入，内核完成规划

[Report module](../apps/agentloop-multi-runtime/agents/report-agent/module.mjs) 现在仅贡献 Skill 来源与选择、领域知识、固定规则和 Python 环境。

`planningKnowledge.forSkills` 接收 Host 已筛选的 Skill，返回既有 PlanningExtensionContext；模板／规则作为规划材料进入内核 Planner，不接受模型、Run 状态或存储句柄，不返回正式计划。Report 不再查 runs.owner_user_id、重解析权限、创建 ModelPlanner 或自行包装模型请求。

Resolver 专用规则作为声明的 resolverGuidance，由宿主统一追加动态 Prompt sections；complete、streamComplete、估算与日志上下文复用相同变换。正式 plannerRequest 不接受 Resolver 字段指导。两模型协议的实际 SDK/HTTP 请求体、稳定前缀及高优先级尾部已回归。

宿主在规划前重新核验当前访问，刷新既有候选的同身份内容；已失效候选报 planning_skill_scope_changed，不扩大到全部 Skill。PlanDraft 版本继续取 Run 的冻结协议，预算由宿主配置。

## D3：同一入口选择业务与内核 Skill

模块使用 `skillSelection: [{name, origin}]`，origin 为 agent／kernel／host。宿主统一应用此范围和 Agent 当前 Skill 策略，然后由内核按任务选择角色、依赖和具体 Skill。

- 选择依据实际发现来源、discovered 身份和 packageHash，不能用包缓存目录判定来源，也不能靠同名包冒充。
- undefined 保留当前宿主候选；[] 不选择 Skill。声明但未加载的包在装配时报 selected_agent_skill_unavailable。
- Report 默认选择自身业务包；moduleConfig.kernelSkillNames 可显式追加所需内核包，如 `["docx"]`。还需 Host 已加载该包、Agent 共享策略允许使用。
- Report 专用过滤器、启动动作索引和授权钩子已移除。当前权限统一由宿主执行；load_skill 与非命令工具执行前继续检查当前 Skill 范围，内核维持激活和 grant 约束。

实际消费测试覆盖 Report 同时选择 prepay-overdue-report 与内核 docx、撤销后不可见、来源盘点、Router 授权目录、模块／Host／MCP 工具共同进入 Planner，以及真实动作和产物交付。

## D4：统一开放 required sandbox 命令

[RuntimeHostService](../apps/agentloop-multi-runtime/src/runtime-host/service/runtime-host-service.ts) 不再以模块 authorizeTool 是否存在控制命令准入，相关 allowCommands 状态已移除。工厂不再要求 computer_run_command 携带 Skill 动态动作绑定，并跳过模块命令拦截。

命令使用内核 required sandbox、标准参数和结果机制。平台当前 Agent／账号访问校验、Run 身份和正式证据仍由其拥有层执行。Skill 动态动作继续提供类型化业务输入与身份，复用原执行器；辅助命令无需先包装成 Skill 动作。

消费回归分别以 general-agent、report-agent、第三模块执行实际沙箱命令、产生文件、登记和完成交付；其中第三模块即使在自身钩子中拒绝命令，该钩子也不会成为 computer_run_command 的控制入口。降低沙箱模式在装配时拒绝。

## D5：单一授权模型直接升级

平台配置版本升级为 **agentloop.platformConfig/v2**，删除 grants 字段。旧 v1 配置和 grants 初始化不再接受；旧 `/v1/platform/admin/grant` 已删除，管理快照与前端不再回退读取 grants。

运行时只使用：

| 事项 | 唯一拥有者 |
| --- | --- |
| 用户是否可用 Agent | agent-access / user-agents 管理入口 |
| Skill 与 MCP 选择策略 | agent-settings |
| 新会话存储域 | Agent 配置及当前部署 |
| 已有任务执行位置 | 正式持久化绑定，访问按当前新策略核验 |

[Router/0011](../apps/agentloop-multi-runtime/src/router/persistence/state-migrations.ts) 通过[一次性升级函数](../apps/agentloop-multi-runtime/src/platform/agent-access-upgrade.ts)将旧 grant 的用户启用／撤销关系迁为 agent-access；已有新记录优先，旧记录移除。不合并旧逐用户 Skill 列表，也不继续使用其存储域授权语义。内核执行 grant 与历史 Run 协议不属于这项删除范围。

测试覆盖迁移重复执行、撤销不被恢复、旧记录不再成为回退、旧 API／配置拒绝、共享策略实时更新、新旧会话存储位置、账号停用、浏览器管理与 Router/Host 当前授权。

## 验证范围与证据

### 应用消费路径

最终组为以下 19 个文件，共 73 通过、1 跳过，耗时约 10.2 秒：

```text
agent-module-contract / agent-runtime-factory / agent-authorization
agent-platform / agent-platform-process / agent-capabilities
agent-skill-inventory-http / platform-directory-registration
platform-integrations / platform-run-settings / builtin-general-management
cloud-task-tool-authorization / run-input-transport / prompt-prefix-proxy
report-agent-module / report-planning-replay / user-management
module-package / local-report-hosts
```

均在 apps/agentloop-multi-runtime/tests 下，以 node --test 执行。另在 JS 输入与平台配置双入口校验收紧后，分别定向复验 agent-module-contract（6/6）与 agent-authorization（9/9），均通过；这些是上述用例的复验，不重复计入通过总数。

唯一跳过项是此前已归档的 df70bc47 旧账套目录 Skill 样本。其既有 skip 原因保留，未将失效历史样本改成通过。真实模型样本使用 v2；HIL 回归分别将 v1、v2 Run 在 v2 宿主重开，确认冻结协议不变。

现有部分浏览器测试仍假设历史部署列表或隐藏配置 Tab。本次仅将相关测试定位改为当前界面的当前部署和配置 Tab，应用 UI 未为测试修改。云端工具模拟规划样本同步改为 PlanDraft v2，保留不支持证据的修正和多产物交付断言。

### 内核上下文与 Prefix Cache

```sh
node --test packages/agentloop/tests/prefix-cache-contract.test.ts packages/agentloop/tests/history-prefix-contract.test.ts packages/agentloop/tests/context-presentation.test.ts packages/agentloop/tests/context-projection.test.ts
```

64/64 通过。包含两模型协议实际编码、动态追加配对、正文更新／撤权、原生尾部权威、精确来源覆盖及 usage 零值／未知区分。本次没有修改这些内核公共协议或默认策略。

### 类型检查

[消费方检查配置](verification/sub-agent-boundaries-20261213/consumer-tsconfig.json)包含 Multi Runtime src、tests 和 Report TypeScript，明确排除工作区同时新增、直接拉入内核源码的两份文件：report-planning-method.test.ts、fixtures/report-planning-task.ts。该范围检查通过：

```sh
node_modules/.bin/tsc -p docs/verification/sub-agent-boundaries-20261213/consumer-tsconfig.json
```

未收窄范围的 `npm run typecheck` **没有通过**：该两份源码测试拉入内核源码后产生 31 条类型错误。未修改或移除这些并行改动来制造全仓通过。Root 检查中 Identity、Local Runtime、Account Service、Desktop 的检查阶段通过；这不等于这些应用的业务端到端验收。诊断位置与代码保存在[类型检查边界](verification/sub-agent-boundaries-20261213/typecheck-boundary.json)。

### 真实模型与模拟业务验收

使用[隔离验证脚本](../apps/agentloop-multi-runtime/scripts/verify-agent-module-boundary-live.ts)，当前工作区解析的内核 dist、Report 源码模块、required sandbox、PlanDraft v2、模型 Assessment、history-prefix-v1。业务 API 明确配置为 mock，不访问真实业务系统。

该样本直接调用 createAgentRuntime；鉴权 Router/Host、SSE 和浏览器由独立的合成模型消费测试覆盖，未将两者拼称为常驻服务的真实数据端到端业务验收。

场景：为明确账套代码 DEMO001 生成 2026 年 9 月预付超期 DOCX，并标明模拟数据。

| 指标 | 结果 |
| --- | --- |
| 模型 | deepseek-v4-flash |
| Run | 65da46bc-f607-4321-813d-e159d729ad78 |
| 状态／耗时 | completed／27,982 ms |
| 正式规划次数 | 1；无失败事件 |
| 模型调用 | 9：planning 3、execution 4、assessment 2；planning 包含意图解析，不等同于 3 次正式计划 |
| Usage 覆盖 | 9/9 明确报告；输入 253,557、输出 4,485、缓存读取输入 61,184 Token |
| 正式产物 | 1 份 DOCX，41,967 字节；其他过程文件不计为正式交付 |
| 数据与标识 | 业务回执 success／dataMode=mock；DOCX 页眉含“模拟数据”，最终回复也明确模拟 |

精确统计来自该 Run 事件和正式产物记录，仅保留有界计数与摘要，见[实测回执](verification/sub-agent-boundaries-20261213/real-model-mock-report.json)。没有同查询改造前基线，不宣称 Token、缓存或性能收益。

## 应用与升级边界

本次变化集中于 Multi Runtime 应用内 SPI、平台授权与 Report 模块，未修改通用内核导出或模型供应商协议。仓库内第三模块示例、注册脚本、前端管理消费与相关测试已同步。

实际升级需一起更新应用和业务模块：旧模块的 modelFactory／plannerFactory／wrapModel／selectSkills 等贡献会被明确拒绝；旧 startup({skills,runs}) 也需改为无状态资源初始化。现有不可变发布包不能只改运行配置后当作已更新，仍须从新源码构建模块并更新相应部署引用。

平台配置将 schema 改为 v2 并删除 grants；Router 数据迁移在升级数据库时一次性执行，Agent 共享策略需明确配置。用户授权后续只通过 user-agents／agent-settings 管理。当前 builtin general 实例身份适配仍保留，其与旧用户 grant 授权兼容是两件事。

尚未验证：当前常驻服务安装／重启、真实业务 API 与公司目录数据、Linux／容器 required sandbox、Redis 分支、PostgreSQL／TiDB 实库升级、仓库外自定义 AgentModule，以及 Desktop／Data Agent 的业务端到端流程。不存在对这些边界的整体兼容或上线验收声明。
