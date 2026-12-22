# 任务语义继承的代码梳理与验证

## 改动前的责任链与目标结构

原 Run 8ffeda78 的正式交付要求与工作描述矛盾。首个候选前已有 SVG 登记，文档没有写入。按当时回执重建的产物视图能识别未绑定目标，不能证明供应商收到的完整请求或模型的理解。原始用户仅要求规划路线，不能以该 Run 的两份文件作为正确需求。独立双文件测试须明确要求两份文件。

| 生产者 → 消费方 | 现有表达与风险 | 目标结构和保留项 |
| --- | --- | --- |
| RunService / Resolver → understandTask | 将自足目标与用户短句拼接。纠正或历史指代可被重复解释 | 有效目标用于任务理解，用户原文、有效纠正、明确约束和选择继续保存在用户权威视图。正式交付由 taskIntent 绑定 |
| GoalExecutionPlanner / ModelPlanner → Admission | 普通工作用 effectiveGoal，工作图用最新原文，直接回答还可能拼接历史描述 | 共用正式业务目标，局部目的与职责 ID 分离。保留原文、局部依赖和输入选择 |
| 工作图与 Recovery → planDraft/v2 | 同一草案的 objective 可重复解释整个交付 | 共用局部目的定义，方法修正保留当前责任。Recovery 的 deliveryScope、已接受交付、旧尝试和新输入分别取自正式状态 |
| Execution → 候选 | 当前视图列出未绑定 ID，缺少文件、待登记与待选择只有候选失败后才区分 | 复用同一份文件缺口判断，在首次决策前可见。保留独立授权、真实回执和候选选择，禁止按格式替模型选文件 |
| 候选 → 发布 → 宿主 | 选择、核验与发布各有边界 | 复用原有交付协议和当前版本核验。Local Runtime、Desktop、Multi Runtime 与 data-agent 继续使用同一内核，检查编译和实际消费路径 |

## 已落地的边界

1. [正式业务目标](../packages/agentloop/src/runtime/canonical-run-state.ts)以当前意图的 `turnResolution.effectiveGoal` 为准，直接入口使用正式用户输入。原话、纠正、HIL 和要求的显式或推断依据继续可核对。任务理解不再把原话拼回自足目标。原文仍用于有效性、来源和权限核验。
2. [普通工作](../packages/agentloop/src/planning/goal-execution.ts)、[直接回答和工作图编译](../packages/agentloop/src/planning/planner.ts)与[准入](../packages/agentloop/src/planning/admission.ts)使用同一业务目标。普通工作和直接回答按现有 `canonicalDeliveryPlanScope` 选择当前未完成的范围。可选方法视图保留数量。工作图与恢复共用 [v2 草案](../packages/agentloop/src/planning/plan-draft.ts)，局部目的、依赖和分工仍由规划方决定。每项阻塞性交付标准从当前目标取得对话或文件形式，文件实例继续按准入绑定。
3. [执行视图](../packages/agentloop/src/runtime/current-decision-view.ts)仅在有登记能力时，按准入文件实例投影 `currentGap.fileWork`。它与[候选核验](../packages/agentloop/src/runtime/candidate-deliveries.ts)复用正式选择、文件版本与登记回执。可能需要查找或生成、检查已有文件后登记、登记已选版本、选择已登记版本。选择仅表示存在可选项，多个相同格式的目标仍须验证独立实例。缺少登记能力时保留目标与缺项，不授予能力。该视图不决定用户意图，不新增工具、持久化字段、审阅或发布路径。
4. **宿主可观察的语义变化**。外部 Planner 仍可提交 `PlanProposal.goal` 供提案检查。新准入的 `ExecutionPlan.goal` 取正式目标。依赖自定义提案标题的宿主应使用独立展示字段或局部工作目的。旧 Plan 不改写。工具参数、Run 状态、历史登记与下载协议不变。当前仓库及相邻 data-agent 未发现依赖旧目标覆盖语义的消费方，其他外部宿主未验证。

## 验证记录

日志位于 [verification/task-semantic-inheritance-20261221](../verification/task-semantic-inheritance-20261221/)。工作区含其他同期改动。测试结果覆盖组合源码。

- 本地只读重建原 Run 产物部分。事件 211 后两项均缺文件。事件 237、251 后文档待生成，图片待登记。事件 277 后仅剩 `output-1 / locate_or_produce_file`，验收准备仍为 false。未重放动作、补历史登记或更改原 Run。
- [双文件回归](../packages/agentloop/tests/goal-artifact-registration.test.ts)明确要求两份文件。正常路径 5 轮、1 次提交、0 次拒绝。提前提交路径 6 轮、2 次提交、1 次拒绝。两条路径均仅登记两次，两个目标均 accepted。另测续问的工作图与重规划、宿主提案、混合交付与撤权、同格式多目标、重开、Chat 和 Responses 最终发送体。
- 内核源码全量回归 2,906 通过、8 跳过、0 失败，见 kernel-verified.log。首轮新增用例缺必需来源绑定，补齐后通过。另一次并发回归中 Responses 流式测试达到 120 毫秒总时限。该项单独复测通过，最终全量按 5 个并发进程重跑，未修改超时或断言。
- 隔离编译内核，Desktop、Local Runtime、Multi Runtime 与 data-agent 生产源码类型检查通过。前三项应用消费测试 23 项、data-agent 12 项通过，覆盖普通工作与按需规划、登记归档与读取、宿主重开、应用结果范围。未安装、重启或部署。

### 真实模型抽样

使用 DeepSeek-V4-flash-GC 和虚构观测工具。隔离目录、模拟数据、无业务 Skill。抽样后进一步统一了未完成目标范围与记忆召回的目标读取，最终源码另跑内核和消费方回归。数据来自 synthetic.log 中记录的模型请求。

| 请求 | 正式结果 | 候选提交 / 拒绝 | 模型请求数 | 输入 / 输出 Token |
| --- | --- | --- | --- | --- |
| 仅询问数量 | 对话返回 17，无文件 | 1 / 0 | 5 | 57,773 / 206 |
| 明确要求 Markdown 和 SVG 各一份 | 两个登记文件均可读回，正文及 SVG 文本都含 17，SVG 可解析 | 2 / 0 | 14 | 291,904 / 3,126 |

第二例两次候选均获接受，期间有额外规划。两例分别重复取数至 2 次和 3 次。没有证据证明总体调用次数或成本已降低。原出行问题及本地 Skill 未发给外部供应商，未验收真实地图业务。

## 仍需区分的情况

结构化契约能锁定目标所有权与完成条件，不能证明任意自然语言概括完全等价。Resolver 仍需正确解释用户语义，已有字段修正、工作变更和恢复各按原触发条件执行。本次没有新增一个能识别任意冲突并自动退回 Resolver 的流程。保留应用授权和核验，不能因报告矛盾而把缺失的交付标为已完成。

