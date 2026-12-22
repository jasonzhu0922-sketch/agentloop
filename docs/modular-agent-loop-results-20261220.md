# 单主循环与按需决策实施记录

2026-12-20 · 对应[改造方案](modular-agent-loop-redesign-20261220.md)。本记录覆盖内核工作树、隔离候选包和合成输入。data-agent 经用户决定退出本轮迁移，待模式稳定后统一接入，不为旧应用增加兼容分支。

首轮入口后续已收口并命名为 `submit_first_decision`，`answer`、`methods`、`constraints`、`clarification` 从既有定义派生互斥分支；原四个并列首轮控制退出新请求。对应真实故障、候选承接与最新验证边界见 [Responses 首轮决策记录](responses-first-decision-results-20261220.md)。

## P0 至 P5 的实际边界

| 批次 | 本轮落地 | 可核对的证据 |
| --- | --- | --- |
| P0 | 固定三类事故和首轮请求数。起始 68 项定向测试通过。新增直接候选和选方法测试在原入口均被强制解析拒绝 | [三例事实](decision-and-repair-paradigm-20261220.md)、[首轮回归](../packages/agentloop/tests/first-decision.test.ts) |
| P1 | 分离语义校验绑定、候选投影和方法校验。默认规划器提供 initialMethods，预选只通过 TaskSpec.proposedMethods 在本次调用内传递 | [方法契约](../packages/agentloop/src/planning/method-selection.ts)、[单步编译](../packages/agentloop/src/planning/goal-execution.ts) |
| P2 | 首轮可直接提交文字候选、选方法、消歧或问用户。候选经正式工作准入进入已有的候选、审阅、交付检查。执行工具仍在准入后提供 | [首轮选项](../packages/agentloop/src/runtime/first-decision.ts)、[RunService](../packages/agentloop/src/runtime/run-service.ts)、[执行循环](../packages/agentloop/src/runtime/agent-loop.ts) |
| P3 | 新请求不必复述原始目标，文件交付与来源选择分开。缺字段按选择定位，上传覆盖逐项修正，历史输入继续使用单一 inputMode。已有历史、附件、HIL 或来源边界时保留语义解析与受控查找 | [输出协议](../packages/agentloop/src/runtime/conversation-task-intent.ts)、[定点修正](../packages/agentloop/src/runtime/resolver-repair.ts)、[历史取证回归](../packages/agentloop/tests/resolver-input-conflicts.test.ts) |
| P4 | 执行中可直接更换业务能力和 Skill。复用既有工作变更、来源和授权准入、结果交接、事务提交。需要改图时保持 v2 编译，Recovery 已有的继续、提交图、询问和失败决定继续使用 | [变更实现](../packages/agentloop/src/planning/work-transition.ts)、[工作变更回归](../packages/agentloop/tests/work-transition.test.ts) |
| P5 | Multi Runtime 授权包装器转交默认候选投影，保留实时复核。Desktop 和 Multi Runtime 区分首次决策和独立解析。完成三端隔离候选包回归和真实模型合成验证 | [宿主入口](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts)、[宿主验收](../apps/agentloop-multi-runtime/tests/goal-execution-runtime.test.ts)、[真实模型脚本](../packages/agentloop/scripts/verify-first-decision-live.mjs) |

## 运行契约与取舍

* 首次决策复用现有 planning 请求和 Action 跟踪，purpose 为 first_decision。原文、时间、目录和正式用户约束仍由 Runtime 提供。会话语义事件仍提交一次。独立解析与工作图都没有新增前置分类模型。
* 首轮简化视图限于无历史、无上传、无目录、无已回答 HIL、非延续且原文符合目标字段长度的独立请求，规划器须能投影初始方法。工作流自带硬要求、扩展已有提案或新增上下文时仍以其准入条件为准。历史等请求仍有独立解析，尚未做到所有语义视图统一在执行循环中调度。
* 首次方法选择只承载聊天交付所需方法与取证方式。文件、时间和强制来源交给语义选择。这样文件清单只出现一份。首轮目录有某类候选时，必须明确选择该类 ID 或空数组。省略不再自动等于放弃全部候选。模型仍可能误解用户原文，不能据此承诺所有硬要求都已正确识别。
* 模型侧每个文件要给出 format。未指定时填写 null 和 kind，Runtime 编译为未限定编码。修正时必须用值覆盖，不能删除该决定。提交后的正式文件和历史事实维持既有形状。旧模型侧省略格式的未提交提案须修正，不推断旧文件编码。
* request_work_transition 的 select_skills 已退役，改为 select_methods，列出下一步完整的可选集合。强制来源从正式 executionBinding 核验。默认开放工作可换方法，固定应用和固定图的原绑定受到保护。授权和安装状态在提交前复核。已完成结果按实际授权、来源及范围交接。
* 未新建表、清库或改写旧 Run。未提交的首轮选择不当成已完成动作。历史控制调用保留审计读取，不重放为新命令。仍需在真实部署副本上核对在途升级和整组撤回，本次没有替换运行中的安装、重启服务或发布。

## 验收结果

内核执行 npm test，共 2,194 项，2,192 项通过，跳过 2 项沙箱网络检查。Chat Completions 和 Responses 均核对了实际 SDK 发往模拟 HTTP 服务的请求，覆盖 stable-prefix-v1 和 history-prefix-v1。首轮测试检查控制选项、能力枚举、无执行工具泄露、候选只提交一次、撤销非法选择、换能力后保留原结果。

隔离编译内核和 Local Runtime。Local、Desktop、Multi Runtime 源码类型检查通过。候选包定向测试分别通过 44、49、16 项，共 109 项。未以这些检查替代安装、重启或生产验收。

### 真实模型与合成输入

按 general-01 的模型配置选用 model-74da0574，使用 history-prefix-v1 和 auto_approve 隔离运行。没有读取业务 Run，没有用内部审阅模型。以下记录最终抽样，不能据此估算整体成功率或缓存收益。

| 样本 | 结果 | 模型请求数 | 输入 tokens | 输出 tokens |
| --- | --- | ---: | ---: | ---: |
| 自包含问答 | 输出 3，直接候选通过正式交付 | 1 | 7537 | 17 |
| 查询合成余额 | 首轮选 sample.balance，第二轮实际读取，输出 4279，调用数据源一次 | 3 | 34323 | 64 |
| 强制指定不存在的服务生成 DOCX | 保留 docx，唯一缺失项是 fixture_missing_service，按预期明确失败 | 1 | 7552 | 148 |
| CSV 整表合计 | all_tables，读取合成附件，正确输出 83 | 3 | 41270 | 243 |
| 多轮改版 | 绑定 prior_artifact，读取上轮已交付的 Markdown，生成 HTML。正式文件已登记、提交并可回读，3172 与 4263 两个数值均保留 | 6 | 138620 | 1185 |

验收过程中记录了三个偏差。首次余额查询经过独立方法选择，收缩后曾在执行阶段重新申请同一能力。最终将存在候选时的空选择变成显式决定，省去该次变更。指定服务的样本曾丢失格式，随后迁移文件格式字段及修正协议。HTML 样本最初只在文字答复之后登记一个文件，模型选中了 prior_result，且测试策略拒绝了部分文件操作。将夹具改为在上轮实际写入并正式交付文件，放行隔离目录内的查找和验收后再测通过。它没有证明仅有登记、未正式交付的旧文件也一定会被正确选择。

每个最终样本只代表该次输入。多轮 HTML 输入量显著，6 次请求报告缓存读入共 40,960 tokens。未核对视觉美观度，未将历史三个 Run 标成成功。没有对用户的真实数据、已安装应用或外部业务服务做重放测试。后续应优先核对多轮视图的重复发送、来源权限和首个有效动作，再评估是否扩大首轮简化范围。

### 复验入口

在仓库根目录，内核回归使用 `npm test --workspace packages/agentloop`。真实模型脚本需本机 Router 和已授权的测试模型，会产生模型调用费用。以下三个命令分别覆盖问答与方法、强制来源与附件、上轮正式文件转 HTML。

```sh
node packages/agentloop/scripts/verify-first-decision-live.mjs MODEL_KEY
node packages/agentloop/scripts/verify-first-decision-live.mjs MODEL_KEY --constraints
node packages/agentloop/scripts/verify-first-decision-live.mjs MODEL_KEY --followup
```
