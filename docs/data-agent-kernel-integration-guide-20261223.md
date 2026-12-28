# data-agent 接入近期 AgentLoop 内核的适配说明

核对日期：2026-12-23。源码基准：AgentLoop 提交 `366330b6f8567401c87b5c57f7e2dd5cbac221f1`。重点覆盖 2026-12-20 至 12-23 的改动，同时纳入接入必需的执行器、上下文和工具契约调整。

本文供 data-agent 适配负责人直接执行。它是接入说明，不表示 data-agent 已经升级、部署或通过业务验收。后续内核若继续变化，应先确认新的固定交付基线。

## 1. 强制工作边界：只能修改 data-agent，禁止修改 AgentLoop

> **本次适配只允许修改 `/Users/zhujun/coding/data-agent` 项目。不得修改 `/Users/zhujun/coding/agentloop` 项目中的任何文件。AgentLoop 内核及默认模块作为固定依赖消费。**

具体要求：

- 可以只读查看 AgentLoop 源码、公开类型、测试和设计记录，以确认当前契约。
- 不得修改 AgentLoop 的源码、公共类型、导出、Prompt、工具 schema、配置、测试、依赖清单、锁文件、构建产物或仓库内其他文件；也不得在该仓库暂存、提交、清理、恢复文件或切换分支。
- 不得为适配旧代码而给内核补回旧 API、兼容分支、字段别名、旧规划入口或静默回退。
- 不得修改安装包中的内核代码、使用 patch-package、复制内核实现到应用中维护分叉，或用源码别名、软链接、运行时注入绕过正式依赖。
- **不得直接运行当前的 `npm run update:agentloop`。** 已核对 `scripts/update-agentloop-kernel.mjs`：它会在 AgentLoop 仓库执行 `npm run build:kernel` 和打包，可能改写该项目构建产物，不符合本次边界。应在 data-agent 中调整升级流程，改为安装由内核方提供的固定交付包。
- 遇到确实无法由当前公开契约表达的问题，保留应用侧已完成工作，提交最小复现和缺失契约说明，交给 AgentLoop 负责人处理。**不得自行修改内核解阻，也不得放宽检查或伪造回执。**

验收时须报告 data-agent 修改范围，并确认本次没有向 AgentLoop 项目写入。共享 AgentLoop 工作区可能已有其他人的改动，不能仅凭其不干净就归因于本次适配，更不能清理他人的修改。

## 2. 总体变化：单一任务理解、Runtime 推导、按需规划

近期内核已从多处重复解释和补写任务，收敛到下面的主线：

`用户输入 → Resolver / 首次决定 → Runtime 绑定正式目标 → 当前工作 / 必要规划 → Admission → Execution → Action/Result → 检查与正式交付`

- 用户原文、有效纠正和已确认选择是任务依据。Resolver 在变化范围内解释一次，Runtime 提交 CanonicalRunState，下游继承有效决定。
- 普通任务由 Runtime 建立当前工作。只有真实的方法选择、依赖或组合尚未决定时才规划，不再要求所有任务先生成完整 Plan。
- Runtime 推导可以唯一确定的输入绑定、交付归属、版本和剩余工作。模型只处理真实的歧义与局部业务选择。
- 应用继续拥有业务语义、场景权限、数据源约束和明确验收要求；不能再通过二次改写内核 Plan 或重新解释用户要求实现这些职责。

data-agent 应保留确定性场景绑定、参数传递、来源与执行回执、错误传播，以及业务质量检查；同时移除重复决定和强制走旧流程的包装。

## 3. 必须迁移的契约

| 领域 | 当前内核契约 | data-agent 适配要求 |
| --- | --- | --- |
| Resolver / Planner 装配 | `RunService` 显式接收 `decisions: { resolver, planner, workPolicy }`；默认策略独立为两个包 | 替换旧 `plannerFactory` 和旧规划器包装，按公开模块接口装配 |
| 模块边界 | Resolver 为 `resolver/v4`；Planner 为 `methods/v1+planDraft/v2+turnInputs/v3` | 自定义模块使用公开 `module-api` 类型，不能继续实现旧 `Planner.plan/repair` 契约 |
| 首次决定 | 合并入口 `submit_first_decision`；方法选择与工作图按需进行 | 不以事件阶段名称推断额外模型调用；迁移模拟模型、测试与请求统计 |
| 普通执行与工作图 | Runtime 建立普通工作；需要工作图时使用 `agentloop.planDraft/v2` | 删除 Plan-first 强制前置、v1 执行入口、旧内核探测和双轨开关 |
| 规划扩展与模板 | `RunService.planningExtensions` 已删除且会拒绝传入；Plan Template 包已从当前仓库移除 | 拆解旧扩展职责，迁入已有公开的知识、领域上下文、授权和业务检查入口；不恢复模板插件 |
| 输入与历史结果 | `agentloop.conversationTurnResolution/v3` 使用 `inputs[]`，支持多个有依据的输入 | 移除 `inputMode` / `targetResult` 单输入假设，消费正式输入及 Step 绑定 |
| 方法与能力 | 操作声明能力，Runtime 从注册声明派生目录和工具绑定；工作变更使用 `select_methods` | 核对 MCP、Skill manifest 和能力注册，不用关键词或聚合标签猜测可执行操作 |
| 文件交付 | 正式目标、生产回执、登记、候选选择和发布分别核验 | 使用公开 `artifactRef`；删除旧 `bind_delivery_target` 入口和重复目标绑定 |
| 内部模型审阅 | 新 Run 使用 `execution-led-v1`；模式为 `auto_approve` 或 `advisory`，默认 `advisory` | 迁移旧 `model` 设置、批准/否决型审阅和重试逻辑；保留应用显式业务检查 |
| Action 安全分类 | 当前 Action 的 `replayPolicy` / `unsafe` / `effectState` 分类机制已移除，执行安全由执行器负责 | 删除对这些旧字段的当前控制依赖；保留真实成功/失败、执行回执、权限与来源检查 |
| Recovery / HIL | 消费已准入恢复决定；正式 HIL 请求与 `run.waiting_user` 驱动等待和续办 | 前端和服务端都按正式状态消费，不能从工具文字自行推断完成或等待 |
| 普通答复上下文 | Resolver 用 `catalogNeeds` 决定是否需要能力 / Skill 描述目录 | 不在每轮答复强塞全目录；目录未提供不能解释成服务不存在 |

### 3.1 默认模块接入形状

新增并锁定与内核同一交付基线的依赖：

- `@zhujun/agentloop`
- `@zhujun/agentloop-resolver-default`
- `@zhujun/agentloop-planner-default`

已有 `@zhujun/agentloop-skills` 也须核对其 manifest 和依赖契约，不能把任意旧包混用视为兼容。

以下仅示意新的装配字段；其余数据库、模型、工具、权限及业务检查仍需按应用真实契约接入：

```ts
import { RunService, OPEN_WORK_POLICY } from "@zhujun/agentloop";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";

const runs = new RunService({
  ...applicationRunOptions, // 已迁移，不能残留旧装配字段
  decisions: {
    resolver: createDefaultResolver(),
    planner: createDefaultPlanner(),
    workPolicy: OPEN_WORK_POLICY,
  },
});
```

`OPEN_WORK_POLICY` 的三个字段是 `allowFirstAnswer`、`allowFirstMethods`、`allowReplan`。如应用需要限制，明确提交完整策略；它不授予工具或数据权限。

需要自定义模块时，使用 `@zhujun/agentloop/module-api/resolver`、`/module-api/planner` 和 `/module-api/shared` 的公开契约。`prepare(view, correction?)` 提供模型指令或确定性提案，正式绑定、校验、修正和提交仍归 Runtime。不要在模块里复制内核编译器、Admission 或状态机。

### 3.2 应用知识、硬约束和权限分开迁移

当前公开入口包含：

- `decisions.resolverKnowledge`：带来源的解析知识；不能借此新增用户义务或授权。
- `decisionHost.authorize`：宿主拥有的当前授权复核。
- `decisionHost.planningKnowledge`：规划知识，Runtime 按 advisory 消费，不能代替硬检查。
- 既有领域上下文提供器、步骤 `executionContexts`、Skill / 工具契约与显式业务检查：承接各自拥有的业务事实和限制。

data-agent 当前 `application-planner.ts` 同时装配场景、分析规则、查询记忆、历史输入、来源要求和交付检查。适配时应逐项找到正式入口，不能将整段逻辑简单搬成一大段 Prompt，也不能在规划完成后再次修改正式目标。

固定的 data-analysis 工作要求应来自应用声明并在真实调用边界执行；Skill 候选列表不等于必须执行的列表。场景参数应从服务器确认的绑定传递，工具按当前身份和场景独立核验。

若当前公开入口确实无法承载某项既有硬约束，记录为接入阻塞并反馈内核方，不能降级为 advisory 或删除。

### 3.3 输入、查询复用与时间范围

当前正式结构是 `turnResolution.inputs[]`。其中 `kind: "result"` 承载 `result: RuntimeResultRef`；其他类型包含上传、可见目录、历史产物和工作区文件。

适配要求：

1. 去掉 `result-reuse.ts` 对 `inputMode` / `targetResult` 的读取。用户已选内容以正式输入为依据，实际消费仍按当前 Step 的 `executionBinding.inputResultRefs` 等绑定核验。
2. 支持“新附件 + 历史 Result”等合法组合。不能只取最近一项，也不能把所有可见历史结果默认灌给全部步骤。
3. 普通单消费者的确定性输入承接已由 Runtime 处理。应用不要再统一追加 Result 引用或重新选择一次输入。
4. “用刚才的数据画图 / 导出”保留已选来源、版本和历史期间，不默认重新查库。需要新鲜数据、扩大范围或原证据不足时，才在当前授权下获取所需事实。
5. 精确计算必须获得同来源、同版本、同范围的精确内容；历史摘要、hash、目录项和引用本身不能替代数据。
6. `pendingTemporalRequirements` 表示仍需领域证据解释的时间要求，不能当成无时间过滤。用户指定期间、业务时间定义和 Runtime 推导的边界分别保留。
7. 已确认指标、维度、口径和参数继续复用，按缺口补齐；无法归因的远端拒绝应保留为数据源失败，不能不断重猜用户语义。

### 3.4 文件生成、绑定与交付

- 用户文件义务来自正式目标，Skill 示例、默认推荐和辅助输出不能新增义务；缺少某个协议字段也不能成为删除用户文件要求的理由。
- 核对 `agentloop.executors.json` 等 manifest 的正式输出槽 `deliveryOutputs`。目标和输出槽唯一匹配时，Runtime 自动绑定，当前工具 schema 不再要求模型重填 `deliveryBindings`；只有真实歧义才由 Execution 选择。
- Runtime 根据成功生产回执推导文件版本与必要登记。仅返回路径的工具仍需取得真实生产、版本和登记依据，不能只因路径存在就认定交付。
- 多个合法候选通过 `submit_step_candidate.deliveries` 选择公开 `artifactRef`。内部访问 ID 不作为候选引用别名。
- 旧 `bind_delivery_target` 工具已退役。不要在应用里自行补回，也不要手动拼造 `outputBindings` 或正式发布事件。
- 空结果是业务事实。内核已删除 `empty_result` 换图和 Skill `emptyResult` 回调。用户要求文件时，零行数据不能自动改成聊天完成；应按业务要求交付合法空表，或明确报告不能交付的缺口。
- 必须执行的专项检查用当前结构化 `checksRequired` 及用户 / 应用依据表达。登记、文件非空或可打开，不代替业务数据正确性检查。
- 下载应消费正式登记与发布的固定版本。工作区同路径后来被覆盖，不能改变已发布文件内容。

### 3.5 定稿、业务检查与错误传播

`auto_approve` 不调用内部模型审阅。`advisory` 通常在最终候选具备交付条件时审阅一次；同一 Run 同一正式用户目标最多两次，第二次须满足执行主动申请及候选、已核实依据变化等条件。

Execution 可以采纳建议或保留原稿。审阅意见未采纳、不可用或预算耗尽不能单独触发拒绝、Gap、Recovery 或 HIL。换方法、重开或换 Step 不自动重置审阅额度。

data-agent 显式业务校验仍独立执行，必须对真实目标和证据给出可定位结果。不要把旧模型否决重试逻辑搬进应用检查来恢复同一套机制。`auto_approve` 也不能跳过来源、授权、覆盖、版本、必要回执或正式交付检查。

当前 `assessorFactory` 及审阅事件的消费须按新类型核对；不要依赖旧的模型适配器参数、`assessmentMethod=model` 或“assessment 阶段即模型批准”的解释。

### 3.6 Recovery、等待、重开与执行器

- 首跑、用户纠正、工作变更、Recovery 和宿主重开共享正式推进路径。保留有效目标与已完成结果，只修正失效部分。
- 同一缺口跨工作变更和 Recovery 复用进展约束；只改措辞、Step ID 或 Result ID 不算实质进展，不能借换入口无限重试。
- 已提交的工具效果不能因后续交接失败而重做；成功结果读回与重新执行业务查询必须区分。
- Recovery 的诊断引用不等于替换步骤已经获得消费输入。选择后仍须通过版本、范围、授权和精确准备。
- HIL 从正式请求和 `run.waiting_user` 快照渲染。`human_loop.required` 只表示工具提出问题，不能单独证明 Run 已正式等待。回答后从正式准入的工作继续。
- 当前 v2 Run 要验证宿主重开后的任务、Plan、Result、等待和已准入恢复决定。退役协议保留历史检查；不能通过删除旧记录或盲目重放来迁移。
- 保留 data-agent 专用查询 transport 和隔离执行器。按当前执行器契约验证环境，禁止拒绝后回落宿主执行，也不能为修复环境放开整个用户目录或仓库。

### 3.7 上下文、目录和模型代理

- 有效目标、关键约束与本轮必要精确 Result 继续直接提供；不能为了 Token 或缓存收益删掉。
- 工具能力摘要、方法解析和执行 schema 从同一注册声明派生。按当前工作、grant 和 admission 收敛工具集合，撤权在下一请求及实际调用时生效。
- 普通答复的描述目录由 `catalogNeeds` 按需选择。`capabilities` 可为 `run_authorized`、`runtime_configured` 或 `platform_catalog`，`skills` 独立选择。不同作用域不能互相代替；未提供目录不等于没有能力。
- 删除对已移除函数 `requestedRuntimeCapabilityScope`、`requestsCurrentCapabilityInventory` 的依赖，不在应用侧补关键词推断。
- `promptLayout` 从 Runtime 运行设置传入。应用若自行构造或追加 Prompt，类型化区块与分段须同步，不能把动态身份、时间、授权或状态插入稳定规则之前。
- 若有自定义模型适配器或代理，核对最终 Chat Completions / Responses 请求体、原生工具配对、尾部高优先级角色和布局能力协商。不要仅检查内存字符串。
- 缓存 usage 的明确零和未报告分别统计；Token 下降或命中提升不能替代首次业务成功。

## 4. 已核对到的 data-agent 具体迁移位置

以下是当前源码检查结果，供安排工作；不是已完成的修改清单。

| 文件 / 范围 | 已发现的旧接入方式 | 本次处理 |
| --- | --- | --- |
| `package.json`、锁文件、`vendor/` | 内核仍固定到 `prefix-integration-dc47e6c85484.tgz`，未依赖默认 Resolver / Planner 包 | 安装同一基线的固定交付包，记录每个包的来源提交与校验值 |
| `scripts/update-agentloop-kernel.mjs` | 会进入 AgentLoop 仓库构建、打包 | 改为只消费外部固定包，所有写入限定在 data-agent |
| `src/agent.ts` | 仍传 `plannerFactory`、`planningExtensions`，存在旧能力探测 | 迁移 `decisions` 装配，拆开知识、授权、领域上下文和业务检查，清理退役协议探测 |
| `src/application-planner.ts` | 导入 `GoalExecutionPlanner`、`ModelPlanner`、`Planner`、`ModelPlannerOptions`，包装 `plan/repair` 并后处理提案 | 移除旧包装；按 3.1 / 3.2 接入，避免重新编排普通工作和重复绑定 |
| `src/result-reuse.ts` | 从 `inputMode`、`targetResult` 取单个结果，并向步骤追加引用 | 改为 v3 正式输入和当前 Step 消费绑定；保留复用的业务要求，移除重复绑定 |
| `src/query-memory/`、场景 / 分析规则 / 交付策略相关模块 | 通过旧规划器准备和扩展路径参与任务 | 逐项迁移到当前正式知识、上下文和检查入口；记忆建议不能替代当前权威 |
| `src/run-settings.ts` 及设置 API / UI | 需核对旧评估选项和持久化值 | 当前新 Run 只使用 `auto_approve` / `advisory`，明确迁移旧值及重启生效行为 |
| Skill manifest、MCP 和 `src/runtime-capabilities.ts` | 需核对操作能力、输出、授权过滤及执行策略 | 按操作声明一次，复用正式注册；验证撤权、参数绑定和错误传播 |
| 规划、结果复用、审阅、流式呈现与交付测试 | 多处仍构造旧协议或依赖旧调用次数 | 按真实契约更新夹具和断言，以目标、动作与发布回执为验收依据 |

已有 `scripts/verify-agentloop-source.mjs` 可以将导入指向内核源码。接入验收必须以最终安装的交付包运行，不能用源码重定向结果代替依赖升级成功。

## 5. 建议实施顺序与交付物

1. 在 data-agent 记录当前版本、依赖包和本轮应用修改基线；只读确认 AgentLoop 固定提交。不要重置任一项目已有改动。
2. 获取内核方交付的固定包集合，记录来源提交、包校验值和依赖关系。当前包版本多为 `0.1.0`，仅比较版本号不足以证明来自同一源码。
3. 在 data-agent 完成依赖、锁文件和装配迁移，移除旧入口；所有构建、安装和验证写入都在 data-agent 或其自有临时目录。
4. 迁移业务约束、输入复用、文件协议、设置与事件消费者，更新相关测试。不能为了类型检查通过而使用 `any`、删除硬约束或屏蔽失败。
5. 依次通过类型检查、应用测试、实际消费链和获授权的真实模型业务验收，再按正常发布流程安装、重启和检查生效版本。
6. 交付应用代码差异、固定依赖清单、设置 / 数据迁移说明、验收证据、未解决问题与回滚步骤，并明确确认未修改 AgentLoop。

遇到内核缺口时，反馈中至少包含：固定包及来源提交、最小输入与期望、实际错误及字段路径、正式 Action/Result / 事件引用、应用侧已尝试的合法路径。不要附带凭据或无关业务数据。

## 6. data-agent 必须完成的验收

基础命令在 data-agent 执行：`npm run typecheck`、`npm test`；按改动范围补跑 `npm run verify:executor`、产物、流式和 Runtime 设置相关验证。执行前核对脚本真实路径、所需环境及副作用，不能借脚本向 AgentLoop 写入。

| 场景 | 必须看到的结果 |
| --- | --- |
| 普通答复 / 能力目录问答 | 按需提供目录；普通答复不强制查询；当前授权、已配置和产品目录区分清楚 |
| 首次业务问数 | 场景、指标、维度、期间与口径正确；从真实授权来源取得数据，首轮动作落实已确认约束 |
| 缺口补齐与远端拒绝 | 只补相关缺口，保留已确认绑定；失败带原始错误及回执，不进入无进展循环 |
| “用刚才数据画图 / 导出” | 消费正式 Result、保留期间和来源；证据满足时不重复查库 |
| 多输入组合 | 新附件和历史结果分别保持身份、范围和权限，未选候选不自动消费 |
| 用户纠正 / 停止取数 | 最新指令实际约束后续动作；有效成果保留，失效工作准确重准入 |
| 文件交付 | 真实生成、登记、选择、发布和下载可核对；下载内容及版本与发布一致 |
| 多文件 / 同路径新版本 | 不漏成员、不凭最近顺序选错；已发布版本不受工作区后续覆盖影响 |
| 零行与部分成功 | 明确业务状态；保留文件义务，不能将核心缺失标为完成 |
| 内部审阅与应用校验 | auto_approve 零内部审阅；advisory 建议不作为否决；真实硬缺口仍阻止错误发布 |
| 工具失败、恢复与 HIL | 原因正确传播，正式等待可回答并续办；读回结果不冒充重执行业务动作 |
| 服务重开与历史数据 | 当前 v2 事实和恢复决定可承接；旧协议明确退役但历史可检查，不盲目重放 |
| 撤权与用户隔离 | 下次请求与实际调用、Result / 文件读取都遵守当前权限；目录和旧摘要不能恢复权限 |
| 模型请求与成本 | 自定义路径核对两协议最终发送体；统计首次业务成功、修正次数、调用数、耗时和 usage |

真实模型和业务数据验证须使用该次验收已授权的模型、数据及范围；此前其他任务的授权不自动沿用。报告需区分模拟测试、真实模型合成任务、真实数据业务验收与安装重启，不能互相替代。

## 7. 已知验证边界及最新附加变化

- 近期内核记录明确排除了 data-agent 的适配和业务验收。Local Runtime、Desktop、Multi Runtime 的构建或测试通过，不能推导 data-agent 已兼容。
- `single-owner-followup-20261222.md` 当时的 data-agent 隔离候选检查有 47 条类型诊断，其中生产代码 17 条，集中于 `agent.ts`、`application-planner.ts`、`result-reuse.ts`；这是历史检查结果，**不是当前重新执行的诊断数**。
- 多份实施记录对应不同的固定候选和测试集合。不要将其中测试数相加，或将较早通过的测试等同于当前完整快照验收。
- 提交 `366330b6` 新增了模型请求超时的编辑器元数据与 Multi Runtime 管理表单入口，复用已有 `timeoutMs`，范围 1000–1800000 整数毫秒。data-agent 如需暴露该设置，应消费现有配置契约。
- **模型重试总预算与 Runtime Action 期限不一致的问题仍是设计中的待修复项。** 上述提交不代表该运行时问题已修复。不要在 data-agent 通过跳过期限检查、无限续租或修改内核绕过；如影响验收，带证据反馈内核方。
- 本说明只做只读核对并新增接入文档；没有修改 data-agent、运行其验收、安装依赖、调用真实模型、重启或部署服务。

## 8. 核对依据

AgentLoop 项目内的当前源码与记录：

- `packages/agentloop/src/runtime/run-service.ts`、`work-policy.ts`：RunService 装配、工作策略、知识和权限接口。
- `packages/agentloop/src/module-api/`、`packages/agentloop-resolver-default/`、`packages/agentloop-planner-default/`：公开模块契约与默认实现。
- `packages/agentloop/src/planning/contracts.ts`、`selected-inputs.ts`：v3 输入、当前消费者绑定及上下文类型。
- [模块调用图](agentloop-module-diagram.md)
- [内核驱动重构记录](kernel-drive-refactor-20261222.md)
- [决定归属与复验记录](single-owner-followup-20261222.md)
- [正式交付与 Skill 输出承接](delivery-ownership-results-20261222.md)
- [普通答复上下文投影](reply-context-projection-results-20261222.md)
- [执行定稿与有限审阅](execution-led-assessment-results-20261220.md)
- [Action 安全分类移除](action-record-policy-removal-results-20261218.md)
- [标准执行器](runtime-executor-standard-20261215.md)
- [模型超时配置及待修复边界](model-timeout-diagnosis-and-repair-plan-20261223.md)

部分旧 README、早期审计和设计仍描述已退役的 Plan-first、模板、模型批准或旧字段。接入以固定交付包的当前公开类型、当前实现及较新的实施记录为准；冲突按负责契约反馈，不恢复旧路径。

**交付约束再次确认：data-agent 负责适配应用，AgentLoop 负责内核；本次 data-agent 修改不得触及 agentloop 项目。**
