# 第四轮分类处置：118 → 95

2026-12-17。本轮处理 Recovery／Steer／Run input，并补齐同一通用 Admission 来源方法识别问题。没有恢复独立 Plan QA、旧局部叶修订或 Assessment 的执行过程检查。

逐项账本见 [category4-batch-triage.json](category4-batch-triage.json)，最终原始全量事件见 [category4-batch-events.jsonl](category4-batch-events.jsonl)。原有各轮基线均保留。

| 口径 | 上轮 | 本轮 |
|---|---:|---:|
| 测试总数 | 2570 | 2573 |
| 通过 | 2443 | 2470 |
| 失败 | 118 | 95 |
| 取消 | 1 | 0 |
| 跳过 | 8 | 8 |

同口径 `test-isolation=process`、`test-concurrency=8`。95 = 94 个原子失败 + 1 个父级聚合失败。原 23 个失败和 1 个取消退出，最终新增失败为 0；不能解释为修复了 24 个生产缺陷。账本中的 24 个关闭事件含取消。

总数净增加 3：三个旧 Steer Plan QA 场景重建为两个 Admission 场景，新增一个半截响应安全场景，再增加三个未点名来源的通用身份回归。没有删掉 unsafe 效果安全检查或增加其 5000ms 超时。

## Admission：精确能力选择不依赖领域分类表

上一轮解决用户明确指定 ToolSource 时的来源身份丢失。本轮恢复图又复现另一条路径：模型选择了正式 ToolSource 声明的精确来源能力，该能力声明能产生来源证据，但用户没有点名服务；不认识的领域分类被过滤为空后，Admission 仍不能识别这个方法。

`packages/agentloop/src/planning/admission.ts` 现在同时使用正式 `sourceIds` 与生产者声明的来源证据能力识别已选方法。它仍从当前 grant、可用工具和正式选择编译执行契约；没有把领域字符串、Prompt 文本或目录可用性变成授权。

六个来源身份回归覆盖三种分类状态（未指定、email、应用自定义）与用户是否点名来源的组合，核对最低来源回执由 Admission 推导、只绑定精确工具、撤权后拒绝。反例还验证：未点名来源时，仅选择 `authorized_tool_use` 不能把整个授权目录视为已经选择了来源方法。

## unsafe Tool 超时是旧夹具死锁

当前控制协议需要在完整响应上检查控制调用与副作用批次互斥，因此控制可用时不在 `tool_call_ready` 事件处提前派发。旧测试发出半截响应后等待 Steer 中断；测试外部又等待 Tool 启动后才提交 Steer，形成相互等待。

重写后的原测试先返回完整 Tool 调用，再在已经派发且仍未返回的 unsafe Tool 上提交 Steer。检查仍为：执行一次、工具没有被中断、正式回执保留、输入被回答、Run 完成。新测试单独覆盖半截响应：提交 Steer 后 provider 被中断，没有 Tool Action、没有副作用。这里修复的是与当前协议不匹配的测试，不是放宽未知效果或重放要求。

## 四类逐项处置

| 原事件 | 文件 | 处置及保留价值 |
|---:|---|---|
| 7 失败 | run-input | 移除独立 Plan QA 注入；保留 answer／amend／clarify、旧输出栅栏、跨 Run 精确 Result 复用、输入顺序及终态重试。用真实非法目标归属触发 Admission 修正；耗尽后保留已提交图并暂停，用户输入后仍能恢复。 |
| 3 失败 + 1 取消 | run-input-decision-recovery | 保留决策目标／约束继承、非法 amendment 字段纠正、三次耗尽和恢复。用自包含观察值替代缺失应用包，并核对不可用能力上下文和零额外取数。另完成上面的完整响应／半截响应成对效果验证。 |
| 7 失败 | candidate-recovery-chain | 七个场景全部通过真正的 ModelRecoveryPlanner、submit_recovery_replan 与 planDraft/v2 重建。保留来源失败后停止／替代、产物构建停滞、同一 GoalGap 预算、依赖事实发布和精确使用、后续异常仍报告最新回执、准备拒绝的时序及一次纠正调用。旧 durable ID、repairLeafForFailedBoundary、Plan QA 和旧叶标准继承退出。 |
| 6 失败 | source-evidence-recovery | 保留冲突观察与新观察解决、来源失败与替代、成功回执仍不能批准编造答案、正式 Result 精确复用及有限失败。真正模型评估只收到生产者选定的精确 /content 结果值与用户要求，返回无 ID 判断，不再接 Step、Tool 时间线或 Skill QA。 |

失败调用的 Result 仍出现在 Recovery 的正式诊断候选中，但不能作为成功数据输入继承给新叶；测试不再要求绕过这个安全边界。成功 Result 则由新图明确选择，核对当前授权、verified／complete／truncated 及窗口中的精确值；Runtime 已提供完整值时直接使用，不强制再调一次 read_result，更不重放原取数。

GoalGap 的身份、预算和未决失败继续保留，但新叶的局部标准由当前图重新建立。旧叶缺少的 explicit_caveats 不再自动成为新事实叶的阻塞要求。是否真的取得所需观察、有没有发布、最后是否满足用户要求仍有独立断言。

Run input 原有 A 股夹具依赖不存在的 research／应用包，却返回模拟成功。本轮将输入决策协议测试改为用户已提供的金额 42；不把它称为行情、问数或联网业务验收。原场景与原断言完整保存在 `retired-test-snapshots/*.before-current-recovery.ts.txt`，缺失应用资源与原业务路径的覆盖债务没有自动结清。

## 验证与应用边界

- 本轮五个文件的 46 项定向测试通过；补充宽泛授权反例后，来源边界文件的 7 项也通过。完整内核为 2573 项，95 失败仍保持失败。
- 首次完整运行曾新增一项 computer command timeout 失败：100ms 期限内 stdout 为空，旧预期为 before timeout。原实现与断言均未改；隔离运行及最终同并发全量均通过。这个负载相关现象未彻底归因，首次证据保存在 [category4-first-full-events.jsonl](category4-first-full-events.jsonl)，隔离日志在 [category4-command-timeout-isolation.log](category4-command-timeout-isolation.log)。不计作本轮产品修复。
- Connector SDK／126 Mail 的 31 项通过。
- 内核类型检查、独立候选构建、Local Runtime／Desktop 的候选类型检查通过；Multi Runtime 生产源码、report-agent 源码和 goal-execution／work-transition 测试的候选类型检查通过。
- 当前 Multi Runtime 源码实际加载隔离候选内核的 2 项消费路径通过：live authorization、初始无模型 Plan、按需 v2 工作图规划。使用合成模型，不是已部署 Host 或真实模型验收。日志见 [category4-runtime-consumers.log](category4-runtime-consumers.log)，验证范围见 [category4-consumer-verification.json](category4-consumer-verification.json)。
- 全量入口继续覆盖 Prefix Cache、历史、两协议请求和发布边界。本轮没有改变 Prompt 布局、缓存默认值、供应商参数、持久化 schema 或工具协议。
- 未覆盖共享 dist、安装、重启或发布。上一轮 Multi 完整测试类型配置的混合 dist 类型冲突，以及 data-agent 候选的 application-planner 隐式 any 尚未结清；本轮未宣称完整下游兼容或真实问数／在线 MCP／产物业务验收。

## 剩余重点

最新 95 项逐条保留在账本中。下一组优先看 delivery-target-lifecycle 与 light-artifact-delivery 共 12 项，沿“结果评估 → 正式发布 → 下游消费”检查；agent-loop 另有 9 项。继续区分已退役协议、夹具资源问题和真实缺陷，不添加业务特例来换取计数下降，也不宣称职责重构已经整体验收。
