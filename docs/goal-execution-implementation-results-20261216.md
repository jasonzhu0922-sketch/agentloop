# 目标约束执行：首阶段重构与验证记录

日期：2026-12-16。依据：[职责重划设计](plan-admission-execution-design-20261216.md)。状态：已完成首阶段源码候选、内核构建和本地打包，未安装候选、未重启服务、未发布、未改变默认编排策略。真实 Provider 请求及真实问数/MCP 业务验收均未执行。

## 1. 这次恢复的契约

普通任务在显式新策略下，可以从 resolver 直接进入当前工作，不要求模型先提交方法、capability 和来源 receipt 的组合。当前工作仍有真实 Plan/Step、正式目标和评估契约；实际工具派发继续经过原授权、应用前提、执行器、HIL 和 transport。局部方法可以在执行中选择，来源使用必须由精确 Action Result 支持。

首个需改变的边界在初始规划/Admission：将“当前工作合法”和“预选来源方法”合并后，模型反复修改尚未执行的草案。本候选给当前工作增加显式版本，保留来源与发布要求；没有捕获 PLAN_NOT_ADMITTED 后通用放行，也没有为问数或某个 MCP 在内核增加业务特例。

## 2. 已实现范围

| 变化 | 实际行为与边界 |
| --- | --- |
| 显式 `goalExecution` 配置 | `policy=goal-execution-v1`，要求隔离执行声明、正数 Round/规划调用/Step 预算、model assessment 和新 Run 的 planDraft/v2。不能与独立 progressivePlanning 配置混用；内部复用其原有持久预算和跨轮机制 |
| 确定性当前工作 | GoalExecutionPlanner 从正式开放目标、有效输入与必需 Skill 创建单叶工作；没有伪造模型 v2 草案。私有进程内标记经过宿主装饰仍保留，JSON/模型字段不能签发该标记 |
| 版本化绑定 | 原公共 StepExecutionBinding/v1 接口保留；PlanStep 的 RuntimeStepExecutionBinding 新增 v2 分支，明确 at_dispatch、intent 身份/版本、eligibleEvidenceProducers 和 unknown 副作用。旧空能力列表不被重解释 |
| Admission | 保留目标、来源身份、输入、图、强制能力、Skill、产物和评估契约检查。对新当前工作，不再要求模型先绑定一个来源生产方法；以宿主候选验证器检查可用性，不把候选当作已选择、已授权或已执行 |
| 动作绑定与来源证明 | 在原 Action metadata 写入实际工具、注册 ToolSource、声明效果或 unknown、当前 intent/Canonical revision。来源证明匹配成功 Action、工具名、toolCallId 和唯一 Result ID，不能靠同名调用、输出中的 sourceId 或旧 Plan 字段通过 |
| 结果与跨轮 | v2 输入绑定走原 Result repository 授权路径。已发布输入的权限和 payload hash 重新核对，再关联其真实生产步骤和 Action；复用来源证明不重跑原生产工具，精确正文和语义适用性仍单独校验 |
| 宿主恢复保护 | 新协议写入原 Run 快照/Canonical；不支持该策略的当前宿主拒接。绑定与 Run 协议、intent 不匹配时在 Step 启动前拒绝；旧 Run 继续原策略 |
| Local/Multi Runtime | 增加显式接入；Multi 的部署授权、Skill 刷新和工具插件继续执行。能力不存在时报告内核不支持，不能让旧内核忽略新选项而静默换路 |
| Data Agent | 新策略可经过实际 applicationPlanner 的场景绑定、分析规则、Query Memory 准备和业务验收；必要 data-analysis Skill 继续由应用声明。SQL 的程序前提留在原应用工具边界。旧安装包下默认路径不强制导入新类 |
| 仓库约定 | AGENTS.md 的职责描述已同步到按需规划与执行中选择局部方法；保留显式策略和旧 Run 默认不切换的限制 |

`eligibleEvidenceProducers` 只是宿主可核验的回执候选。真实调用失败、没有对应 Result、结果来自另一个工具或跨轮重复 toolCallId，均不能证明指定来源已使用。旧记录没有新动作绑定时不补造来源证明，不能为了补凭据重放历史工具。

## 3. 已运行的验证

| 验证 | 结果 | 能证明什么 |
| --- | --- | --- |
| 改前规划/绑定/执行上下文基础组 | 65/65 | 本轮起点的受影响路径基线 |
| 最终内核定向组 | 77/77，含 12 项新增当前工作/HTTP 编码测试 | 原 65 项保持通过；直接 MCP 无模型 Plan、失败来源/伪造来源拒绝、版本持久化、宿主拒接、局部结果跨轮、原 MCP 只执行一次 |
| Host/Local/代理消费组 | 30/30 | 实际部署工厂保留授权并进入新路径；旧 v1/v2 HIL/重开、Local 设置和双协议代理继续通过 |
| Data Agent 候选消费组 | 21/25，另 1 项为旧内核专用检查而跳过；改前为 20/23，三项失败名称相同 | 新增真实应用适配器测试通过，保留场景、规则、必需 Skill 与业务标准；旧结果消费仍有既存失败 |
| 上下文/结果/执行器较广组 | 改前、改后均 99/106，七项失败名称相同 | 未在此选定组观察到新增失败；不代表完整仓库回归通过 |
| 内核、Local Runtime、Desktop、Multi Runtime、Data Agent 候选类型检查 | 均通过 | 受影响源码与候选声明可被这些消费者使用；Data Agent 通过临时 paths 指向候选声明，没有修改其安装依赖 |
| Data Agent 已安装旧内核路径 | 默认路径 10/10、旧内核启用拒绝检查 1/1，新策略正向专项 1 项明确跳过；其原安装包类型检查通过 | 新应用适配器不会因无条件导入新类使旧默认路径失败；跳过不计为新功能验证 |
| 内核构建及本地候选包 | 通过 | 包含新协调器及声明；不是安装/启动或业务验收 |

失败明细、同名对照及计数见 [checks.json](../verification/goal-execution-20261216/checks.json)。原日志和初次测试 fixture 的失败也保留。较广组的七项失败集中在 Result 读取/发布与历史视图，Data Agent 的三项失败集中在既有图像产物/Result 交付消费；本轮没有放宽它们来取得绿灯。

基线通过本轮开始时受影响文件的逐字节快照及本地 loader 重放，不是干净 Git 提交；其余源码来自共享工作区。工作区原有大量改动，期间还有历史读取的 producerRunId 优化并行变化，本轮保留该变化，不归为本轮修复。此对照有明确覆盖边界，不构成整棵工作区或全部应用兼容证明。

### HTTP 双协议检查的准确含义

这里“双协议”指模型供应商的 **Chat Completions** 与 **Responses** 请求格式。四项新增检查覆盖两协议 × stable-prefix-v1/history-prefix-v1：拦截适配器实际准备发送的 HTTP body，核对 v2 当前工作内容、动态条件更新、静态前缀、history-prefix 尾部原生 system/developer 角色，以及配置字段不进入供应商参数。

这些请求在本地 fetch mock 中截获，没有访问真实供应商。HTTP 编码通过不证明供应商已收到、模型选择正确或问数业务成功；历史 planDraft/v1/v2 是另一组独立的规划兼容协议。

## 4. 候选身份与复查入口

- 内核候选：[zhujun-agentloop-0.1.0.tgz](../verification/goal-execution-20261216/package/zhujun-agentloop-0.1.0.tgz)。
- SHA-256：`73f7e58937413087f105ceb9efc08f094c35cfb1bb4011c1cb8ef80eecc6be0d`；大小 12532328 字节。
- 包身份：[package-identity.json](../verification/goal-execution-20261216/package-identity.json)。
- 受影响文件快照、最终源码身份及本轮差异位于 [验证目录](../verification/goal-execution-20261216/)；源码归属见 source-manifest.json，差异见 changes.patch。
- Data Agent 的源码改动在 `/Users/zhujun/coding/data-agent`；本地候选 loader 映射包入口进行验证，没有复制连接配置、安装包或改写应用设置。

包来自当前共享工作区的完整构建，包含本轮之外的既有源码改动，本轮归属以 changes.patch 为准。内核 tarball 不能独立代替配套应用适配器变更。启用前需同步构建受影响的宿主/应用，并确认隔离存储/队列与实际包身份。`executionIsolation` 是部署方声明，不是代码证明物理隔离，也没有验证任意旧二进制混跑。

## 5. 显式接入方式

在具备实际隔离条件的 Runtime 现有 RunService 配置中增加：

```ts
assessmentMode: "model",
goalExecution: {
  policy: "goal-execution-v1",
  executionIsolation: "exclusive-storage-v1",
  maxRounds: 4,
  maxPlanningCalls: 12,
  maxStepExecutions: 8,
},
```

上述额度只是候选示例。模型执行回合、局部修正和既有超时仍走原机制；本轮没有新增统一总 token 或墙钟时间硬上限。Local 的构造选项、Multi 的 runOptions、Data Agent 的 createDataAgent 选项可以显式传入此配置；未新增 UI 默认开关或自动环境变量。

自定义 Planner 需要明确声明 goalExecution/v1 与 progressivePlanning/v1 支持，不能只因能解析旧接口就默认为兼容。新策略不支持时主动拒绝启用；未启用时，旧安装包的默认路径仍可用。

## 6. 尚未完成的设计范围

后续进展：执行中按需规划、Skill 选择及相关负向回归已在 [第二阶段实施记录](goal-work-transitions-implementation-results-20261216.md) 中单独记录。以下清单保留首阶段交付时的边界。

1. 执行模型主动申请新的工作图/交接，以及在当前 Step 内动态增加任意可选 Skill 的完整协议尚未实现。现有显式 v2 Planner、宿主模板与 Recovery 保留；已验收的是当前工作、直接工具选择和宿主声明局部轮次后的交接，不能宣称按需规划全部完成。
2. 新策略对全部已有配置、历史 Run/Result 的跨策略消费、撤权与崩溃位置尚未做完整故障矩阵；缺失旧动作绑定的来源证明保持未知，不把历史成功补造成新证明。旧策略的原恢复路径与所列 v1/v2 重开测试继续保留。
3. 真实 Data Agent 的 SQL 准备→执行→独立答案核账、真实 MCP 上游调用、36 对真实模型/业务样本未执行。应用适配器测试和 mock 数据不能替代这些验收。
4. Desktop 新策略完整界面流程、Report/HR/PPT 等产物业务消费、混合版本实际部署、安装重启与生产收益均未验证。
5. 未启用 lifecycle-v1、未新增正文释放、未切换 Prompt 或编排默认值、未重新标记历史失败 Run、未提交或推送。

后续应先把执行中按需规划/Skill 选择做成同一受控工作转移，再补完整负向矩阵和真实业务成对验证。当前候选适合代码审查及隔离复验，不作为整体重构完成或业务验收通过的结论。
