# 首次计划成功：内核实现与候选交付（2026-12-14）

本轮已实现 K1–K4 的内核增量，并生成隔离候选包。状态为**待下游接入与真实模型/业务验收的候选**；未安装、未重启、未发布。VPN 真实模型验证继续暂停。测试中的模型均为确定性适配器或被拦截 HTTP 的 SDK，不代表真实模型首轮质量。

## 候选及源码边界

- 基线：`4d51db29a521cbe364b0820040fb635ab23ce330`。
- 包：`verification/first-pass-planning-20261214/zhujun-agentloop-0.1.0.tgz`。
- 包 SHA-256、源码补丁 SHA-256、测试汇总见同目录 `delivery-manifest.json`。
- `candidate.patch` 是对上述基线的选定源码差异；`candidate-source-manifest.json` 记录逐块纳入/排除决定。
- 从 Git 基线重建源码，只纳入本次时间契约、控制动作、只读快照、历史期间、方法视图的必要改动。`runtime-clock.ts` 包含指令 K1 要求复核的既有候选，包括 rolling、明确日期与成对偏移诊断。没有复制整个工作区，也没有更新现有安装包的 dist。
- 相邻尚未发布的规划/HIL/结果发布等工作区修改未整体纳入。候选与当前工作区并非同一构建；候选测试和工作区测试分别记录。

## 已实现的契约

### K1：共享时间规格与字段诊断

rolling_year 新提案选择原文、runtime_clock、rolling_year，Runtime 计算当地上年周年到冻结时钟的精确边界。旧合法 `periodShape=range` 继续解析。冲突的 shape、所有偏移、through-now 标志和绝对边界一起返回精确路径。

共享解析器定位未知字段（包括带点或斜杠的键）、非法原文、非法时区和 shape。拒绝对象保留；不删除非法时间字段来接受意图。无法从形状判断为连续区间还是重复条件的情况仍保留既有有界语义修正，未添加业务关键词分支。

### K2：明确的 pending 状态

`ConversationTurnResolution.pendingTemporalRequirements?: readonly {expression: string}[]` 已进入 resolver schema、原文核对、事件重建、canonical 派生阶段输入和历史候选。原文只能来自当前输入、选定历史目标/正式 lineage 或有效 HIL。没有时间要求时省略；明确简单期间保持原路径。

pending 不等于无过滤。模型动态时间区块保留该缺口，交付目标在 pending 未解决时不能通过候选验收，即使 Run 配置为自动批准。语义发现、独立事实取证仍可进行。多个时间角色/区间继续由应用语义与查询结构表达，不创建一个强制全局区间，也不自动要求 HIL。

### K3：内核执行控制动作

内建模型动作 `resolve_temporal_scope`（不是宿主可调用的状态推进 API），参数契约：

```ts
type ResolveTemporalScopeArguments = {
  readonly scope: Readonly<Record<string, unknown>>; // 由共享 TEMPORAL_SCOPE_SPEC_SCHEMA 校验
  readonly evidenceRefs: readonly string[]; // 正式 Runtime Result ID，不能用任意工具文本或别名
};
```

仅在当前 Run 有 pending、当前交付/事实取证步骤有可读正式证据时提供。动作必须单独提交；该控制被提供时禁用工具流式提前派发，混合批次整体拒绝。它不要求 `_agentloopContext` 再表达一次相同决策。没有 pending 的普通路径不增加调用。

Run/actor/Plan/Step、Action 和预期 canonical revision 由当前内核上下文绑定。内核重新核对证据可读性、完整性、来源工具授权及其当前可用性，使用共享解析器和冻结 clock，随后以 CAS 同事务提交 revision、interpretationVersion=1、覆盖的 pending 项和采用事件。CAS 冲突读回 canonical 并刷新投影，不重放 SQL。相同期间幂等；不同已采用期间仍要求原显式 temporalScopeRevision。

提交后刷新阶段局部 canonical/turnResolution、ActionTrackedModel、下次请求、工具上下文和 Assessment。HIL 前后关闭数据库重开均覆盖。工具 Action 记录、步骤 Result 和正式 Run Result 固定生产时的时间快照；历史 Result card 优先使用该生产时快照，旧 Result 不继承其 Run 后来的期间。旧无快照记录保留从初始正式意图事件读取时间 lineage 的既有契约；当前 canonical 目标与该初始时间视图分别保留，不直接把后来的修订赋给旧结果。缺少生产快照且曾多次修订的历史数据，尚未用实数据核对精细期间归属，不能据本轮测试宣称全部历史时间场景验收通过。

首次采用会重新打开相应目标和 gap，保留旧 claim 但不把未带版本的 claim 视作新期间的交付。已完成受影响目标生产者沿现有时间重评/Recovery 替换路径处理。该边界有 canonical 回归，尚未做真实应用的“已有正式结果后首次采用”业务验收。

### K4：方法视图与既有规划边界

`TaskSpec.explicitlyRequiredSkillIds?: readonly string[]` 直接复用 capability availability 的 Runtime 解析结果。空数组表示已记录且没有强制 Skill；缺省表示依据不足。旧意图/历史目标缺少能力要求记录时保持缺省，宿主不能据此扩大固定路由。测试覆盖续跑旧意图的这一差异。

继续复用 InitialPlanning → compilePlanDraft/admitPlan；未添加模型计划自审、未改变最终授权核对、Step/Result Assessment 或 Plan Revision Assessment。新模型规划沿既有 v2 固定协议，旧 v1 Run 的读取和恢复契约保留。目标 ID 覆盖仍只证明结构覆盖。

## 给 data-agent 的只读工具接口

```ts
interface ToolExecutionContext {
  readonly temporalContext?: EffectiveTemporalContext;
}
interface EffectiveTemporalContext {
  readonly schema: 'agentloop.effectiveTemporalContext/v1';
  readonly canonicalStateId: string;
  readonly canonicalRevision: number;
  readonly runtimeClock?: RuntimeClock;
  readonly temporalScope?: ResolvedTemporalScope;
  readonly recurringTime?: RecurringTimeCondition;
  readonly pendingTemporalRequirements: readonly PendingTemporalRequirement[];
}
```

原指令所述两次真实意图成功仍不能当作完整 Plan 验收；本轮没有新增真实模型证据。

两个新增类型从包入口导出。快照由内核在派发时从当前 canonical 构造、深拷贝并冻结，工具复制/委托保留当前读取路径。它不是模型参数，也不是状态修改接口。旧适配器不读取该可选字段时保留原契约。含 pending 的新 Run 需要支持本控制动作的内核恢复；未声称旧内核可以执行这类新 Run。

data-agent 接入时：清除模型伪造的 temporal_authority；把内核快照传给 Python/MCP；在 prepared context 与执行回执中固定 canonical revision 和解释版本；pending 时允许不依赖该区间的发现，相关 SQL 不得把缺少全局区间解释成覆盖已满足；采用/修订后创建新上下文，保留旧上下文与旧 Result 的身份。需要业务期间定义时返回实际定义及缺口，由模型向内核动作选择；宿主不调用采用/修订回调。

**快照只证明生产时内核状态，不证明 SQL 实际落实了边界、期间角色或覆盖精度。** 相应执行校验、回执和答案验收仍由 data-agent 的 D3/D4 接入落实，本轮未修改其源码。

## 验证结果及剩余边界

详尽命令、日志和当前数值见 `delivery-manifest.json` 及同目录 logs。

- 隔离源码 build 通过。本次时间/控制/重开/非法输入/并发/幂等/旧 claim/旧方法视图/两协议实际 SDK HTTP 请求体测试通过。时间事实在动态区，history-prefix 的静态 instructions 不随采用变化；不据此声称真实 Prefix Cache 命中收益。控制动作随相关 pending 出现/消失，工具目录相应变化。
- 较大隔离回归中的 5 项失败已在干净基线逐项复现：refresh_sources 的 ToolSource 要求、两个外部 Skill 路径缺失、两个 Step 发布测试与现行 evaluation contract 不一致。未为取得绿灯放宽授权或结果验收。
- 当前混合工作区还有独立会话/HIL 回归失败，未随候选一起打包或冒充本次修复。
- 候选声明：Desktop、Local Runtime、云 Runtime 生产源码类型检查通过。云 Runtime 的全量测试类型配置会混用本地 dist 与候选的 SourceRepository 私有类型；不把它报告为全量消费方类型检查通过。
- 使用 loader 将同一个隔离构建接入实际消费入口，没有替换安装：Data Agent fixed-planner/result-reuse/phase-context 离线 22 项、云代理 HTTP/布局 8 项、Local 模型配置/重开 17 项通过。测试中的 HTTP 端口仅在本机；供应商请求被测试替身接管。
- Data Agent 全量类型检查仍有 3 个错误，候选与干净基线相同：旧脚本缺少 PlanStep.requiredFacts；src/agent.ts 与布局测试使用已不在基线 ContextPolicy 中的 retainUnconsumedReads。交接给应用同步处理，未静默恢复或改变该策略语义。
- 未运行真实模型/VPN 查询、真实业务答案核对、Desktop 界面完整流程、云部署后的新旧 Run 恢复。未安装候选、未重启服务、未发布；不能据以上测试宣称整体兼容或业务验收通过。
