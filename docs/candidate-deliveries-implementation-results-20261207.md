# 完成候选中的多目标文件关联

2026-12-07。针对 Run `4a080140-93d9-4a28-9ecd-609010514d6b` 的文件已登记、目标仍开放、重复进入下一轮问题。本次完成源码实现、回归、原事件只读回放和合成真实模型验证。未提交、发布、安装下游 vendor 或重启在线服务；原 Run 已取消，没有被修改或恢复。

## 根因与契约

原任务有三个独立 PDF 目标。`register_artifacts` 已在 seq367 和 seq688 成功登记全部文件，但按格式匹配无法区分三个目标，候选的 `deliveryClaims=[]`。auto_approve 允许步骤完成，canonical 中三个目标仍为 open；seq391、774 的轮次判定因开放目标和缺口进入 next_round。

文件发布与任务满足是两项职责。登记继续只接收 `files:[{path,title?}]`，保存不可变文件快照并返回 `artifactRef`。执行模型通过完成候选表达每个目标的交付意图；Runtime 解析真实文件身份，评估判断任务满足，Terminal Committer 仍做确定性提交。没有按文件名、标题或扩展名顺序猜测独立目标，没有给 PDF 增加业务特例。

## 实现

新 Run 开启 `stepCandidateControl` 时，executionProtocol 固定 `candidateDeliveries: artifact-ref-v1`，候选事件标记 `agentloop.stepCandidate/v2`。底层 `AgentLoopOptions.candidateDeliveryProtocol` 为可选。候选工具支持：

```json
{
  "output": "三份文件已准备好。",
  "deliveries": [
    {"targetId": "split-part-1", "artifactRefs": ["登记回执中的 ar_…"]},
    {"targetId": "split-part-2", "artifactRefs": ["登记回执中的 ar_…"]},
    {"targetId": "split-part-3", "artifactRefs": ["登记回执中的 ar_…"]}
  ]
}
```

- `candidate-deliveries.ts` 从当前叶已提交的登记回执解析引用，验证目标作用域、格式、非空身份、集合成员数量、重复引用、重复路径版本、重叠目标与实例。模型不能提供路径/哈希/versionId 来代替引用。独立目标按显式 targetId 选择；同一集合继续复用既有实例分配规则。
- 已登记但尚未关联时允许候选入口，不要求先完成旧绑定。缺字段、未知引用、漏目标、重复引用或额外 `_agentloopContext` 都给出具体诊断，在当前步骤修正候选。成功文件不因修正而重做。候选与效果调用仍互斥，完整响应验证前不执行混合批次。
- `deliveryBindings` 是 Runtime 解析的可选候选字段。评估的完整视图、证据选择、canonical 预览与最终交付声明消费同一对应关系；关联的原始 producer 和登记回执保留在评估证据中。RunService 通过登记仓储重新验证 owner/Run 范围和快照可读性。
- `recordCanonicalAssessment` 把候选关联、目标判定和缺口关闭组合为一次 canonical revision；沿既有事务与 Assessment 一同持久化。既有 Step Result 和 Terminal 事务继续管理发布与终态，未把所有模型评估和终态动作合并成一个长事务。
- 完整候选关联保存在 assistant checkpoint；技术中断可恢复该选择，评估暂停则复用已保存候选。后续正常工具调用会清除内存候选选择，避免把旧候选意图套到新操作上。
- 新协议绑定登记快照，后续工作区变更不会使已交付快照失效；旧 observation 绑定仍按原契约失效。登记成功和自动批准均不被描述为内容独立验收。

## 兼容范围

公共新增字段均可选。历史 Run 缺少 `candidateDeliveries` 时保持 v1 候选 schema、旧绑定和旧失效行为；仓储禁止运行中更改协议。旧 `outputBindings`、`deliveryTargetId`、`bind_delivery_target`、声明式绑定、单目标以及一个目标多文件的消费路径保留。评估模式和默认 Prompt 布局均未改变；auto_approve 不新增隐式模型评审。

实际调用链为 Multi Runtime Host → RunService → runAgentLoop → 候选 → Assessor → canonical → Step Result → 轮次/Terminal。Local Runtime、Desktop 和 Data/Report/HR 继续使用旧可选入口，不要求迁移配置。动态指导和候选 schema 通过原结构化 Prompt 分段编码器发送，没有重排 system/Skill/历史；候选修正不改变工具 schema。

## 验证

证据目录：[candidate-deliveries-20261207](verification/candidate-deliveries-20261207)。不同集合有重叠，数量不累加。

| 边界 | 结果 |
|---|---|
| 重点内核集合 | 132 项通过：候选、登记引用、评估重试、投影、旧集合交付、收敛、prefix/history 合同 |
| 新增候选合同 | 22 项通过，含 auto_approve/model、漏关联、未知与重复引用、纯文本修正、多余 context 字段、关闭重开后只重试评估、快照与工作区失效区别、集合数量及两个协议×两种布局实际 SDK 发送体 |
| 轮次/目标/交付扩展集合 | 53 项运行，49 通过、4 失败；4 个 delivery-target-lifecycle 用例在本次修改前快照均复现 |
| light-artifact 扩展 | 18 项运行，14 通过、4 失败；4 个 optional observation 断言在修改前快照均复现。未修复这些已有问题，未宣称全套绿色 |
| 状态与历史回归 | 71 项通过：canonical、当前决策视图、恢复 transcript、工作产物语义和执行策略 |
| Local 配置重开与 Host Prompt 代理 | 25 项通过，含真实本机 HTTP 回环 |
| Host 工厂、Web 历史投影、Desktop 会话 | 45 项通过 |
| 构建与类型 | Kernel build 通过；Local Runtime、Desktop、Multi Runtime、Data、Report、HR 对本候选声明文件 typecheck 通过 |
| Data 消费链 | 19 项通过，含产物读取、固定规划、两次技术替换、真实宿主一次 Python 获取和 assessment-only retry。指定 Python 3.12.8 与 /private/tmp；第一次默认解释器环境不成立，修正测试环境后通过 |
| Report 消费链 | 12 项通过，含产物交接、内核、空结果 |
| HR 消费链 | 3 项通过，含真实 HTTP 上传、鉴权和跨 owner 拒绝 |
| 原 Run 只读回放 | 复用第一轮原登记与 auto_approve 评估，显式提供三个候选引用后，claim 数量从0变3，三个目标 accepted，轮次判断 complete_goal。没有运行原业务工具或改原 Run；不是原错误回答质量验收 |

## 真实模型验证

使用项目既有供应商的 `deepseek-v4.1-flash`，固定合成三个独立 TXT 目标、真实执行模型和独立模型评估、history-prefix-v1。输入只含合成文本；没有查询生产业务源。固定解析和计划，不验证本次模型规划质量，也不是原 PDF 业务完整验收。

- 第一份样本 `78ae7864…`：completed，43.5秒，三个文件内容准确、登记一次、无 next_round，模型评估通过；5次候选因额外字段被拒。原诊断过于笼统，随后补充具体非法字段。
- 第二份样本 `d48d3f2f…`：completed，35.3秒，三个文件内容准确、登记一次、无 next_round，模型评估通过；一次多余 `_agentloopContext` 被明确指出，下一次候选修正成功。随后在控制说明显式注明不附该字段，并增加相应回归。

两次样本不构成受控性能 A/B，不声明普遍耗时收益；没有用前缀哈希代替供应商缓存命中证据。本轮未对原 PDF 做重新拆分和独立内容验收，未验证线上 Host 已加载候选内核。在线生效需要后续按现有发布流程安装并重启；原取消 Run 的历史协议不会静默升级。
