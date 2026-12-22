# 内核驱动审计 47 项最终处置

依据 [原审计](kernel-drive-audit-20261222.md) 与重构后的实际源码。分类描述代码职责的最终去向；不表示原审计每一项都是已复现故障，也不表示所有部署、并发和业务验收均已通过。实现见 [架构及迁移记录](kernel-drive-refactor-20261222.md)，具体运行结果见 [验证记录](verification/kernel-drive-refactor-20261222/README.md)。

| 项 | 最终结论 | 源码处置与保留边界 | 对照验证 |
|---|---|---|---|
| A1 | 已删除 | RuntimeActionRepository 删除等待原因白名单推定失权。真实 dispatch 租约、fence 和显式失权仍核验 | kernel-drive SQLite 重开、runtime-actions 真实过期与任意新原因 |
| A2 | 已合并 | 恢复 Action 身份核对 kind/Plan/Step/原因/Gap，自动修正同样持久化恢复状态 | 身份碰撞拒绝、自动修正耐久边界；并非全部多进程故障点压测 |
| A3 | 已移交正确责任方 | Recovery ask_user 使用输入表单；HIL 拥有答案格式，确认不再替代日期等事实 | 缺日期、拒绝布尔确认、回答后同 Step 继续 |
| A4 | 已合并 | HIL 请求与等待、答案与后继准入分别共用事务 | human-loop、run-input、SQLite 重开；双端部署竞争未实测 |
| A5 | 已合并 | applyRecoveryDecision 消费正式决定，自动、手动及重开共用应用逻辑 | recovery/runtime-actions/current-work 恢复回归 |
| A6 | 已合并 | handleExecutionBoundary 统一三个执行入口的失败事实处理；终态不被迟到异常覆盖 | 流中断、已提交交接、真实失权分别保留 |
| A7 | 已删除 | 活动执行删除 assessment_continuation 特待；协议入口显式退役，历史记录仍可查 | 历史评估协议拒绝、现行 advisory/HIL |
| A8 | 已合并 | Local 启动使用完整 reconcileInterruptedRuns，宿主仍拥有唤醒及活跃计数 | Local/Desktop 重开消费路径；跨实例部署未实测 |
| B1 | 已合并 | 行动需求经 Runtime 单向投影为 mode/requiresExecution；关系、方法和时间继承不再由旧 mode 决定；方法变更独立替换强制引用与来源绑定 | resolver-field-continuity、目标载体/证据/方法配对；alpha→beta 旧服务零调用 |
| B2 | 已合并 | 在消费当前 Canonical 意图时刷新 responseOnly、工具、候选、强制方法与记忆用途 | 队列插话及规划前/准入前纠正 |
| B3 | 已删除 | 删除跨退役叶和活动叶全量 transcript 注入；新叶按已绑定 Result 准备 | work-transition、恢复承接、原生工具配对 |
| B4 | 已移交正确责任方 | Runtime 按目标合同、输入消费者、时间及依赖失效；保留无关 pending Step 与已接纳目标。保留契约由 Canonical Step 既有绑定证明 | 新增独立 A/B 纠正、run-input、delivery-target-lifecycle |
| B5 | 已移交正确责任方 | Resolver 选择输出及请求/接受引用；Runtime 核验来源，格式仅来自该请求、被接受提议或正式继承，不再全句扫格式建立义务 | 输入 PDF/开放输出、自然目的、无依据硬格式、接受提议、首次/插话同契约 |
| B6 | 已删除 | 删除从叶措辞重判正式交付。混合动作摘要为 none、种类为 generic_file、格式仅在一致时投影；实际责任消费 targetIds。原文件准备按叶拥有的修改目标派生 | 混合顺序、前置文件生产者、跨 Run 原件、多目标 |
| B7 | 已合并 | 首次决定删除 2000 字准入开关；长输入的有界 effectiveGoal 在同一控制决定产生 | 1999/2001 字、首次方法控制与重开草案 |
| B8 | 经核实具有独立价值，予以保留 | 时间解释与日历计算、来源及版本核验不同。沿用已确认时间，只有失效的时间前提回原拥有者 | resolver-time、runtime-clock、固定期间、时间角色及回执采用 |
| C1 | 已删除 | 删除按画像、未选能力及交付载体强制 fact→produce 图与验证器 | planning-source-relevance、goal-execution、真实依赖 |
| C2 | 已移交正确责任方 | 文件和会话底线由每叶拥有的当前正式目标派生，包含有后继的文件生产者和已交付目标范围 | kernel-drive 叶重排、ownership、恢复只剩聊天目标 |
| C3 | 已合并 | bindSingleConsumerInputs 统一唯一消费投影；可发现集合不自动变消费集合，多个未分配上轮 Result 需选择 | 单/多消费者、无关轮次目标、唯一跨轮 Result、撤权与版本 |
| C4 | 已删除 | 删除 Skill 名称误填 ToolSource 的静默移除及纯加载叶词法判断；错误返回原字段，加载由 Runtime 准备 | 来源命名空间、方法选择与显式读取操作说明 |
| C5 | 已移交正确责任方 | 结构化 checksRequired 和 criterion basis 拥有检查强度；删除严格/导航/增强词表的强度裁决 | requirement-authority、light-artifact、evaluation-contract |
| C6 | 已删除 | 删除推荐角色的 Skill 否决权；授权、包版本、依赖及用户强制方法独立核验 | 候选顺序/推荐变化、撤权、缺依赖、工作变更 |
| C7 | 已移交正确责任方 | 召回与排序仍属派生建议；候选数不产生 skillBound，Plan 选择和正式绑定各自取证 | skill-planning 与方法候选、无候选业务能力 |
| C8 | 已删除 | 删除 TaskSpec.capabilityRecovery、二次扩池及平行恢复目录。缺口诊断工具可继续消费同一 TaskSpec 目录视图 | 默认 Planner、capability-resolution、当前能力与方法恢复 |
| C9 | 已合并 | 用户纠正的准入修正复用 InitialPlanning；模型/编译器已有修正不在外层重启。保留不同决定的预算，不增加次数 | corrected/exhausted 同一候选修正、method no-progress、初始规划重开 |
| D1 | 已合并 | 验证 forcedStep 身份、状态和依赖；continue_round 不落入发布分支 | 调度、轮次与 stale/failed/retired Step |
| D2 | 已删除 | 删除 artifactWritePolicy 及读后 create→overwrite 改写，流式和普通调用传递原始动作语义 | agent-loop、computer-tools、版本变化与显式模式 |
| D3 | 已合并 | guard 预判只读，实际 outcome 推进一次；授权和调度 fence 保持独立 | streaming、execution-failure-guard、回执重建 |
| D4 | 已合并 | 自动验收复用 recordOutcome，统一原生配对、错误、证据、域更新和事件 | 手动/自动验收、工具结果协议、域上下文 |
| D5 | 经核实具有独立价值，予以保留 | 参数拒绝、相同观察、产物修复和预算边界比较的事实不同；去向统一 reviewStalledWork。read_result 的受控读回不是失败动作重放 | 不同合法路线、读回窗口、独立进展与局部修正耗尽 |
| D6 | 已合并 | 合并重复收敛机会发放块；截断、新事实待综合、候选修正的触发事实保留 | 最后预算轮、真实新回执、连续截断；默认预算未提高 |
| D7 | 已删除 | 删除工具名称词表补业务输入与从标准文本猜导航；特定 JSON/文件精确编码属于表示协议，保留 | context/prefix、result 窗口、Chat/Responses 最终发送体 |
| D8 | 经核实具有独立价值，予以保留 | 依赖回执便于导航、绑定精确 Result 支持当前判断、候选证据用于验收，目的不同。available 仅表示可用，不能当完整来源证明；read_required、范围与受控读回继续显式保留 | bound-result-preparation、context-projection、result-context-assessment；未把传输测试当业务全范围证明 |
| D9 | 经核实具有独立价值，予以保留 | 正式文件、授权直出结果、需要综合的材料和诊断快照不同；候选仍统一进入执行定稿/应用核验。未核明的外部历史正文形状不任意删除 | 原生候选、source-only 不交付、无成果诊断、文件加聊天 |
| E1 | 已合并 | Plan Step 完成、发布 Result 与 Canonical 发布证据一个事务；失败不能覆写完成/退役 Step 或停止的 Run | Canonical 故障注入回滚、工具效果仍提交、取消/输入 fence |
| E2 | 已合并 | Terminal 与 RoundRepository 共享 roundProgressKey；回执地址变化不冒充进展，业务字段和来源保留 | Runtime 地址抖动、同名业务字段、来源与实质值变化 |
| E3 | 已移交正确责任方 | 下一轮提交后以规划租约当前拥有者为准，竞争失败者不能终止 Run | 轮次与租约回归；实际多进程竞争窗口未做部署压测 |
| E4 | 已合并 | 普通/限制完成共用 commitCompletion 及发布核验；Step 分类和终态当前核验分别针对不同时间点 | caveated、阻塞/非阻塞、当前文件与应用检查 |
| E5 | 已移交正确责任方 | 按正式目标认领及发布身份组织输出，删除终叶优先和子串/Set 去重的交付裁决 | 两个独立同文、短句包含、多个文件、前置交付叶 |
| E6 | 已合并 | projectCompletedOutcome 统一完成事件与会话取代关系，公共 finish 通知扩展；插件故障不撤销已提交交付 | 首次/HIL/Recovery/换图消费、模板反馈；不承诺外部通知跨崩溃恰好一次 |
| E7 | 已合并 | 自动登记使用当前版本和生产回执，不使用“从无登记调用”；多个当前候选需正式选择；artifactRefs 删除内部 ID 别名 | 失败后登记、改版、并行无关失败、候选歧义、公开引用负例 |
| F1 | 已移交正确责任方 | Router 决定浏览器任务默认值；Host 保留可信 dispatch 值；Local/Desktop 入口各有明确策略。动作 grant 再核验 | 浏览器 false 不覆盖默认、可信 false 不被 Host 扩大、真实云端写入链 |
| F2 | 已删除 | 删除空结果改变用户交付目标的内核路径及应用注册钩子。Report 只证明业务空值，不取消文件义务 | Report 回执/数据客户端、文件目标与应用 Prompt 迁移 |
| F3 | 经核实具有独立价值，予以保留 | 公司、期间、完整零行及交付集合核验属于应用事实；精确输入声明、受控物化和真实回执属于通用边界 | report-continuation、report-data-mcp-runtime、Python 客户端 |
| F4 | 经核实具有独立价值，予以保留 | 委托执行可用工具与模型直接调用工具的范围不同；不删除未授权 shell、撤权及包版本检查 | capability-catalog、execution-tool-scope、runtime-executor |
| F5 | 经核实具有独立价值，予以保留 | 输入幂等、dispatch 前授权、提交 fence、发布重读和终态文件核验覆盖不同变化窗口 | runtime-actions、run-input、step-result、terminal 与文件版本 |
| F6 | 经核实具有独立价值，予以保留 | 建议审阅、应用检查、正式发布、事务事件耐久与供应商编码核验提供不同事实 | assessment-mode、Redis 事件、prefix/history-prefix 与 Chat/Responses 边界 |

## 清理核对

删除的活动入口包括：原因词汇失权白名单、assessment_continuation 执行特待、跨叶 transcript 汇集、画像强制拓扑、来源 ID 静默纠偏、推荐否决、质量词表强度、平行能力恢复目录、读后写入语义改写、旧内部 artifactId 候选别名、空业务结果改写交付目标。

没有批量删除 legacy/fallback/兼容字样。旧事实的检查、供应商协议、精确内容编码、权限核验、容量措施、应用领域判断及受控读取，经核实仍有独立价值。各自失效条件仍由真实拥有者核验，不通过统一入口放宽。
