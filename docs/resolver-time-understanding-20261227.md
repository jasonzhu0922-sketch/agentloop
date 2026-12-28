# Resolver 时间语义选择与 Runtime 编译（2026-12-27）

原 Run 83d3c2b6 的用户要求为“未来三天，上海宝山的天气变化情况”。两轮拒绝的直接原因均为 targetIds=[]，但诊断指向整条条件。后续隔离实模又复现了把未来选择成向过去的 rolling，或替换成单个固定日的问题。仅精确诊断或加强 offset 说明不足以恢复原目标。

用户补充要求：模型完成结构化理解，程序完成确定性工作。模型不得计算最后一日偏移、结束日期、时区转换或重复填入 Runtime 可推导值。

| 阶段 | 当前项、正式来源 | 目标结构与负责者 |
| --- | --- | --- |
| Resolver | 用户原文、冻结 Run clock、共享时间 schema | 选择自然期间/持续时长、过去/当前/未来、单位、原文数量，以及确有区别的当前期间包含关系/截至当前；不选 offset 或输出日期 |
| Runtime 编译 | 上述正式选择与冻结时钟 | 自然期间推导起止偏移，持续时长推导锚点两侧边界，计算时区、DST、闰年和半开区间 |
| CanonicalRunState | 已编译时间及 provenance | 继续作为正式拥有者，下游继承相同边界，不新增时间账本 |
| Execution/Recovery | 正式时间或真正未决的解释 | 共享相同模型 schema；固定日期和权威日历入口保留 |
| 局部修正 | 正式候选与 parser diagnostics | 目标选择错误精确定位到 targetIds，不让修正无关时间解释；合并后完整验证 |

共享 window 模型契约直接迁移：calendar 使用 relation=past/current/future，count 只承载用户数量（省略为一个单位），includeCurrent 只表达是否包含当前自然期间；current 只选择 through=now/period_end。duration 使用 direction=past/future，count 承载数量，可选 anchor 表达当前时刻/本地今天起点/今天结束。程序将这些选择编译到既有区间计算器的内部操作数；内部 offset 不再暴露给模型。旧 window 输入协议不双读；正式历史区间和回执继续可检查，重新提交旧 offset/end 参数明确拒绝。固定 civil period、明确区间、独立 role/target 与外部业务日历不受删除。

影响范围包括共享 schema、Runtime compiler、Resolver 首轮与修正、执行时解释控制、默认 Resolver、Multi Runtime、Desktop、Local Runtime 及 data-agent 消费。同步迁移当前 fixture，不改写历史 Run 或历史验证快照。部署和现有服务切换另行核对。

验证需覆盖：原拒绝路径和局部编辑保留、未来/过去/当前自然期间、包含关系、未来持续时长、跨月/闰年/DST、旧 window 拒绝、默认数量不重复要求模型填写、Chat/Responses 实际发送体、正式范围进入业务工具、候选包类型与 data-agent 实际消费。实模仅使用短问题/合成输入，停在执行前，不作为天气查询端到端验收。

固定日期候选由 Runtime 使用既有 civil period 语法从用户权威中生成，当前模型 schema 只提供这些候选；没有显式固定日期时不提供 period 入口。所选历史目标已提交的固定期间从正式 provenance 继承，不能要求用户重新证明。对新目标仍只使用当前权威，不能重启无关历史条件。

时间条件的输出归属同步迁移为 outputIndexes：只在多交付子集存在真实选择时选择位置；Runtime 按本次已绑定的交付顺序生成 targetIds。模型 targetIds 输入已退役并给出可定位、仅移除的诊断；正式存储和下游仍只使用 targetIds。单任务和无文件任务省略此选择。

## 最终验证结果

- 最终相关源码回归 378/378：时间语义、字段修正、首次决定、历史/Result 继承、真实业务工具范围、Chat/Responses 最终发送体、Prefix Cache 布局及代理路径。
- 最终隔离候选消费回归 44/44：Local/Multi Runtime 32 项，data-agent 12 项。data-agent 覆盖正式时间到 MCP、SQL/选择修正、精确上下文和正式输入。测试标题中的 installed kernel 是原有标题，本轮通过 candidate-loader 重定向到隔离候选，未替换实际安装。
- 内核与默认 Resolver 候选构建通过；Desktop、Local Runtime、Multi Runtime（源码及测试镜像）、data-agent 对最终候选的类型检查通过。
- 最终同一配置模型 model-74da0574 的同题隔离 Resolver 检查：2/2 首轮选择未来三天，Runtime 生成上海时区 2026-12-27 至 2026-12-30（半开区间，即 27/28/29 三日）。另一个注入旧身份字段的候选经一次真实模型修正保留原未来范围。未调用天气服务、未进入实际执行，不能作为原 Run 或天气业务端到端验收。
- 首轮曾出现的错误固定单日、过去窗口，以及测试迁移中的失败均保留在验证目录的早期记录中，不以最终通过覆盖。
- 当前共享工作树中原有模型适配器、结构解码及多字段诊断等并行修改保留；隔离候选基于这份工作树，不能视为仅本次修改的独立发布提交。
- 未提交、未安装候选到实际应用、未重启服务或发布。原 Run 83d3c2b6 的正式失败记录未更改，未恢复或重放。

证据：`verification/resolver-time-targets-20261227/regressions-final.log`、`consumer-regressions-final.log`、`data-agent-regressions-final.log`、`types-*-final.log`、按时间保存的 `live-results-*.json` 和 `results.json`。
