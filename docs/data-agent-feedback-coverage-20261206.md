# Data Agent 两次 Run：当前覆盖核对与优先级

后续状态：以下内容保留为实施前核查。用户随后授权完善代码，通用 JSON 连续读取、完整条件差异和意图局部纠正已实现；实施、正向贯通验证、消费者失败对照及未验收范围见 [链路补齐结果](continuous-runtime-results-20261206.md)。不能将以下历史“仍存在”描述当作新候选结论，也不能把新候选源码完成等同生产或原业务 Run 已验收。

2026-12-06。接收反馈：[原报告](/Users/zhujun/coding/data-agent/docs/kernel-feedback-runs-81d6f8e9-1202f83a-20261206.md)。本轮只核对源码、安装包、保存证据和中立复现，未修改产品代码、安装、重启、调用供应商或查询业务库。报告不等于修复完成。

## 当前结论

| 问题 | 最新修改覆盖情况 | 处理优先级／责任 |
| --- | --- | --- |
| JSON 当前值未交付，主 nextRead 已指向下一项 | **仍存在，当前源码已复现**。原始 Result 保全、valuesComplete 和双指针导航已有；主行动建议仍未对齐值交付缺口 | **P0，内核读取投影** |
| 恢复依次漏 core-result、criterionChanges:null、requested_goal | **部分覆盖**。已有整体合同继承、显式保留引用和字段纠正；完整缺失差异一次呈现仍有缺口 | **P1，内核恢复编译与模型决策视图** |
| 月偏移缺 alignment，重复重提整份意图后进入 HIL | **部分覆盖**。月历校验和说明存在，拒绝时保留原候选；尚无定位该字段的局部纠正路径 | **P1，内核意图解析** |
| 23 字段可用但 fields={}，短回执误称完整 | 前一轮通用内核修改不解决此问题 | **P0，并行由 Data Agent 准备程序处理** |
| completed 但发布时间、主体、金额单位未经证明 | 自动批准不是业务核验；不能归因成内核解释 SQL 错误 | Data Agent／模型／语义负责；内核与消费方保持评估方法和未知覆盖的可见性 |

近期修复的错误输入选择、目录版本恢复、批量恢复取证、parentId 精确纠正、事实到证据合同编译，均不能直接视为这些问题已解决。需要新增的主要是连续的模型决策依据，不是更多拦截。

## P0：读取的分页进度与交付进度必须分开

已用中立 JSON 源文件，实际经过 ComputerExecutor → computer_read_file → AgentLoop → 下一轮模型请求。当前源码返回：

```text
valueOmitted=true
valuesComplete=false
returned=1, nextOffset=1
主 nextRead: /rows，itemOffset=1
被省略值入口：continuation.source.calls，/rows/0/...
```

因此新反馈在当前源码仍成立。不能将这个问题仅归为模型忽略提示，也不能把源窗口确实前进误记为模型已完整读到当前对象。存储没有丢失整个值，是已有进展；主导航仍先指向下一项，是未修边界。

实现位置：`runtime/agent-loop.ts` 的 `compactOversizedJsonReadResult` 明确保留 `nextRead: query.nextRead`；二次历史投影 `context-assembler.ts/projectJsonReadQueries` 还可能进一步移除值并继承原导航。两层需要共用结构化的读取状态／续读选择来源。

建议出口：保留源分页事实与既有字段兼容；模型下一行动先指向当前缺口的受控读取，并独立保留后续分页位置。原 Result 正文、sourcePointer/resultPointer、精确 SHA 和授权均不改变。大对象多个字段的后续覆盖也必须可继续，不能用有界三个示例路径冒充完整遍历。对方可选择只读相关字段，不要求每题扫描整表。

回归应沿真实模型可见链路验证：大对象数组、混合小查询、末页大对象、多个省略项、字段继续下钻、过时 SHA、历史压缩及重开；当前缺口完成前不建议跳过，已完整值不能被要求重复读取。再验证 Chat Completions／Responses 最终请求体和实际 Data Agent 消费。

## P1：恢复继承已有，但差异仍逐项反馈

当前 `recoveryPlanProjection` 保留非 Runtime 派生的 successCriteria，包括普通业务条件和 requested_goal；不能笼统判断“模型完全没有收到这些条件”。已有 `contractMode=inherit_replacement` 与 `retainedCriterionRefs` 是应优先驾驭模型使用的合法路径。

但当前 `resolveRecoveryCriteria` 在第一个缺失条件处抛出单项 `criterionDifference`。中立双条件复现仍是：第一次只报 core-result，补保留引用后第二次才报 requested_goal。`criterionChanges:null` 仍被数组解析拒绝；局部纠正可以改该字段，但 schema／解析／反馈并未形成一次完整差异。

建议出口：从正式合同提供完整可继承条件目录及全部差异，保留原身份／版本／目标。技术替换优先引用整份不变合同；拆步显式分配继承条件，不让模型重抄。结构纠正只改有关字段，合并后仍走原编译、准入与独立评审。null、缺省、空数组分别按公开协议解释，不把 null 自动理解成放弃条件。

需要新的真实 Runtime 回归覆盖拆步、多条件同时遗漏、null、局部修正及重开；不能删掉 requested_goal 校验，也不能通过测试代码暗补模型未提交的引用。

恢复说“23 字段完整”与 fields={} 不符，应让覆盖事实、回执的有限含义和当前缺口成为同一决策视图；完整性声明也需由 Data Agent 改正。内核不能据 available_count 自动补业务字段或假装读取过正文。

## P1：时间结构纠正保留其余意图

`runtime-clock.ts` 已描述自然月和整数月偏移，并正确拒绝不兼容 alignment。当前中立调用仍返回 `Month offsets require calendar_month alignment`。保留该校验。

`resolveConversationTurn` 当前保存拒绝候选和反馈，再调用完整 resolver 工具；`resolverRepairMessages` 没有提供 JSON Pointer、允许修改字段或局部合并协议。本轮此前针对 Planner 的字段纠正没有自动覆盖意图解析器。故只能标记“已有候选连续性，字段纠正未完成”，不能称为最新已修复。

建议在解析边界给出类型化定位和一致的合法组合，复用版本化纠正设计，保留 effectiveGoal、主体、时间原话、来源、用户约束及历史关系。限额按真实请求计数；结构错误没有新歧义时，不把用户反复确认作为主要修复机制。不统一更改月份业务含义，不偷偷提高总预算。

## 版本与验证边界

当前 Data Agent 依赖声明为 `local-98048536d686`。只读比对五个关键 JS 文件：其实际安装目录与当前内核 dist 字节相同，涵盖 agent-loop、recovery-planning、recovery-revision、runtime-clock、run-service。这个比较不是全包证明，更不能证明两次历史 Run 的进程曾加载该包；历史准确版本仍按原报告的 unknown 保留。

现有相关回归 37 项，36 通过，1 项失败：`all model phases use one persisted clock across midnight; derived bounds remain separate from user constraints` 缺少预期 assessment 调用。没有修改断言来转绿。既有 JSON 读取测试虽通过，验证的是保存值和可读性，没有覆盖主 nextRead 优先处理省略值；不能用其通过否定此次复现。

复现与核对材料：[verification/data-agent-feedback-20261206](verification/data-agent-feedback-20261206)。材料只含中立数据与摘要／哈希，不复制业务字段正文或凭据。下一轮按“读取投影连续性 → 恢复完整差异 → 意图局部纠正 → 固定版本完整消费者验收”推进；Data Agent 的准备投影与语义修复并行处理。无供应商同版本配对对照，不报告稳定性或性能收益。
