# 第五轮批量处置：95 → 39

2026-12-17。本轮集中处理旧测试协议、过期夹具和职责放错位置的断言。修改仅涉及测试、夹具与审计文档；没有修改生产授权、结果评估、发布、历史释放或缓存策略。

完整逐项对照见 [category5-batch-triage.json](category5-batch-triage.json)，最终全量证据见 [category5-batch-events.jsonl](category5-batch-events.jsonl)。原 359／310／222／151／118／95 基线继续保留。

| 口径 | 上轮 | 本轮 |
|---|---:|---:|
| 测试总数 | 2573 | 2571 |
| 通过 | 2470 | 2524 |
| 失败 | 95 | 39 |
| 取消 | 0 | 0 |
| 跳过 | 8 | 8 |

使用同一 `test-isolation=process`、`test-concurrency=8`。39 = 38 个原子失败 + 1 个父级聚合失败。新增失败为 0。原清单 54 项按当前协议重写、2 项退役局部修订的重复场景移除，总数因此净减少 2。不是修复了 56 个生产缺陷。

## 已处理的职责边界

### 交付、结果判断与正式发布

`delivery-target-lifecycle`、`light-artifact-delivery`、`final-plan-output`、`artifact-admission-boundary` 的夹具改用当前 v2 选择或真正的 ModelRecoveryPlanner。保留的检查包括：

- 一叶同时交付文件与说明、独立顺序生产者、修复图只处理未完成目标。
- 已验收目标的原始实现、文件版本、hash、字节、最终下载投影和终态输出完整保留；不重新生成已接受文件，不重复最终链接，不把退休 Step 的旧正文交给用户。
- 文件存在或物理子检查通过，不代表用户要求的内容正确；实际 CSV 的利润 999 仍不能满足要求的 280，冻结的内容要求也不能被评估结果降级或删除。
- 用户明确要求的交付前检查继续阻塞；未请求的独立证书、浏览器观察或其他可选 QA 不因工具存在而自动变成要求。

两个“direct recovery”旧局部叶修订场景删除；文件／说明分别失败后保留另一项交付的行为，继续由对应的当前 v2 图重建用例覆盖。没有保留 Plan QA 或旧 criterion inheritance 入口。

### 模型 Plan 与确定性准入

模型测试使用 `agentloop.planDraft/v2` 的局部 key、输入选择和 execution。Schema 不再要求模型重填 Runtime 派生字段；这是模型决策 Schema 测试，不替代两种 SDK 的最终发送体严格编码测试。

局部字段纠正按 compiler 实际声明的可编辑成员进行，保留最新 candidate、revision、目标归属和其他已确认选择。目标级内容要求、一次来源获取与答案生产可共用一个叶、source-only prerequisite Round 的局部观察契约和持久化继续覆盖。未把普通任务重新改成 Plan-first。

初始纠正／进程重开测试显式注入聚焦结果评估器，避免当前默认 model 模式下用普通文本冒充评估协议。继续检查纠正前零已准入 Plan、一次纠正、应用约束、时间解释和用户权威保留；没有开启 auto_approve。

### Assessment、Recovery 与上下文各自拥有的事实

低层 Assessor 夹具通过 `bindCanonicalPlan`、`startCanonicalStep` 绑定所提供的冻结 Step 契约，保持目标 owner 和 contract digest 一致，不绕过正式 basis guard。Runtime 集成测试仍经 RunService 建立状态。

模型评估使用无 ID 判断、用户要求和明确提供的结果／文件内容；不再要求它接执行时间线、actionHistory、Skill QA 或被执行回执掩盖的旧缺口。Recovery 使用当前目标、原 Plan 进展、明确选择的 Result 和未知效果；旧局部标准与策略只作历史记录。

拒绝状态恢复使用 evaluateCandidate 所提供的实际 decision／observation digest，不能把诊断事件中不存在的字段转成字符串 undefined 当作恢复凭据。普通命令返回成功也不能自动证明新的可信观察或重置失败预算；有意需要新观察的夹具由生产者声明正式 observation adapter。

### 持久化失败、完整批次与工具权限

工具操作已返回而 Result／事件交接失败时，当前协议会停止并要求核对既有结果。测试不再期待把这种情况转换成普通 tool.failed 后继续下一个模型回合。仍检查：未提交 Skill 不激活、旧的已提交工具目录仍有效、未提交文件版本不被采用、无再次执行机会。

SQLite／Redis 实际后端分别验证控制可用的流式响应必须完整后才能派发、每个效果只执行一次、事件序号连续和 Action 成功提交。另一组后端测试以当前新 Run 协议初始化模拟状态，再验证另一执行宿主不能输入、取消或恢复该 Run；没有给历史 Run 偷换协议。

Computer Tool 夹具按当前 prepare／execute 边界验证权限。prepared 操作会冻结解析后的参数；测试必须分别 prepare 恶意 root／越界路径，不能把第二组参数传给原已冻结操作后误认为做了越界测试。缺失 append 目标和未授权写入仍拒绝。

### 精确正文、覆盖范围与空回复

JSON 投影继续保留小型精确值、0／false／null 和共享预算。新增 complete／sourceComplete 元数据的断言区分值精度与全来源覆盖，不删除字段，也不从旧夹具的缺失信息补造完整性。

两个空回复不是两个可交给语义评估的结果。当前有界失败与原始工具结果的确定性重放继续检查；如果压缩提案无法保留不可恢复的精确源正文，不允许把生成摘要当作已提交正文替代，更不据此宣称完成。一次压缩请求和一次成功上下文替换是不同事实。

## 逐类数量

| 类别 | 原失败入口 |
|---|---:|
| agent-loop 的 Schema、修正、证据、空回复与恢复凭据 | 9 |
| delivery-target-lifecycle | 6 |
| light-artifact-delivery | 6 |
| convergence-continuity、initial-planning-boundary、runtime-records-contract | 各 4 |
| computer-tools | 3 |
| final-plan-output、goal-evaluation-contract、round-scope、runtime-evidence-repair、skill-tool-catalog-integration、work-product-replay | 各 2 |
| artifact-admission-boundary、candidate-preparation、context-assembler、decision-ledger、domain-context、planning-source-relevance、skill-tool-disclosure、work-product-context | 各 1 |

每个原失败名称、原行号、处置理由及当前是否仍失败，均保存在逐项账本；重写前快照在 `retired-test-snapshots/*.before-category5.*.txt`。早先各轮记录的未恢复业务覆盖不会随本轮计数下降自动结清。

## 验证边界

- 完整内核为 2571 项，2524 通过、39 失败、0 取消、8 跳过。中间 95→45 的全量也保留在 [category5-intermediate-events.jsonl](category5-intermediate-events.jsonl)。
- 真实 SQLite／Redis 后端与最终输出相关两个文件共 67 项通过，见 [category5-backend-and-output-events.jsonl](category5-backend-and-output-events.jsonl)。这些是临时后端与合成模型，没有外部业务请求。
- Connector SDK／126 Mail 的 31 项通过；当前 Multi Runtime 源码实际消费本轮隔离候选内核的 2 条授权／按需工作图路径通过，日志分别在 [category5-connectors.log](category5-connectors.log)、[category5-runtime-consumers.log](category5-runtime-consumers.log)。
- 内核类型检查和隔离候选构建通过；Local Runtime、Desktop、Multi Runtime 生产／report-agent 源码及 goal-execution／work-transition 两项测试的候选类型检查通过。本轮修改文件 diff 检查通过。
- 全量继续包含 Prefix Cache、历史、两供应商请求、产物身份和发布栅栏。本轮没有新增正文释放、改变缓存布局或默认评估策略。
- 没有安装、重启、发布，没有新的真实模型问数／在线 MCP／产物业务验收。之前完整 Multi 测试配置的混合 dist 类型边界、data-agent 应用类型问题和早期测试归档的覆盖债务仍未结清。不能把本轮测试收敛解释为整体验收完成。

## 剩余 39 项

集中在 Result 读取／恢复与历史上下文、planning-prerequisites／resolver 字段连续性、Skill 资源与当前声明，以及少量真实 Runtime／发布问题。最多的是 planner-capability-recovery 4 项；bound-result-preparation、planning-prerequisites、resolver-field-continuity、runtime-result-contract、skills-catalog-validation 各 3 项。

下一步沿正式 Result 的“实际提供 → 精确消费 → 评估 → 发布”处理剩余读取与恢复失败，资源缺失和应用边界单独判断。保留每个失败，不根据文件名或错误信息自动删除，也不新增业务特例换取通过数。
