# cff96264 首轮规划误拒修复

日期：2026-12-11。验收目标是已有事实和授权足够时首轮生成正确、可准入的计划，不以增加 retry 或后续纠正代替首轮成功。

## 证据与首个断点

只读查询平台历史索引后，按归档摘要 SHA-256 定位 `cff96264-3da2-4a70-a2b1-17979deab748` 的 142 条事件及状态快照。Run 归属于 `report-04`，最终 `PLANNING_ERROR`，没有 Plan 被正式准入、没有进入报告执行。事件读取按类型和序号选择，未将被截断的批量输出当作完整证据。

- seq 11：会话解析返回 `requiredCapabilityReferences: []`；账套代码和月份已经保留。
- Canonical 初始化却得到 `requiredToolSourceIds: ["baowu-main-data-mcp"]`。
- 平台 MCP 元数据把“帐套”“公司帐套”“帐套查询”注册成该来源的别名。`requiredToolSourceIdsForConversationTurn` 对用户原文做别名子串匹配，再与结构化明确要求合并，因而把业务主语误升级为必用来源。
- seq 46：首个草稿绑定 `discovered:prepay-overdue-report`，单交付叶，保留用户提供的代码，没有目录前置工作。应用规划规则允许已明确代码时直接生成。
- seq 49/70/117/138：各提案均因缺少上述强制来源绑定而拒绝。seq 76 请求用户重试，seq 77 同意后仍重复同一矛盾。重试没有产生新业务事实，不能解决这个断点。

因此，这个失败样本首先是 Canonical 来源义务构造错误，不是模型没有选中报告 Skill。不能从“提案被拒”推导首轮必须增加目录查询。

## 修复与兼容边界

在 `step-execution-binding.ts` 使用已有结构化 `requiredCapabilityReferences` 字段区分“明确无要求”与“旧调用未提供判断”。字段存在时只按结构化引用解析必用来源；空数组明确表示没有指定必用资源，不再被别名匹配覆盖。字段缺失时保留直接入口和旧记录的原有词法兼容行为。模型派生的 effectiveGoal 继续不能创造用户权威。

明确指定的来源 ID、来源显示名、别名或工具引用仍由授权目录解析，未知资源仍按原规则报告不可用。工具可用性、授权、撤权、Skill source capability、Admission 规则和绑定协议没有放宽；没有为账套业务增加内核特例，也没有修改平台别名来遮掩错误。

公共 API 和存储形状不变；只补充了原可选字段的注释。已有 Canonical/历史 Run 不在本次修改中重写；原失败 Run 保留原状态。Prompt 布局默认值、消息角色、正文生命周期与 provider 参数未改变。新会话生成的正式事实变化会正常反映到动态规划上下文。

## 实际验证

有界证据：[validation-summary.json](../verification/cff96264-first-plan-20261211/validation-summary.json)。

| 路径 | 结果 |
| --- | --- |
| 新增错误路径回归 | 原解析空数组→Canonical、不必要来源不绑定、原首轮草稿→ModelPlanner→Admission、明确来源保留、无字段旧记录兼容；新增前两个用例在去掉本次修复的隔离副本均失败，修复后通过 |
| RunService、能力绑定、初始规划直接回归 | 39/39；包含持久化后的来源义务检查 |
| 统一上下文、stable/history Prefix 契约 | 58/58 |
| Multi Runtime 平台集成 | 6/6；含本地 MCP 握手、配置透传、真实模块工厂、即时撤权。首次 localhost 监听被沙箱拒绝，授予该合成测试监听能力后通过 |
| 更宽规划回归 | 71 项，68 通过、3 失败；3 个相同测试在仅撤销本次来源匹配修复的隔离副本复现。涉及旧 sourceConstraint namespace、Recovery 请求形状，不宣称全套通过 |
| 构建/消费方检查 | kernel 构建、Local Runtime/Multi Runtime/Desktop 无输出类型检查通过；Data Agent 独立工程未检查 |
| 已部署 Report 模块离线回放 | 原 seq 11 解析和 seq 46 草稿，原四个已核验 Skill 包，`report-headless-20261209-r1` 模块、RunService Canonical 初始化及平台补全后的授权目录/能力闭包：1 次解析、1 次规划、1 个报告交付叶准入，0 次业务工具执行 |

离线回放在准入后主动停止；它验证真实模块边界上的首轮原提案可以接受，不是新的模型采样，也不是报告生成、独立评估、发布和文件消费验收。回放中补齐了平台 Runtime 工厂本来提供的完整授权 Skill 目录与所选 Skill 能力闭包，没有修改正式模块或通过放宽 Admission 获得通过。

首轮候选预筛选曾提示 enterprise-info-query，但实际模型提案选中了预付报告 Skill；此处记录为另一处质量观察，没有把它混同于这次首个必用来源断点。首轮目标仍使用“9月份”，草稿中的 YYYYMM 是期间格式表达，不是已确定的年月。Skill 参考契约规定使用 Runtime 日期解析未完整年月；本次未执行该入口，不能声称具体期间参数及最终业务数据已验证。

## 未完成边界

准备了隔离真实模型验证脚本，限定与原 Run 相同的模型 key `model-74da0574`（事件中的 DeepSeek-V4-flash-GC）、Report 模块和 Skill 包，首个提案通过准入后停止，不进行报告取数或发布。自动审批拒绝执行，理由是将私有 Report Skill 内容及 Run 上下文发送到外部模型供应商缺少明确载荷/目的地授权。没有绕过该拒绝。真实模型首轮生成质量、完整业务流程、安装、Runtime 重启及运行应用验收均未完成。

后续应先授权并完成上述真实模型首轮验证，再决定安装与重启。不能把当前源码回放成功说成运行中的 `report-04` 已修好，也不能把原失败 Run 改成 completed。
