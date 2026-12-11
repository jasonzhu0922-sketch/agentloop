# GoalPlan 多轮渐进准入实现与验证

日期：2026-12-10。依据：[多轮 Plan 方案](provisional-plan-admission-iterative-optimization-plan-20261210.md)。状态：核心执行闭环已实现；默认仍为 `strict-v1`，尚未在运行中的应用启用、安装、重启或部署。不能将本记录视为整份方案及所有应用已验收。

## 1. 这次解决的边界

原有 prerequisite Round 只允许资料获取，不能表达“先产出局部草稿或试算，观察后再决定最终方案”。之前 Planner 的形态检查、归一化、Draft 编译和 Admission 都可能在执行前拒绝这种合法的局部工作。

新增 Runtime 显式选择的 `progressive-v1`，使用版本化 `agentloop.roundScope/v2` / `exploration`。当前步骤可以是 `produce`，只需覆盖其真实可执行、可评估的局部工作；`supportsTargetIds` 表示支持的开放目标，`targetIds: []` 表示不拥有最终交付。支持目标可以只是开放目标的一个子集，所有其他未排程目标仍保存为规划义务。

没有裁剪非法子图，也没有捕获所有 `PLAN_NOT_ADMITTED` 后降级。依赖、输入、工具与 Skill、来源、授权、证据生产和评估契约继续按已有准入规则校验。没有可用的最终文件生产能力时，不得用探索掩盖已知不可达的文件目标。缺失覆盖和重复拥有分别报告结构化 `TARGET_NOT_SCHEDULED` / `TARGET_OWNERSHIP_CONFLICT`。已知用户必需 Skill 不可用仍拒绝；可用但属于后续最终步骤的 Skill 可以延后绑定，最终准入仍必须执行该要求。

## 2. 权威与持久化

- Canonical State 新增可选 `planningState`，拥有策略、固定 Run 总上限、规划义务和当前准入版本。模型只能提交提案，不能设置正式 admission 或关闭义务。
- Plan 新增可选 `admission`：`final | provisional`、规划状态版本、允许执行的叶步骤和义务引用。执行前核对 Plan 与当前 Canonical admission，拒绝缺失、过时或扩大的范围。
- 首期义务类型为 `target_not_scheduled`，按 intent/目标版本保存。当前观察问题、真正支持的目标、生产者、完成/继续/停止边界跟随当前已准入轮次更新。历史保留于既有 Canonical revisions 和 Round snapshots。
- 新建 final Plan 实际排程该目标后才能解决未排程义务；Result 发布、ID/hash 变化和模型自报解决均不能关闭它。用户正式纠正由新 intent revision 使旧义务 superseded，新版目标重新生成义务。
- progressive Plan 在现有 `plan_round_scopes` 行中使用独立版本 envelope，同时保存 scope 和 admission；没有 scope 的普通 final Plan 也完整保存 admission。strict/旧 scope 保持原始 JSON 写法，无数据库 schema 迁移。
- Round Result 保存 admission 与规划状态审计快照；Host Plan 查询和 Multi Runtime Round DTO 增加可选准入信息。

## 3. 执行、评估与最终交付

首轮局部步骤继续通过原有执行、独立评估和 Step Result 发布路径。Runtime 增加局部完成与 `round_progress` 条件：新观察或可复用工作产物必须能影响后续决策，改写正文、更换身份或重复等价草稿本身不能证明进展。新策略要求显式 `assessmentMode: "model"`，拒绝自动批准模式。现有结果与回执指纹继续提供精确重复检测；语义进展依赖独立评估，不能声称已获得确定性的语义等价证明。

执行视图和评估视图明确区分局部承诺与最终要求。provisional Step 即使返回指向最终目标的满足结论，也不能接受该目标。Canonical terminal-ready、Round progress 和 TerminalCommitter 都检查准入边界；事务提交时再次检查，不允许在同一 Plan 的 repair 中翻转 provisional/final。

下一轮通过已有受控 Result 绑定/准备与 `read_result` 机制复用已评估结果。新 Plan 经完整适用范围准入为 final，最终执行、评估、目标接受和终端提交分别发生；没有将旧中间 Result 的 approved 标志升级成最终交付。

## 4. 预算、恢复与协议兼容

总轮次使用 Run 固定 `maxRounds`；真实规划模型调用在既有 Action dispatch 事务中计数，包含规划阶段的意图解析、提案和修复请求；一次 dispatch 即消耗一次额度，供应商失败不会退还。确定性规划和自定义 Planner 没有真实模型请求时不伪造调用消耗。

`maxStepExecutions` 统计所有 Run Plan 中首次启动的持久 Step，包括后来被替换或退休的 Step；恢复同一个 running Step不重复计入。它不等同于所有执行模型轮次或 Tool 调用的总数，单 Step 内仍受既有轮次、请求容量、取消及超时约束。没有宣称 Token/总墙钟时间硬上限。既有下一轮追加规划额度不能越过新的真实 Action 总调用上限。

初始 Canonical 尚未建立时，planning recovery context 保存原始配置快照；其后以 Canonical 为权威。重开校验协议、状态和预算，不用新宿主配置给旧 Run 自动开启策略。预算变更、协议/状态不配对、过时 admission 均拒绝。Step 启动、总执行额度占用及 Canonical start 在同一事务中提交，回滚不留下部分启动状态。

新字段可选，旧 Run 无字段仍走原路径，旧 prerequisite/scoped delivery 不受新策略替换。没有修改 prompt layout 默认值，也没有启用正文释放策略。规划状态、准入和局部范围均在 Runtime 动态上下文中；未将身份、版本或义务放到固定前缀前面。

首期没有为共享执行队列上的旧宿主实现完整远端准入能力协商，因此启用配置要求部署方明确声明 `executionIsolation: "exclusive-storage-v1"`。这是隔离部署的前提声明，不是代码自动证明旧宿主已隔离。当前应用没有接入该开关；不能将 progressive Run 交给旧宿主继续。

## 5. 启用方式与回退

仅在已隔离的嵌入式 Runtime 中显式配置，例如：

```ts
new RunService({
  // database、skills、modelFactory 等既有配置
  assessmentMode: "model",
  progressivePlanning: {
    policy: "progressive-v1",
    executionIsolation: "exclusive-storage-v1",
    maxRounds: 4,
    maxPlanningCalls: 12,
    maxStepExecutions: 8,
  },
});
```

示例额度不是新默认值。自定义 Planner 还必须显式声明 `progressivePlanning: "v1"`，表明能处理当前协议。默认 ModelPlanner 已支持。

去掉选项后新 Run 回到 strict；已有 progressive Run 的协议和预算不能被删除或改成 strict，须保留支持该协议及相同配置的隔离宿主处理或受控停止。没有迁移或删除历史结果。

## 6. 实际验证

证据目录：[progressive-plan-20261210](../packages/agentloop/verification/progressive-plan-20261210/validation-summary.json)。源码测试、候选包检查、真实模型与应用业务验收分别记录。

| 验证 | 结果与边界 |
| --- | --- |
| 新增 progressive-plan 测试 | 20/20，通过草稿/试算而非仅 research 场景、Planner 预检查、Draft v1/v2、两轮 Result 复用、目标不提前接受、普通回复、总预算停止、重开、并发额度、损坏/过时元数据、原地提升拒绝、用户纠正和启动回滚 |
| 相关内核回归 | 160/160；涵盖 Canonical、Round、初始准入、Result 读取/恢复、保留步骤、扩展、统一上下文、stable/history prefix |
| 消费路径回归 | 36/36；Local 模型配置持久化及重开、两种协议、Prefix 代理新旧协商、真实 Report 模块及发布宿主配置。首次受限沙箱因 localhost/嵌套 sandbox 失败，允许对应测试能力后通过 |
| 候选构建/类型检查 | kernel、Local、Multi Runtime、Desktop 通过；Data Agent 和 Report Agent 通过临时 tsconfig 将 `@zhujun/agentloop` 指向候选 dist 类型进行无输出检查，没有替换其安装包 |
| 全量 unit | 676 项，660 通过、16 失败；16 个失败测试名均在未修改 HEAD 的同组测试中复现 |
| 全量 kernel | 1324 项，1271 通过、51 失败、2 跳过；51 个失败测试名均在 HEAD 快照及补齐连接器后的对应测试中复现。HEAD 快照未包含所有工作区资产，不能比较两边总通过率或声称全部失败原因逐项相同 |

全量回归没有全部通过，未将上述结果描述成整体兼容通过。具体失败名称与对照范围见 validation-summary.json。

### 真实 DeepSeek 样本

执行前从 Report Agent 当前配置核对：本地 key `deepseek-v4-flash` 对应 provider ID `deepseek-v4.1-flash`，provider 类型 Alibaba；配置与凭据没有复制进交付记录。仅用隔离 SQLite、测试 Skill 和给定数值 A=17、B=29、C=5，没有连接真实业务数据库或修改运行应用。

最终样本使用真实会话解析、ModelPlanner、执行模型和独立模型评估。测试扩展声明首轮试算边界，模型仍须自行生成合法提案。相同首轮提案在 strict 下拒绝，在 progressive 下执行。约 32.1 秒，10 次模型调用；这是单个样本，未声称效率提升或稳定成功率。

1. Round 1：`provisional`；计算 S1=46、S2=34，发布经过评估的 Step Result。对应 Canonical revision 的最终目标仍为 `open`，义务为 `open`。
2. Round 2：新 Plan、`final`；前轮 Result 经 Runtime 输入与评估准备路径提供，完成 S2 的选择、理由及差值 12。无需再用模型工具重复读取已完整准备的小 Result。
3. Round 2 对应 Canonical revision 目标为 `accepted`，未排程义务引用新的 Plan 后为 `resolved`，Run 为 `completed`。

[成功记录](../packages/agentloop/verification/progressive-plan-20261210/06-local-boundary-success.json) 与 [Canonical/受控 Result 准备审计](../packages/agentloop/verification/progressive-plan-20261210/live-canonical-audit.json) 已保留。

前面所有样本同时保留：测试脚本配置冲突、受限网络、会话选择直接回复、直接执行入口缺少正式目标，以及已执行试算但独立评估引用不完整的样本。最后一种保持 `assessment.incomplete`，没有当成成功或改写成 completed。补充局部执行和评估边界后才复测成功，未通过放宽证据引用校验获得成功。

## 7. 尚未完成的方案范围

- 尚未将 method_requires_observation / final_realization_pending 实现为独立义务状态；首期保留未排程义务及其观察契约，未声称完整覆盖设计示意模型。
- 语义无进展目前由独立局部评估、既有精确重复指纹和 Run 总额度共同限制；复杂多轮方法排除、观察分类和收敛质量尚无真实业务统计。
- 新协议没有逐一进行所有崩溃注入点及旧远端宿主的混合部署实测；已有读取/恢复/撤权回归通过不等同于该完整矩阵验收。
- Report、HR、Data Agent 的真实业务输入、文件生产、外部服务权限及部署后消费流程尚未在此功能下验收。真实模型成功算例不能替代这些流程。
- 没有安装候选包、重启应用、启用配置或调整默认布局/策略。后续上线须先完成对应应用验收和共享宿主协议边界。

## 8. Run 3679bc7c 规划修复回归

补充日期：2026-12-10。该 Run 使用 Multi Runtime 的通用能力 Agent。复盘发现首个断点不是能力缺失：Planner 将 capability ID `uploaded_table_extraction` 放进了 Skill 绑定字段；原修复反馈没有把“字段命名空间错配”定位到具体字段，后续相同提案仍可能触发通用的“是否再次尝试”。确认后若只重新规划而不恢复被拒提案，可能再丢失 `fact_acquisition → deliver` 的依赖。

本次源码修复与回归覆盖：

- Draft v2 解析在 capability ID 与 Skill ID 命名空间冲突时，发出指向 `leaves[n].execution` 的字段诊断，明确改为 `execution.kind=capabilities` 与 `capabilityIds`。原始提案中的叶顺序、依赖和其他字段通过字段级纠正保留；回归从误绑定草稿开始，经一次字段修正到 Admission，并检查依赖链和能力证据生产者。
- 同一候选与同一失败边界重复时，Planner 以 `planningCorrectionExhausted` 终止；RunService 不把这种无进展技术失败转换成面向用户的重试确认。一般临时模型失败仍可请求显式重试。
- 正向 Planner 确认只授权额外尝试，不改变原始规划 basis。恢复时从既有事件账本重建 rejected candidate/checkpoint，再按当前 Parser 与 Admission 重新校验；过期、缺字段和校验失败继续保留诊断，不把候选当作已准入 Plan。

本轮验证：内核构建通过；`initial-planning-boundary.test.ts` 与 `plan-draft-continuity.test.ts` 合计 37/37 通过；命名空间误绑定修复和 retry basis 两项 Planner 回归 2/2 通过；Multi Runtime 类型检查通过，针对性 Router/Host 契约测试 11/11 通过。更宽的 `planner-capability-recovery.test.ts` 有 2 项因工作区缺少其依赖的兄弟 Skill 包目录而失败，其余 40 项通过；完整 Multi Runtime 合同脚本在两项需要监听 `127.0.0.1` 的测试上遇到沙箱 `EPERM`。没有将这些受阻项计为通过。

上述结果验证的是当前源码和针对性消费路径。没有在本轮安装候选包、重启 `general-01`、重新运行原业务材料，或验证新 Run 是否消除了原问题；Multi Runtime 的运行时与业务验收仍未完成。Run 3679bc7c 的失败样本应继续保留，不能仅凭这些源码测试宣称该 Agent 已修复。
