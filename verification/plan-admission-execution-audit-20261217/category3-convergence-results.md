# 第三轮分类处置：151 → 118

2026-12-17。本轮修复一处通用 Admission 来源绑定缺陷，并处理五类旧协议／夹具失败。没有恢复 Plan-first、Plan 模型 QA、局部叶修订协议或 Assessment 的过程评审。

逐项决定见 [category3-batch-triage.json](category3-batch-triage.json)，完整全量事件见 [category3-batch-events.jsonl](category3-batch-events.jsonl)。原 359、310、222、151 基线均保留。

| 口径 | 上轮 | 本轮 |
|---|---:|---:|
| 测试总数 | 2573 | 2570 |
| 通过 | 2413 | 2443 |
| 失败 | 151 | 118 |
| 取消 | 1 | 1 |
| 跳过 | 8 | 8 |

同口径 `test-isolation=process`、`test-concurrency=8`。118 = 117 个原子失败 + 1 个父级聚合失败，另有 1 项取消。33 项原报告失败退出，新增失败为 0。账本保留 119 个待处理事件，包括取消；它不是 119 个失败。

测试总数净减少 3：研究包相关 10 项改为 6 项通用边界检查，会话澄清相关净减少 2 项，另加 3 项通用来源身份回归。因此不能把失败下降解释为修复了 33 个生产缺陷。

## 真实缺陷：来源分类不能替代来源身份

126 邮箱的正式能力声明包含 `email.count/search/read`、精确 ToolSource 身份和 `source_summary` 生产能力。内核不认识的领域 `sourceKinds` 在规划目录中被过滤成空数组；Admission 随后把“分类为空”误当成“没有选择来源方法”，使同一能力先后触发来源证据和用户指定 ToolSource 的拒绝。旧夹具的 Plan QA 选项移除后，才实际走到这个边界。

修复位于 `packages/agentloop/src/planning/admission.ts`：已选能力的正式 `sourceIds` 与当前用户明确要求的 ToolSource 匹配时，Admission 仍推导该来源绑定及它实际声明的最低证据契约。领域分类不再承担身份判断。没有加入邮箱分支、额外 Planner 字段、宽泛 `authorized_tool_use`，也没有从 schema 或历史成功推导授权。

新增三项回归覆盖未声明分类、`email` 和另一种应用自定义分类。均核对只绑定选定来源的实际工具、自动推导来源回执、错误来源拒绝，以及工具撤权后拒绝。真实 126 Connector adapter 与模拟 transport 的成对执行检查覆盖普通 current-work 和显式工作图变更；两条链路都只执行一次 count/search/read。这里不是在线邮箱或真实模型验收。

## 五类处置

| 原失败数 | 文件／类别 | 处置与保留价值 |
|---:|---|---|
| 5 | conversation-read-tools | 在执行期用 `select_skills` 准入后加载；普通读取无初始模型 Plan；需要显式工作图时使用 v2。新 Skill 夹具使用正式 sidecar。保留操作策略、先前 Result 精确读取、邮箱调用与发布来源。 |
| 8 | conversation-workspace | 三条“旧 clarify 后完成”改为两条 input-control 测试：首次暂停／一次字段纠正、无 Planner、无执行、无结果评估、无假完成；删除一条退役 clarify parser 断言。继续检查失败目标的产物 lineage；伪造内部选择器拒绝而不是转嫁给用户；刷新来源由用户原文中的明确引用建立；目标 owner 对照正式 Plan，删除固定持久 Step ID。 |
| 5 | skill-directory-discovery | 保留只读副本、包 hash、刷新、别名和正式绑定。正文检查跟随实际 active instructions，`load_skill` 回执不重复正文。明确请求 Skill 的 fixture 使用当前 execute 决策；不保留“旧 clarify 必须被启发式改为执行”的断言。目录回答的评估不再伪造 load_skill 引用。 |
| 10 | research-skill | 原文件归档，改为 skill-workflow-composition 的 6 项测试。由真实 bundled 目录拥有者提供清单，使用真实 PPTX 包与自包含指令工作流检查一叶／有依赖两叶均可组合；指令包本身不产生来源授权，缺失来源方法与不可用 Skill 仍拒绝。 |
| 5 | planner-enumeration-contract | 五项都保留。迁到 v2 后继续验证原用户要求、跨 Round 的 criterion provenance、持久化和执行上下文；评估必须使用 active CanonicalRunState 与正式 Step。无 ID 判断仍拒绝“用登记总经理替代用户所问现任总裁”。 |

`research` 没有 checked-in 包，旧应用目录也不存在。本轮没有凭空恢复这些产品资源；移除其包清单／正文措辞和按具体业务词要求推荐该包的断言，不等于宣布相关产品功能退役，也不声称通用夹具覆盖了那些缺失包的业务行为。原文保存在 `retired-test-snapshots/research-skill.before-workflow-rewrite.ts.txt`，仍可用于后续产品 owner 审核。

## 验证和消费方边界

- 完整内核测试为 2570 项；本轮五类已审视文件、新来源边界及 Prefix Cache、历史、两供应商请求边界都包含在全量入口中。剩余失败仍为失败。
- Connector SDK 与 126 Mail 共 31 项通过。SDK 一个完整对象预期补齐已有的独立 `toolNames: []`，没有改生产解析规则。
- 内核 `tsc --noEmit`、隔离候选构建、Connector SDK／126 Mail 类型检查和本轮 diff 检查通过。
- 用独立候选内核类型检查，Local Runtime、Desktop、Multi Runtime 生产源码／report-agent 源码及 goal-execution／work-transition 测试通过。没有覆盖共享 dist、安装或重启。
- 直接检查现有 Local／Multi dist 消费时出现缺失 `executionLimits`：当前源码已提供该字段，旧构建产物未同步。隔离候选检查消除了这些错误。Multi 完整测试类型配置仍有一个混合候选与直引旧 dist 的 `SourceRepository` 私有类型冲突（attachment-xlsx），不宣称完整消费方类型检查通过。
- data-agent 当前已安装类型检查有 7 个旧包 API 错误；切换到候选类型后剩 `src/application-planner.ts:39` 的隐式 any。未改该应用文件，也未宣称问数业务通过。
- 本轮未改变 Prompt 布局、Prefix Cache 默认值、结果评估默认策略、持久化 schema、工具名称或输入输出协议。sourceIds 修复仅匹配既有用户来源要求，授权仍取自当前 grant；实际执行回执仍由 Runtime 验证。
- 没有新的真实模型问数／在线 MCP／产物业务验收，没有发布。职责重划不能仅凭源码测试数量宣称整体完成。

## 仍然开放

unsafe Tool drain 测试在原 5000ms 限制下独立复现为取消，日志见 [category3-unsafe-isolation.log](category3-unsafe-isolation.log)。没有删测试、增加超时或放宽回执／未知效果要求；尚未确定卡在 dispatch、provider 中断还是 drain 的哪个边界。

下一轮重点仍为 Recovery／Steer／Run input：candidate-recovery-chain 7、run-input 7、source-evidence-recovery 6、run-input-decision-recovery 4 个失败及 1 个取消。先将仍有价值的目标继承、精确 Result、未知效果和原子提交检查迁到当前协议，再判断真实缺陷。其他集中区为 agent-loop 9、delivery-target-lifecycle 6、light-artifact-delivery 6；全部逐项清单保留，不因测试“旧”而自动删除。
