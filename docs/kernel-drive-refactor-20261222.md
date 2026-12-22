# AgentLoop 内核驱动重构实施记录

本次以当前源码核对 [47 项审计](kernel-drive-audit-20261222.md)，完成运行推进、恢复等待、任务继承、规划修正、结果提交与交付投影的源码重构。逐项结论见 [处置清单](kernel-drive-refactor-disposition-20261222.md)，验证明细见 [验证记录](verification/kernel-drive-refactor-20261222/README.md)。

比较基线为 `243b1d82`。改动保留在当前工作区，未部署、重启服务、推送或操作业务数据。按用户最新要求，本轮排除 data-agent；它后续独立适配。

## 驱动与正式拥有者

```mermaid
flowchart TD
  I[首次请求 / 用户纠正 / HIL 回答 / 重开 / Recovery] --> F[各入口接收并提交自己的正式事实]
  F --> C[读取当前 CanonicalRunState 与 Plan]
  C --> W{尚未完成的工作}
  W -->|普通工作| P[Runtime 建立当前工作]
  W -->|未决方法或依赖| M[方法选择 / 必要工作图]
  M --> A[Admission 核验当前来源、权限与契约]
  P --> A
  A --> B[准备绑定输入与方法]
  B --> X[Execution 选择局部动作]
  X --> R[Action / Result 正式提交]
  R --> D[当前决策视图]
  D -->|继续| X
  D -->|前提失效| O[返回对应决定拥有者]
  O --> F
  D -->|候选交付| Q[应用检查与 Runtime 独立核验]
  Q --> S[Step 结果与 Canonical 发布原子提交]
  S --> W
  W -->|全部正式目标满足| T[TerminalCommitter 原子完成]
  T --> E[统一完成事件、会话关系及通知]
```

没有增加总控模型、状态机或进度账本。统一的是已存在拥有者的提交和重入路径，不要求所有入口携带同样的输入。

| 正式事实 | 拥有者与边界 |
|---|---|
| 有效用户目标、约束、输入和目标实例 | Resolver 在变化范围内解释；Runtime 绑定并提交 CanonicalRunState。mode 是行动需求的投影，不能取代目标或证据需求 |
| 当前工作与依赖 | 普通工作由 Runtime 建立；真实方法、组合与依赖由对应规划决定。PlanRepository 保存定义、版本与 Step 状态 |
| 当前授权、来源、版本 | grant、Admission、来源仓库及执行器在实际使用时重验；推荐或 schema 不授予权限 |
| 操作及其真实效果 | Action/Result 与执行回执；已经提交的操作不能因后续交接失败重做 |
| 恢复边界与已准入决定 | 现有 recovery Action、恢复状态和决定记录；等待原因的词汇不决定是否失权 |
| 用户问题与答案 | HumanLoopRepository；请求、等待和回答对应的状态转换分别在同一事务内提交 |
| 工作产物视图 | 从当前正式生产、版本和选择回执派生；文件存在、登记、选择、验收与发布分别检查 |
| 执行定稿与审阅 | Execution 定稿；advisory 只提供建议。应用显式检查保留独立约束 |
| 完成与交付 | TerminalCommitter 对照当前目标、已接纳认领和文件回执提交；RunService 统一投影完成事件 |

## 提交和重入

- `applyRecoveryDecision` 统一手动、自动恢复决定的应用；重开消费已准入的 `ready_to_resume`，不重问规划模型。
- `handleExecutionBoundary` 统一初跑、续办和换图后的失败处理，区分流中断、已提交结果交接、HIL、局部修正与真实失权。迟到的异常不能覆盖终态。
- Recovery Action 只能在 Run、Plan、Step、kind、原因与 Gap 身份吻合时复用。自动内部修正同样有耐久恢复状态。
- Recovery 缺信息使用表单，不将缺日期等请求变成 approval/confirm。HIL 创建、等待及事件，以及答案与准入后继，分别作为原子转换。
- Step 完成的 Plan 更新、已发布 Result 和 Canonical 发布证据共享现有数据库事务。工具效果在此之前提交，事务失败不回放工具。
- 普通完成与带限制完成共用终态事务和投影。没有在 TerminalCommitter 外再包长事务，避免回滚提交前刚到达的用户输入。
- 下一轮已提交后，规划租约竞争失败的调用退出；新持有者继续推进。只有实际持有者发布启动事件。

外部插件通知没有新建 outbox；本次统一调用位置，不承诺跨进程崩溃时外部通知恰好一次。正式完成事件与交付记录仍是耐久依据。

## 语义、输入和修正

`requestQuote` 把“用户要这个文件”与文件格式分开。新或变化的文件义务需要 Resolver 选择真实用户请求引用；purpose 可以自然表述业务目的。Runtime 核验引用来源，不从文件扩展名推导义务，也不在下游再解释引用语义。未指定的格式作为推荐保留。

明确接受历史文件提议时，Resolver 同时给当前用户的 `requestQuote` 和所选历史目标正式 Result 中的 `acceptedOfferQuote`。Runtime 核验两项来源；历史候选、截断摘要或未被接受的建议不能单独建立强制格式。已经正式绑定、未变化的目标直接继承。

用户纠正按目标合同差异、实际输入消费者、显式时间范围、强制方法消费者及依赖计算失效集合。直接 API 的首次纠正也从既有目标语义和 Plan 消费绑定建立同一正式帧，不把可用目录当成选中输入；缺少完整文件清单时要求 Resolver 显式给出，不用聊天目标兜底。Run 输入控制可显式替换 requiredCapabilityReferences；省略表示沿用，空列表表示用户撤掉强制方法。方法引用按当轮用户原话和已确认选择核验，Runtime 重算工具来源绑定；方法变化不重写业务目标或证据需求。未受影响的待办 Step 保留身份，已验收目标保留成果；真正的全局目标或约束变更仍扩大失效范围。CanonicalStepProgress 中既有的验收契约 digest 证明保留关系，失效消费者清除该绑定。Admission、Assessment 和终态复用同一契约核验，不因无关消息让全部契约失效。

只有相同仍在运行的 Step 恢复自己的原生交换；新 Step 不接收所有退役叶的 transcript。它通过正式 Result 输入读取自己的材料。`bindSingleConsumerInputs` 是唯一的单消费者分配规则：用户已选输入直接绑定；上一轮只有一个正式 Result 且支持当前目标时可唯一交接；多个未分配 Result 留作规划候选，不隐式全部消费。

## 规划与执行收敛

- 删除按画像、未选数据能力或交付载体强制建立 fact→produce 拓扑的逻辑。
- 交付底线按当前 Step 的 targetIds 派生；有后继的文件生产者仍承担文件验收，无交付目标的准备叶不会获得终态义务。
- 推荐只排序，不否决已授权、依赖可满足的 Skill；实际绑定不会从候选数量产生。
- 删除重复能力恢复目录及扩池流程；当前授权能力从原有工具声明投影。错误来源 ID 不再按 Skill 名称静默移除。
- 必须执行的检查由结构化 `checksRequired` 及用户/应用依据表达，删除质量、导航或增强项词表对检查强度的裁决。
- 用户纠正后的 Admission 修正复用 `InitialPlanning`，返回原决定的候选和字段诊断，不重新启动完整规划。方法、图和 Run 总预算仍限制各自拥有的成本，不增加默认次数。
- 删除“读过此路径就将 create 改 overwrite”。流式与普通调用均保留提交的写入模式。
- FailureGuard 预判不推进熔断状态；真实观察推进一次。自动验收复用 `recordOutcome`，和普通工具共享结果、配对、域更新及事件路径。
- 不同停滞事实仍分别识别，统一进入当前工作审查；有交付快照才审候选，否则把正式边界交给 Recovery，不能以诊断快照冒充成果。

## 交付与应用边界

最终正文以已接纳目标认领和发布身份组织。相同正文、包含关系及末叶位置不决定目标是否已交付。独立同文交付保留各自身份；展示层的链接整理发生在交付认领之后。

自动登记检查当前选择、版本和成功生产回执。无关失败、历史登记失败或旧版本观察不否决有效当前版本；未明确选择的多个当前候选也不能取最后一个登记。工具候选只接受公开 `artifactRef`，不再接受内部访问 ID。

进展比较共享 `roundProgressKey`，忽略 Runtime 回执地址变化，保留业务数据、来源、真实覆盖与有效结果的差异。不删除业务字段中恰好叫 resultId 的值。

删除内核 `empty_result` 换图、`selectEmptyDelivery`、Skill `emptyResult` 回调和仅为该回调设置的执行后控制入口。Report Agent 空业务回执仍是业务事实；文件义务保持不变。用户明确要空表时仍须交付空表；方法无法生成时报告缺口，不能自行把文件要求变成聊天完成。

云端 Router 继续拥有浏览器新任务的默认工具策略；Host 消费可信 dispatch 的布尔值，不再覆盖为 true。Local/ Desktop 保留各自入口默认值，实际执行仍经过 grant 与执行器检查。

## 迁移

| 触及的当前契约 | 当前生产者与消费者处理 |
|---|---|
| Resolver 文件提案 | 默认 Resolver 使用同源 schema；首次控制、普通解析和 Run 输入纠正统一核验 requestQuote；Run 输入可替换强制方法列表且不重复声明既定输入；接受历史提议核验 acceptedOfferQuote。迁移内核、Local、Desktop、Multi 的模拟生产者 |
| 检查强度 | v2 resultRequirements 可表达 checksRequired；编译、准入与验收消费同一依据，不保留词法强度入口 |
| 文件候选公开引用 | 登记回执生产 artifactRef，候选提交消费它；内部 artifact ID 继续用于独立读取 API，不作为候选引用别名 |
| 能力恢复目录 | 删除 TaskSpec.capabilityRecovery 和二次扩池；当前 availableSkills / availableCapabilities 视图继续来自现有声明 |
| 空结果应用钩子 | 删除当前回调及内核换图入口，同步移除 report-agent 注册；应用原始空/失败/部分成功回执保持可读 |
| 保留验收契约 | 不增加持久化字段；复用 Canonical Step 已有 digest，按实际 Step 核验，不能借用相同 digest 的另一个 Step |
| 存储与历史 | 没有执行破坏性迁移或重放历史动作。退役协议在统一入口显式拒绝执行；原 Action、Result、候选及失败证据继续保留读取 |

无旧/新提案双轨、旧字段别名、双读双写或宿主探测回退。未触及的 transport、历史检查、权限、来源和 Prefix Cache 能力没有随清理删除。

## 验证与限制

最终结果、命令和样本边界记录在 [验证目录](verification/kernel-drive-refactor-20261222/README.md)。源码回归、隔离候选包、真实模型合成任务与应用业务验收分开记录。

尚未进行生产数据库多进程故障压测、真实业务系统验收、安装重启及部署。SQLite 故障注入与重开不替代实际部署的 SQL/Redis 拓扑验证。原失败业务 Run 未重放。data-agent 明确不在本轮适配及验收范围。
