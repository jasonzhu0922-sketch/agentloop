# 阶段需要与主要表示：结构实施记录

2026-12-13。依据[装配结构设计](decision-context-assembly-structural-design.md)，本批将“正式需要→候选内容→主要表示→实际发送”分离接入现有链路，不新增事实库、模型维护调用或正文生命周期策略。完整优化尚未验收。

后续需要驱动装配、跨载体合并、消费迁移及恢复失败证据见[后续结构实施](decision-context-structural-followup-20261213.md)。下文数字和限制对应首批候选，不作为后续全部实现的最新状态。

验收优先级更正：首要目标是上下文结构清晰、降低干扰、帮助模型理解并正确采取当前动作；精简为第二目标。本文的发送字节下降只证明局部成本收益，源码回归和成功合成Run也不足以证明模型理解/首次决策已有改善。仍需在相同信息、模型与协议下，对历史干扰、纠正、换叶、版本和未解失败进行行为对照；不能以1.41%下降作为本设计的主要完成依据。

## 实际改动

`stage-context-requirements.ts` 从阶段正式输入建立需要，独立接受候选内容。需要不从已生成的Prompt或已选字符串反推；候选缺失、错误版本或错误值不能抹掉需要。来源版本代表被选择的精确结构值，scope携带相应Run/intent、Canonical revision、Plan/Step或用户输入身份，不冒充完整持久Result版本。

| 阶段 | 已接入的正式需要 |
| --- | --- |
| Resolver | 当前用户原文、来源/目录元数据、正式接受的HIL回答；真实Run范围，无虚构Step |
| Planner | 当前用户权威、当前Canonical事实、可选能力与来源目录 |
| 规划字段修正 | 当前未执行候选、诊断和用户权威 |
| Step执行 | 用户权威、已准入局部契约、正式Result绑定 |
| 独立评估 | 当前intent、局部标准、开放局部缺口、评估自己的prepared evidence |
| Recovery/修订评估 | 用户权威、正式失败/缺口、未知效果、当前提案（对应正式输入存在时） |
| 运行中的用户纠正 | 排队用户原文、当前Canonical记录及诊断；解释前保留完整Canonical历史，避免漏掉用户可能问到的已关闭问题 |

`PromptBlock.contextNeeds` 是可选的内存登记，与已有 `contextSources` 分开。`context-presentation.ts` 在SDK最终请求边界分别计算所选载体的完整性与阶段需要的满足情况。`stageRequirements` 只输出有界计数、hash样本和遗漏数；旧宿主/序列化丢失映射标为unknown。即使wireVerified=true，缺失或过期的正式输入也可独立unsatisfied。该诊断不是新准入授权，也不声称业务依赖已全部声明。

当前原生user消息可由阶段登记为精确主要载体；只有原生角色和文本在实际编码中确实保留，才提供对应呈现依据。Resolver和用户纠正输入沿此路径声明原文，用户纠正的动态对象只保留消息身份，正文不再复制一遍。失去映射或消息被替换时保守失去证明，不能从相同字段名或旧发送成功恢复。

`stage-context-sharing.ts` 接受阶段拥有者给出的类型化主/副本路径，在渲染前检查精确相等、引用成本、编码根和anchor合法性。已接入权威记录中相同的current/original文本，以及评估中的intent/authority、局部缺口和绑定窗口副本。当前必要值保持直接可见，其它位置一跳引用；不同纠正、版本和范围不共享事实身份。禁止自引用、替换已有anchor和不安全路径。候选表示连同解释不够短时，`encodeSelectedContext`保留原表示。

固定 `USER_AUTHORITY_INSTRUCTION` 已由系统契约精确提供时，动态权威只携带事实。自定义host规则及没有该系统规则的直接调用保留完整instruction。用户原文、回答、decision ledger不被删除。Planner原先无条件移除host instruction的路径也改为只移除已精确提供的同一固定规则。

执行基础内容现在由同一类型化view构造legacy正文与promptSections。能力目录追加改用 `appendDynamicPromptSection`，修复了新基础分段出现后原追加层只更新正文而导致stale sections的问题。没有调整默认布局、工具排序或schema集合。

## 验证

| 边界 | 本批结果 |
| --- | --- |
| 内核相关完整定向组 | 326/326通过；含阶段需要、共享、解析、规划、执行、独立评估、恢复、用户纠正、模式、跨轮、两协议/布局和Prefix Cache |
| 最后有界诊断调整 | 相关21/21通过；不改模型输入 |
| v1兼容 | `initial-planning-boundary`中的固定v1 Run在v2宿主恢复通过 |
| 用户纠正与交接 | 缺口、未知效果、现有Result复用及不中断已提交效果；旧fixture改为新Run要求的planDraft/v2，保留原读取/交付断言 |
| 候选包与消费类型 | 内核重新构建通过；Local Runtime、Desktop、Multi Runtime类型检查通过 |
| 消费方本机HTTP | planning-input-attachments、prompt-prefix-proxy、Local evaluation-contract/model-settings 34/34通过；使用重建workspace包 |

独立需要回归明确构造“所有已选字节发送成功、正式需要仍缺失/过期”，断言两类结果不同。原生输入跨Chat Completions/Responses、两种前缀布局通过SDK最终发送核对。旧映射缺失、typed append、字段更新、原生消息替换、零/false/null/缺失及隐私边界均有覆盖。

## 同一已保存输入的净发送量

[离线对照](../verification/context-stage-needs-20261213/offline-identical-input.json)重放同一组合成任务的5个已保存请求。使用相同system、工具目录、布局和选定事实，核对精确还原；固定规则仅在system原已包含其全文时省去动态副本。

| 阶段 | 原编码字节 | 候选编码字节 | 净减少 |
| --- | ---: | ---: | ---: |
| Resolver | 62183 | 62183 | 0 |
| Planner | 42944 | 42944 | 0 |
| 执行1 | 78147 | 76814 | 1333 |
| 执行2 | 88585 | 87252 | 1333 |
| 评估 | 73420 | 71217 | 2203 |
| 合计 | 345279 | 340410 | **4869，约1.41%** |

单位为Chat编码messages/tools JSON的UTF-8字节，不是供应商token。Resolver/Planner在这个短任务上没有下降，不能用大字符串单测替代这一事实。阶段需要元数据不进入供应商请求，也不当作压缩收益；其成本为本地计算和有界诊断持久化。

## 真实模型与模式边界

全部使用脚本内合成A=17/B=29/C=5，未外发用户原稿；失败和不同候选Run均保留。

- [最终模型评估跨轮Run](../verification/context-stage-needs-20261213/live-model-final/results.json)：`cff404a9-4651-432f-afa6-80e70fb5c53d`，两轮provisional→final完成，S1=46、S2=34、差值12。10次调用全部wireVerified，35项阶段需要无缺口。约30.83秒，输入180403/output5692 token。一次assessment把参数返回成根string而非object，Runtime拒绝后修正成功；首次协议决策并非全通过，不能宣称整Run消耗下降。
- [最终普通auto-approve Run](../verification/context-stage-needs-20261213/live-auto-final/summary.json)：completed，答案为合计51、B-A=12，4次模型调用、0次模型评估调用。约6.17秒，输入62978/output809 token。此分支没有为了上下文优化额外增加语义评估。
- [首批模型跨轮Run](../verification/context-stage-needs-20261213/live-model/results.json)：9次调用完成，30项已声明需要无缺口；在原生消息映射补充前采集，不能用其覆盖率代替最终候选。
- [auto-approve跨轮配置尝试](../verification/context-stage-needs-20261213/live-auto/results.json)：被现有配置校验明确拒绝，未发出模型调用。当前progressive-v1要求显式model assessment，本批没有放宽该既有规则或改变默认评估模式。

不同完整Run的模型响应与调用数不同，不能把它们的token差直接归因于本批改动。局部净发送量下降已经有同输入对照；完整Run的稳定token/时延收益仍未建立。前述历史范围/冷重建及恢复失败继续见[跨阶段记录](context-scope-cross-stage-results-20261212.md)，未把失败改成完成。

## 仍需推进的主体

阶段需要目前覆盖表中明确声明的正式输入，不是全业务依赖图；未证明的依赖继续保留unknown。跨所有Runtime块与原生协议的统一主要表示、应用生产者重复包装、工具schema成本以及真实业务范围选择仍需逐项实施和验收。没有减少合法工具目录、释放历史正文或修改Result/产物正式状态。

未安装发布包或重启Desktop/云端服务。data-agent、报告和HR应用的业务验收尚未运行；34项消费测试及合成Run不能替代它们。也尚未完成真实负载下投影CPU和存储成本对照、在途更新的一致读/正式提交完整凭据及所有恢复场景。当前交付是结构实施的第一批，不是整个上下文优化完成。
