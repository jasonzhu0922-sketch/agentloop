# 初始 Skill、工具能力选择与执行职责

## 工具能力选择的目标结构

| 阶段 | 现状与正式来源 | 目标与消费边界 |
| --- | --- | --- |
| 会话解析 | 用户没有点名服务时，强制来源为空 | 保留原义，不把规划选择写进用户要求 |
| 内核 Plan | 仅发送 Skill 候选，忽略授权操作声明 | 同一次选择提供去重的业务能力 ID、类别与说明。模型提交 Skill 和能力 ID，省去工具名、调用参数和已固定依赖 |
| Admission | Step.requiredCapabilities 与当前工具声明 | 复用既有授权、来源限制和能力反查，拒绝目录外或失效选择 |
| Runtime 与 Execution | 按工作流推测业务工具相关性，可能误删整组工具 | 业务操作按正式绑定、已声明的配套操作与实时授权提供。保留通用文件、结果和交付控制。Execution 选择具体操作和参数 |
| 工作变更与验收 | 当前 Step、正式 Action 和 Result | 增选 Skill 保留当前能力，改变方法经重新规划和准入。以实际证据验收，能力选择不证明已取得数据 |

## 来源与目标视图

| 阶段 | 正式来源与原有问题 | 本次决策、输出和消费者 |
| --- | --- | --- |
| 会话解析 | 用户原文、已确认更正、输入摘要与能力短目录 | 仅用户指定的方法进入 requiredCapabilityReferences。格式和目录命中不能变成强制方法。 |
| 初始 Plan | 过去默认规划器只复制强制项，角色推荐留给执行阶段。 | 当前目标、约束、输入摘要和可行候选供规划选择。普通任务保持单个工作，免填已确定的身份、工具和依赖。可选零项或多项，选择只进入提案。 |
| Admission | 现有 PlanProposal、当次授权与方法声明 | 展开必需同伴并核验来源和权限。正式选择取自 plan.admitted 的步骤，候选和被拒提案不进入已选择列表。 |
| Runtime | 当前 Step.skillIds、最新授权、版本、已提交动作与结果 | 首次执行前准备唯一绑定。加载本身经过插件、工具准入和执行记录。目录、调用尝试、历史加载均不能证明已激活。 |
| Execution | 当前工作、精确正文、允许工具、已有结果 | 使用已准备方法。多项按需组合，后续确需新增方法通过 request_work_transition 重新准入。 |
| Assessment | 目标、候选与正式证据 | 单独验收交付。加载和文件登记均不能证明内容质量。 |

初始规划发生在会话解析后，复用原有规划预算与模型请求路径。没有独立的 Skill 授权、进度记录或额外工作图。用户修改目标、工作变化、撤权和版本变化均以当前正式事实重新核验。自定义 Planner 保留其选法，详情见[唯一绑定准备](single-skill-activation-20261218.md)。

## 实现边界

- 内核 [GoalExecutionPlanner](../packages/agentloop/src/planning/goal-execution.ts) 在现有当前工作上做方法选择。会话解析保留用户强制项。规划器提供可行的 Skill 角色候选、当前授权操作的业务能力摘要、目标、用户约束、上传元数据及交付范围，不发送执行 schema 或 Skill 正文。初始选择统一使用 `select_methods({skillIds, capabilityIds})`。两项各自可为空数组，缺项、重复、目录外 ID 或混用执行调用均拒绝。纯回复及两类均无候选时跳过。已有用户指定来源保留原约束。执行中的 `request_work_transition` 仍可用 `select_skills` 增选 Skill，改变能力需求经 replan 重新准入。
- 业务能力来自工具逐操作注册。内核目录外的动态能力与外部集成进入候选，排除整目录开关及强制 Skill 的固定依赖。通过现有 Step.requiredCapabilities → resolveToolNamesForCapabilities → executionBinding.resolvedToolNames 绑定。没有预定义来源类别也能选择。多项工具共用同一 ID 时按组提供，需更细区分由提供方细化注册。通用文件、结果、交付等操作沿用内核投影。未知效果阻断和实时撤权优先于已选方法。
- 角色召回仍是现有相关性筛选。缺少匹配角色的 Skill 不会因目录中仅此一项自动进入初始步骤。使用无模型构造器的应用编译器仍按应用指定的固定方案工作。复杂依赖由同一个内核入口委派给 ModelPlanner 作 v2 工作图规划。
- [Multi Runtime](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts) 负责部署身份、实时权限、包版本复核与应用知识输入。它传入当前模型和预算，复用内核规划器，不维护初始或工作变更的选法。自定义 plannerFactory 继续由宿主显式提供。
- 原 planning.skills.selected 和 planning.skills.role_selected 表达的是召回结果。新请求改发 planning.skills.candidates 和 planning.skills.role_candidates，数量字段为 candidateCount。plan.proposed.selectedSkillIds 是提案，plan.admitted.steps[].skillIds 是正式选择，plan.step.started 是绑定，tool.completed 的成功回执确认加载。Desktop 与 Multi Runtime 执行详情投影忽略旧目录事件，按正式步骤及加载 ID 归并。历史原始事件不改写。未修改授权表或 Plan 存储协议。
- [单项准备](../packages/agentloop/src/runtime/agent-loop.ts) 与多项激活规则保持不变。后续工作变更保留选择、重规划与按需展开。普通变更描述不再引导调用当前未必可用的加载工具。

## 验证证据

- 路线 Run 7e4f6bef、df267ce7 的首个工作只要求会话交付。此前 6 轮、10 轮都未提供任何高德工具。新增 [Multi Runtime Host 回归](../apps/agentloop-multi-runtime/tests/platform-integrations.test.ts) 用两组原始起终点，先派发未点名服务的目标，经过一次内核方法选择、一次用户表单回答，执行地理编码和驾车查询，排除同源天气操作。脚本模型、模拟地图数据、自动验收。没有调用真实地图或外部模型。
- PDF 拆分 Run 5256d1ec 的 #143 已读取页数，#170 脚本报错且观察到一项文件变化，#174 阻断未知效果重放。命令已启动且回执声明作用域无界，不能用文件差异替代完整效果核对。未重放或修改原 Run。
- 合并 Run 072b0c2c 的 #148 在写入前就启动了缺失脚本，#333 工具提出 HIL，#334 被恢复流程误判为失败，缺少正式等待事件。标准本地执行器对直接作为首参数的 @workspace 脚本预检，未启动可补写，宿主 transport 维持原契约。已准入的恢复步骤复用持久化暂停路径。回归覆盖 [预检及补写](../packages/agentloop/tests/computer-tools.test.ts) 和 [替换步骤暂停、回答与继续](../packages/agentloop/tests/candidate-recovery-chain.test.ts)。历史失败不补造等待请求。

- 原 Run b009d171 的 #43 是角色推荐，#44 选择为空，#117 在 prepare 时拒绝 load_skill。未重放原 Run。
- [本地 PDF 脚本](../verification/skill-planning-20261218/pdf-local.ts) 与[事件摘要](../verification/skill-planning-20261218/pdf-result.json)。两份合成 PDF、内置 PDF 包、隔离 SQLite、标准沙箱、脚本模型、自动批准。初始 Plan 选中 discovered:pdf，Runtime 在首次执行请求前成功加载一次，零拒绝、零工作切换。实际通过 pypdf 合并并从正式登记读回，20 页逐页核对文本顺序和页面尺寸。未核对原始业务附件、批注或真实模型自主选择。
- Multi Runtime 的 verify-report-data-mcp.ts 在 full-catalog 和 action-aware 两种布局使用合成账套及模拟上游。各 1 次解析、1 次规划、3 次执行，加载与登记各 1 次并生成非空 DOCX。旧脚本为 1 次解析、4 次执行，模型总请求均为 5 次。额外选择请求对以前直接使用普通工具的任务可能增加一次规划开销。未测模型成本、缓存收益或首次正确率。
- 真实 DeepSeek 回归被自动审批拒绝，原因是请求还需要发送 Runtime 提示、工具定义和 Skill 内容。验证仅用本地模型桩及截获的 SDK 请求。没有安装下游包、重启服务或部署。

## 本次工具能力与恢复暂停验证

- 内核编译通过。执行 `node --test --test-concurrency=5 --test-isolation=process tests/*.test.ts`，2712 通过，8 跳过，0 失败。涵盖两种供应商协议的请求、撤权、拒绝无效能力、同类工具隔离、未知效果保护和 HIL 恢复。
- Multi Runtime、Desktop、Local Runtime 类型检查通过。data-agent 使用临时路径映射检查候选声明通过，未安装。Desktop 19 项、Local Runtime 17 项定向测试通过。脚本模型合并 20 页合成 PDF 后核对页序和尺寸通过，Report MCP 模拟上游验证通过。
- Multi Runtime 选取 9 个测试文件，153 通过、4 失败。两个路线场景、Web 等待事件投影、表单、回答和回放通过。失败位于 multi-runtime.test.ts 的预览导入、Markdown 分支、时间栏调用形式、轮次上限文案断言。未验证实际浏览器联机交互、真实模型或高德服务，未重启在线进程。
- 5256d1ec 的 #170 确认创建了 0 字节的 split_1.pdf。原执行回执保持 unknown，预检只保护尚未启动的调用，不处理已启动脚本中的程序错误。

## 前次 Skill 选择改动的验证记录

- 相关内核测试两次均为 372 项通过，涵盖初始选择、显式不选、强制项保留、失效及越界、声明依赖、单项和多项、重开、工作变更、上下文、沙箱与请求布局。新增 Chat Completions 和 Responses 各两种布局的最终请求拦截，核验稳定前缀、无执行工具及正文、撤回的候选下一轮消失。首次拦截发现缺少 runtime.base，修正分段后四项均通过。
- 内核 tsc 编译通过，后续并行修改后再次执行内核 noEmit 检查通过。Multi Runtime、Desktop、Local Runtime 的 tsconfig.json 检查通过。Report 模块、前缀代理及本地设置 36 项通过，另 6 项覆盖宿主工厂、共享计划可见性与执行详情。原 UI 断言仍要求退役的单步开关，已按现用共享渲染器验证计划的实际展开和隐藏，保留历史候选不被当成选用项的测试。
- data-agent 用临时路径映射到候选内核声明，类型检查通过。独立 report-agent 同样检查遇到两条既有协议错误，src/agent.ts 仍向 RunService 传 planningDraftProtocol、向 ModelPlanner 传 draftProtocol。独立应用未安装候选包，也未做业务验收。不要把 Multi Runtime 内的 Report 模块验证外推到独立应用。
- 工作树同时在迁移时间解析与恢复。全量复跑当时 2616 通过、77 失败、1 取消、8 跳过，涉及 11 个文件。随后冻结同一份源码和这 11 个文件，在两个独立测试进程组分别使用当前实现和只返回显式必选项的 chooseSkills 对照，均为 145 通过、59 失败、1 取消，逐项对比失败及取消名称一致。两个时间测试文件在冻结时有语法错误，不能执行其内部测试。对照只隔离了新增选择逻辑，不能给每个失败归因。全量复跑与冻结样本时间不同，不能直接比较失败总数。未改动并行工作中的解析和恢复代码来消除这些失败。
