# 决策上下文：跨阶段当前事实、精确共享与继承

2026-12-12。实施范围是[作用域与更新提案](context-scope-and-refresh-design-20261212.md)中的共同机制，HIL 仅为输入状态的一种来源。本文记录当前 checkout 的增量，不代表完整方案或应用业务验收完成。

验收标准一直是：**正式记录完整保存，每个决策边界只装配当前阶段需要的精确内容；同一请求内，同一事实只有一个主要表示。** 不将来源元数据、旁路计数或内部函数统一视为已降低模型输入；必须核对最终发送内容和交付质量。

## 已接通的共同路径

`current-canonical-context.ts` 从 CanonicalRunState 正式拥有者派生当前目标、非 retired Step、开放缺口和已接受交付。Planner 与评估/恢复复用这些状态选择，评估/恢复继续自主省略不相关的已满足 Step。执行与独立评估共用 `currentCanonicalGapsForStep`：缺口只沿原叶和正式 repairScopeStepIds 承接；换叶、Plan version 增加、时间变新或模型声称解决都不能关闭失败。全局规划/恢复保留全局未解缺口。旧记录没有替换关系时不猜测继承。

规划、执行动态 frame、独立评估、恢复与修订评估在装配时声明 Canonical 来源的 stateId/revision、真实 Run/intent scope 和阶段 selection。不同 selection 不互相冒充完整内容。执行只在实际 frame 包含同一开放缺口表示时声明该来源；自定义 strategy 替换视图不能借用证明。动态 frame 文本或来源版本变化都会重建来源映射；清除 frame 同步清除映射。新元数据沿既有内存映射进入 Chat Completions/Responses 的发送核对，序列化/旧代理丢失映射仍保持 unknown，不新增供应商参数或第二套正式事实。

`projectEvidenceContext` 增加阶段生产者显式提供的 `primaryKeys`。独立评估直接保留当前用户权威、精确标准、开放缺口与当前 view；恢复直接保留当前失败、未知效果、合法动作及提案。历史副本引用这些同一编码根内的精确值，不能让当前值反向引用历史。默认未声明字段继续原编码；零、false、null、非规范 JSON、Result 身份与原生配对不变。持久历史和源内容不删除，引用也不成为持久 reader selector。当前必要内容重复时允许为直接可见性保留，不追求最大去重。

共同最终请求核对新增有界 `accounting`：来源声明的独立身份数、重复声明数、同 scope/selection 多版本数，以及协议 atom 的总字节和完全重复字节。多版本可能是合法比较；该统计不判定业务冲突。它不解析 Prompt 猜来源，不记录正文，不把 SDK 字节当 token 或供应商费用；语义重复覆盖仍为 unknown。已接入的最终适配器阶段共用统计，不能据此推导模型理解、使用、正式提交或释放权限。

## 真实失败推动的所有权修正

合成跨轮 Run `f906aa73-558c-48b5-9073-90591c552229` 在局部试算成功后被反复拒绝。模型评估说试算与比较正确，内核却以“没有最终目标 delivery claim”推翻局部标准。正式 `executionBinding.targetIds=[]`，但局部 resultRequirement 的 targetId 表示支持最终目标，原代码把两种关系混为一谈。

现在 `assessor.ts` 只有在正式 execution binding 拥有该 target 时才要求交付声明。局部标准仍接受独立语义评估；最终拥有者仍严格检查 claim。模型 assessor 和注入 assessor 共用同一 enforce 路径，不新增任务特例、不改变目标归属或完成判定。回归对照覆盖同一标准在有/无目标所有权两种情况下分别通过/拒绝；局部批准不创建最终交付事实。

## 确定性验证与兼容

- 跨阶段主组 148/148 通过；其后增加共同 accounting 测试，受影响的 59/59 通过（两组有重叠，不能相加）。涵盖当前事实、规划、执行 frame 更新、独立评估、恢复读回、替换叶/保留叶、两协议两布局、Prefix Cache、来源匹配与 HIL 重开。
- 额外消费边界 114 项中 109 通过。1 项本机 HTTP 被沙箱 EPERM 阻止，沙箱外单独复跑通过；其余 4 项契约连续性失败在禁用本次 primary 共享的隔离副本同样复现（日期错误措辞、旧恢复 tool schema 假设）。未放宽断言。
- 更宽 Plan/bound Result/continuity 发现 18 项既有失败，隔离副本同样复现：14 项计划连续性 v1/v2 fixture 与校验预期、3 项生产形状 bound Result 的恢复计数、1 项修正字段预期。该副本保留当前工作树其它改动，仅关闭新增 primaryKeys 行为，不能视为严格发布版基线或完整无回归证明。
- Local Runtime、Desktop、Multi Runtime 类型检查通过；内核候选构建通过。Local evaluation-contract/model-settings、Router/Host planning-input-attachments/prompt-prefix-proxy 34/34 通过，使用本次 workspace 包及本机 HTTP。
- 所有权修正后的 assessment-contract、progressive-plan、assessment-context-projection、current-canonical-context 共101/101通过；内核重新构建和三类消费方类型检查通过。该修正没有切换 auto-approve/model 的配置或默认策略。
- Desktop 会话整组已有 45/46，剩余展示快照对齐差异见[首批旁路记录](context-scope-observation-results-20261212.md)。本次没有修复那项独立 UI 差异。

公共类型字段保持可选，未改工具协议、历史 schema、默认布局或启用 lifecycle-v1。RecoveryContext 新来源参数和 ContextAssembler frame 来源参数有默认空值，原调用保持完整输入。消费方类型检查/本机 HTTP 与服务安装重启是不同证据；当前没有安装发布包或重启服务，外部 data-agent/报告/HR 应用业务流仍未验证。

## 真实模型证据

仅使用脚本内合成值，通过现有 Flash 配置；没有外发用户原稿。所有尝试另建隔离数据库，保留未完成/失败状态。

| 样本 | 结果和边界 |
| --- | --- |
| [跨轮规划→执行→独立评估](../verification/context-scope-cross-stage-20261212-env/results.json) | completed；两轮 provisional→final，S1=46、S2=34、差值12，正式 Result 交接；9 次调用均 wireVerified，约27.8秒。输入163806、输出5234 token；原始 cache usage 9/9 reported。单样本无收益对照 |
| [范围/版本纠正、Skill 撤下和冷重建](../verification/context-scope-correction-cold-20261212/results.json) | 8次全部最终请求核对和精确 Result 字节审计通过；4对 current/shadow 实际发送体一致；6/8整体正确。2次 stable-prefix sumA 算成156或117，正确应为150；其余范围、v2、尾值、Skill none、零/false/null/缺失均正确。history-prefix 4/4，但样本量不足以选择默认布局 |
| [会话普通/受控恢复](../verification/context-scope-recovery-20261212/summary.json) | 普通完成；恢复样本在 resolver 的纠错预算耗尽后停于确认重试，尚无 Plan，未到注入点。该 running 不算恢复成功 |
| [直接入口受控恢复](../verification/context-scope-direct-recovery-20261212/summary.json) | failed；source_grounded 准入拒绝三次，未到恢复注入点。直接入口不能替代会话路径验收 |
| [跨轮受控恢复首批](../verification/context-scope-progressive-recovery-20261212/results.json) | failed；暴露前述局部标准/交付所有权混淆，随后修订三次被拒。未到预定最终拒绝注入点，不报告受控恢复成功 |
| [所有权修正后跨轮恢复](../verification/context-scope-progressive-recovery-owner-fixed-20261212/results.json) | 局部试算通过并完成首轮；第二轮到达最终独立评估与预定拒绝注入点，恢复因遗漏 requested_goal、重定义 retained criterion 连续被准入拒绝，最终 failed。局部作用域修正有效，但真实 repair 收敛仍未通过 |

这些结果分别证明传输精确性和已执行流程，不证明所有模型首次决策正确。当前仍缺实际范围覆盖/授权变化的完整 owner 读边界、在途纠正后的提交前版本复核、耐久逐范围呈现/提交凭据、完整可信恢复能力、真实跨 Run 业务验收和 CPU/存储成本对照。Plan/repair 的质量失败保持独立问题，不通过减少必要证据或放宽验收掩盖。下一步围绕保留的失败样本继续收敛，仍暂缓新增正文释放。

## 用户确认的评估边界

用户指出，这类局部评估越界正是引入 auto-approve 的原因。auto-approve 是合法运行选择，不能为了模型评估而强制恢复逐步语义裁决。当前模型评估只能对已准入局部契约给判断，不得把支持关系升级成目标所有权或增加用户义务；自动批准与模型评估都不替代正式权限、真实执行/产物事实及发布契约。后续单独厘清评估定位，不继续堆叠业务评估门槛。本次保留两种模式及其既有明确标记。

## 继续落实同请求单一主要表示

复查发现，先前 primaryKeys 将整个 currentDecisionView 作为直接正文保护，导致同一开放缺口同时保留在 assessmentGaps 和 currentDecisionView.currentGap.assessmentGaps。当前由评估生产者对这两个类型化载体做精确相等与长度核对：独立 assessmentGaps 保留直接正文，嵌套副本使用一跳同请求引用。不同范围/不同缺口集合保持各自内容。

boundResultEvidence 明确以顶层作为主要表示，evidence 内完全相同的副本引用它；身份、版本、scope、窗口和覆盖全部参与相等检查。旧编码一般已能共享这两个窗口副本，这项主要是保证精确输入在当前视图直接可见，不能把全部窗口字节算成新增收益。当前来源与原生调用/结果配对保留，独立 Assessment 仍使用自己的授权和读取范围。

构造的四缺口评估样本，在相同语义输入、相同 history-prefix 编码下，消息 JSON 从6650降到4240 UTF-8字节（约36%）；选定视图从4227降到2453字符。该样本为合成类型化输入，只证明重复结构上的直接发送量下降，不能外推供应商 token、完整 Run 或业务收益。窗口版本、Plan scope、范围不同的反例及无损还原均通过。

该增量的 assessment-contract/context-projection/evidence-references/context、呈现、两种 Prefix Cache、重试相关定向回归196/196通过；Local Runtime evaluation-contract 3/3通过；内核构建及 Local Runtime、Desktop、Multi Runtime 类型检查通过。未追加真实供应商对照或安装重启，因此不宣称全链路 token 收益或应用业务验收完成。
