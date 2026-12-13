# 无已准入 Plan 时的初始规划恢复

2026-12-06。状态：独立修复已实现、构建并打包，在隔离安装包的独立进程中验证了纠正、执行与杀进程重开。未替换现有应用安装包、未重启共享服务，未修改业务库、应用源码或 Skill。未重跑原业务 Run，也未调用真实模型供应商。

## 故障与边界

应用诊断记录的三个 Run 为 `4a600d76`、`f3109748`、`b413640b`，均没有持久化 Plan。第一个却进入已有计划的恢复协议，模型提出 revise_plan，先因缺 goal，再因缺 persisted current Plan 被拒。后两次确认重新执行同一固定 Planner，仍生成同一错误拓扑。**初始编译失败不是已有 Plan 的版本修订，用户确认也不能改变错误结构。** 约七分钟的间隔属于等待 HIL，不是单次模型请求耗时。

应用生成单叶而当前编译契约要求取证／交付依赖的错误，由应用独立修复；本次不改这套拓扑规则或业务路由。原应用记录见 `/Users/zhujun/coding/data-agent/docs/plan-topology-adaptation-fix-20261206.md`。

## 实现

1. **按当前 Round 是否已准入 Plan 分流。** `advanceRecovery` 在当前 Round 尚无 Plan 时，恢复原始规划事务、原授权上限、来源版本及固定时钟，经原 Planner、编译器与正式 Admission 继续。没有创建占位 Plan 或虚构 basePlanVersion；上一 Round 的历史 Plan 也不被当成新 Round 的修订对象。未解决的执行副作用继续阻止此入口重放。
2. **状态、工具 schema 与解析器一致。** 无 Plan 的恢复决策 schema 只表达 ask_user／fail，不提供 revise_plan、resume_step 或 planRevision。正常 Runtime 初始恢复直接分流，不需要先让恢复模型选一个不合法动作。直接调用恢复解析器也会先检查所属边界。有 Plan 的版本、替换、Result 与副作用恢复协议保持。
3. **把结构错误送回初始规划纠正者。** 新的通用 `InitialPlanning` 协调器只保存未准入候选及诊断到已有事件账本。`compilePlanDraft` 交付原草案、验证器诊断和 Host executionContexts；拓扑错误附加结构化 required roles／dependencies。纠正后的提案重新走正式编译／准入，成功后才创建版本 1 的 Plan。
4. **提供可选的 Host 纠正契约。** `Planner.plan` 保持；新增可选 identity 和 repair。成功的固定规划不增加模型阶段。Host 有 repair 时接收当前 TaskSpec 与 `InitialPlanningFailure`，自行修正它负责的草案；内核不会擅自把固定工作流交给另一模型重写。默认 ModelPlanner 的修正沿用原版本化候选、字段修正与规划预算。
5. **固定错误不再靠额外确认重跑。** 没有纠正入口的编译结构错误保存明确技术失败；相同决策依据、Planner 身份／版本、结构与诊断重复时终止无进展纠正。没有扩大原模型预算。真正的取消、权限错误、外部效果未知、可恢复请求失败与业务 HIL 仍走各自生命周期，不统一改成结构错误。
6. **重开不丢候选或权威。** 私有初始失败记录包含原草案／提案、诊断、Host contexts、决策摘要及显式 Planner 版本。相同依据和版本从 repair 继续；版本或依据变化时重新生成。不把私有候选发到公开事件。已有历史数据无需表迁移，也不改写旧 Run。

主要文件：`packages/agentloop/src/planning/initial-planning.ts`、`planner.ts`、`contracts.ts`、`runtime/run-service.ts`、`planning-recovery-repository.ts`、`recovery-planning.ts`、`runtime-event-query-service.ts`、`internal-runtime-markup.ts` 及公共类型导出。

## Host API 与兼容说明

`Planner.identity` 是可选的 `{id, version, kind: deterministic | model}`；Host 在算法或相关配置改变时更新 version。`Planner.repair(task, failure, signal, emit)` 也是可选的，返回普通初始 PlanProposal。它不是恢复决策工具，不能返回 revise_plan 或版本修订。`InitialPlanningFailure` 为新增可选接口关联类型，已公开导出。

没有 identity 的旧 Planner 成功路径继续工作。只有显式且未变化的 Host 版本才能跨重开直接复用 Host 私有草案；不能猜测任意闭包或外部配置版本。无纠正能力时失败是技术失败，不会暗中增加一轮模型规划。此前将 revise_plan 交给不带 currentPlan 的恢复解析器的用法不再接受；这种用法本来就无法执行，调用方应走初始规划，已有计划修订仍传真实 currentPlan。相关旧解析测试已改用真实准入得到的 Plan，保留原断言。

动态候选留在 Runtime 区块与事件账本，规则仍由结构化 Prompt 分段构造。两协议实际 HTTP 请求已核对：相同无 Plan 状态下动作身份变化不改变静态规则与工具 schema；history-prefix 的当前 Runtime 状态仍位于原生高优先级尾部。没有切换默认布局或以缓存为由冻结旧状态。

## 验证

| 验证 | 结果与实质覆盖 |
| --- | --- |
| 新增初始边界专项 | 9/9：无 corrector 一次技术失败；相同错误无进展终止；初始编译纠正；未准入返回提案纠正；真实进程杀死后无 Plan 重开至 completed；拓扑诊断与目标保留；Host 版本改变后重生成；两个协议最终请求的合法动作与前缀 |
| 初始路径与已有 Action／Round 专项 | 40/40；包含版本、重复 Step 纠正、Result handoff／owner 隔离、Round 持久化及中断恢复。该组是在最后一项当前 Round 分流调整后运行 |
| 更广的规划／读取／恢复／Prompt 专项 | 167 项中 165 通过；2 项依赖不存在的 custom-skills 测试包目录，修改前对照同样失败 |
| 额外 Action／Round／Goal 组合 | 89 项中 78 通过；11 项修改前对照同样失败，主要是已有评估与完成状态断言。与前组共享用例，不相加作覆盖总数 |
| Runtime／Local／Desktop | 63/63；实际代理往返、配置重开与会话契约 |
| 类型检查 | Kernel build、Runtime／Local／Desktop、Data／Report／HR 候选类型检查全部通过 |
| Data Agent 最终安装包消费 | 49/50：固定规划、技术替换与 Result 继承等通过；真实合成工具用例仍在 Python worker 回执处失败，修改前内核对照也失败，不算通过 |
| Report／HR 最终安装包消费 | Report 7/7，含真实 HTTP Run、交付、HIL、幂等及 SQLite 重开；HR 5/5 样例与预算契约。均不等于真实业务／供应商验收 |

新增 Runtime 回归使用真实 RunService、SQLite、编译器、准入与独立子进程；模型响应为合成固定响应。进程在初始编译失败已持久化、纠正尚未完成时被 SIGKILL，数据库 Plan 数量仍为 0；新进程从初始恢复入口继续，固定生成器调用数为 0、corrector 为 1，随后生成唯一 Plan v1 并执行完成。原目标、原期间表达、Host scope、工具授权和执行绑定均有断言。不是只验证拒绝信息更清楚。

本次余下 13 个失败实例均在任务前快照对照复现（其中两个相同标题的用例有不同 humanPause 参数）。没有宣称全套绿色。Data Agent 的 worker 失败也单独保存了修改前对照；不能将应用记录的先前通过与本合并候选的失败混为一份验收结论。

证据目录：`verification/initial-planning-boundary-20261206/`。重点为 `initial-path.log`、`initial-and-actions.log`、`focused.log`、`actions-rounds.log`、`failure-comparison.json`、`data-control.log`、各消费者日志。`failure-comparison.json` 的控制组是本次开始时的七个产品文件快照，周边并行改动保持当前状态，不是历史生产 A/B。

## 安装包与进程加载

最终 npm 包：`/private/tmp/initial-boundary-distribution/zhujun-agentloop-0.1.0.tgz`。

- 包 SHA256：`414355fb6ea9be6c6da8657e6d82825d90afb45ad19e5d771e029cb85299d169`。
- 源码集合 SHA256：`a56490b739e886f3cf1624a49c578cc60dc67afb341dd9f33c1034293920c8c5`。
- dist 集合 SHA256：`ec7768043522575a0115a70eef5f5ed8eea5efd981dc3daa548dc41109dd7317`。
- 工作区 HEAD：`272e610141fd58f7bd00b16df3d445e2ac3bc75b`，含既有／并行修改，HEAD 单独不代表本包身份。

包已解包安装到隔离的 `node_modules/@zhujun/agentloop`，链接既有依赖；不是干净环境的依赖安装测试。逐文件核对安装 dist 与本次构建为零差异。独立进程从该安装路径导入，记录了模块路径、入口 SHA 与 PID，并完成 **2/2** 贯通流程（直接纠正、SIGKILL 后恢复）。这验证了包内实现实际加载和执行，没有用健康检查替代。

精确文件、包和安装信息在 `candidate-manifest.json`，进程证据在 `installed-process.log`，任务内产品增量在 `implementation.patch`。现有 Data Agent 8810、Multi Runtime、Desktop 等共享进程没有切换到本包；其线上加载和原业务 Run 验收仍未完成，后续切换不得沿用先前安装记录作证明。

交付核对时发现另一任务在包冻结后修改了 `src/skills/skill-input-schema.ts`，没有覆盖该修改。后续工作区变动另记在 manifest 的 laterWorkspaceChanges。源码集合哈希是当时工作区的记录，未保存完整源码归档，不能仅凭它复现构建；可复验交付是上述实际测试过的 npm 包与安装 dist。本文验证不能直接移用于继续变化的工作区。
