# Skill Result 交接：消费端离线验证与接入边界

## 验证结果

对隔离真实模型 Run `3ede1971-8bdc-435c-b978-411c504d2d07`，实验显式选择原 seq 144 的请求生产动作和模拟的 MCP 来源，从请求条目出发匹配同 Plan/Step 的成功 Action、正式 Result 和对应的 assistant checkpoint。参数比较使用 checkpoint 声明的 `contextArgumentTools` 和内核现有函数去除决策上下文，保留业务参数的精确 JSON 类型和值。校验 Result 格式、内容哈希及 Action 身份后，使用现有 `serializeRuntimeResultEvidenceBundle` 序列化，重新执行现有预付 Skill 的 `prepare-inputs`。消费者请求参数取自原 seq 280。

| 输入 | prepare 状态 | 新请求数 |
| --- | --- | ---: |
| 无 bundle | calls_required | 2 |
| 两条 Result | ready | 0 |
| 一条 Result | calls_required | 1 |
| 两条 Result，但请求期间改为 202610 | calls_required | 2 |

额外检查表明，改变操作名或制造多个匹配候选时实验会拒绝选择。复现脚本：[replay.ts](../verification/report-result-handoff-prototype-20261214/replay.ts)。它手工选定请求生产 Action 和模拟工具来源，通过 checkpoint 匹配 Result；直接读取隔离数据库并写入临时文件，不经过 Runtime 授权与物化动作，没有调用 MCP、生成报告或执行发布验收。原隔离数据库位于系统临时目录，可能被清理。此实验不是自动交接实现，也不能证明旧 Run 的历史模型请求中精确发送了哪些内容。

## 自动交接所需的合同

Skill 可以在执行清单中声明：某个动作的输入消费某个明确来源动作产出的请求集合，交付形式是 Runtime evidence bundle。此处 `requestsFrom`、`cardinality` 和 `delivery` 目前只是设计示意，不是已支持的清单字段。Planner 仍只选 Skill 和目标；不解析业务流程或请求参数。

关键是把请求集合和具体执行实例绑定，而非按动作名取最近一次：请求生产结果必须具有准确的 Skill 包版本、动作、Result 身份、来源 scope 和显式类型化的结果路径；请求条目还需标识被授权的具体工具来源及精确参数。Runtime 应将实际 Action 的来源、精确调用参数及结果身份与该请求条目对应，无法证明时报告缺口，不能从工具名、stdout 文本、最近调用或 Result 内容相似度猜测。跨批次和分块需要明确的 lineage 与范围；重复成功且没有消歧规则时保持歧义。

当前 `prepare-inputs` 的 `calls` 在命令输出的 stdout JSON 中，并未作为内核可识别的类型化声明发布；已有 Result 的 producer 也不直接包含完整调用参数。`readHistoryAuthorized` 可在符合条件时返回正式的生产者交换，但历史数据可能有缺口、歧义或参数引用，需要核验，不能将缺口视作精确参数。失败的 MCP Result 还需要生产者交换的正式读回证据，现有 Report 消费器依赖它；不能只交接成功路径下的原始 Result。

## 接入时的执行边界

1. 基于当前 grant 解析 Skill 声明、来源动作实例和已完成请求；按请求条目核验正式 Action、结果与范围，区分缺失、失败、部分、歧义和未知效果，不重放上游调用。
2. 通过现有 Result repository 在实际消费时重新检查授权、身份和完整正文；对远端分块维持同来源版本和完整范围。引用、摘要或局部完整不得冒充完整内容。
3. 复用现有物化协议和工作区授权，在可审计的执行边界创建文件并记录 Result lineage、哈希和效果；不能在无副作用约定的 preflight 中写文件。动态参数装配必须进入原命令的受控执行及观察依赖链，并在实际 dispatch 前再次核验 Skill 与授权。
4. 旧 Skill、旧 Run 和缺少新能力的宿主维持原有行为；动态身份属于 Runtime，不改变稳定 Skill 正文和 Prefix Cache 布局。执行失败、崩溃与重开应保留已提交效果及未知边界，不创建独立 recovery 流程。

实施前需要把上述关系细化为版本化、可校验的类型和实际宿主协议；再验证真正的自动绑定、撤权、失败与分块、重开和下游交付。离线实验只证明有正确输入时既有消费端可以避免这次重复取数。
