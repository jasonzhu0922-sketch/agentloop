# 首轮决策契约收敛（2026-12-23）

范围：`submit_first_decision` 的共享字段定义、确定性字段消除、方法选择与约束同轮提交。未调整模型超时、输出上限或默认 Prompt 布局。未重放原业务 Run，未安装、重启或部署服务。

## 结构与责任

| 原发送项 / 来源 | 原问题 | 当前结构与拥有者 | 消费与失效边界 |
| --- | --- | --- | --- |
| Resolver 的 `taskIntent`、`catalogNeeds` 等字段 | `constraints` 与 `methods` 分支重复嵌入完整定义 | 字段在工具根 `properties` 定义一次；`oneOf` 分支只声明必要字段和允许字段名 | Runtime 验证当前分支；工具变更立即进入下一供应商请求 |
| 首轮 `constraints` / `methods` | 用户指定的方法、时间和来源约束不能与可选方法一起表达 | 合并为 `work`，同时提交有效语义和候选 ID 选择 | 复用正式绑定、准入和工具准备，不新增 Planner 调用、授权或账本 |
| 首轮短输入 `effectiveGoal` | `constraints` 仍允许重述已确定的短目标 | 2000 字符以内直接使用当前用户输入；超长输入仍提供有界目标的真实选择 | 用户原文及完整有效约束继续保留；独立纠正仍由 Resolver 负责 |
| 首轮 `memoryAction` | 与提案数组是否非空重复表达 | Runtime 根据当前提案数组派生 | 实际记忆写入仍需要独立回执，提案不是持久化成功 |
| 首轮记忆候选的 `schema` / `canonicalKey` | 固定协议值和与 `subtype` 相同的值由模型重复填写 | Runtime 补入固定 schema，并由 `subtype` 派生 canonicalKey | 正式记忆记录及下游插件继续使用既有完整形状 |
| 私有方法修正草案 | 只保留零散语义字段，不能承接合并后的完整约束 | 在原有私有草案中保留一次 `resolutionInput`；修正仅开放被诊断的方法数组 | 同一版本基础上恢复；来源与授权仍在实际使用时独立核验 |

`answer` 仍提交可正式核验的完整候选；`clarification` 仍只表达真正阻塞的用户问题。分支用字段名约束互斥，无需新增模型填写的分类字段，也不依赖供应商的 `$ref` 展开能力。定义、目录和最终调用 schema 继续来自现有契约。

`mode` 保留：对话答复也可能查询来源或使用 Skill，所选工具不能唯一决定 `reply/execute`。已有文件义务、明确指定的 Skill 等可推导执行要求仍由既有绑定层生成。没有用新增领域关键词推断业务选择。显式非法值不会被默认值掩盖。

## 生产者、消费者与迁移

- 内核：`first-decision.ts` 构造模型视图和解码选择；`conversation-resolution.ts` 复用原绑定与局部修正；`first-decision-checkpoint.ts` 保留原事件记录拥有者。
- 默认 Resolver 更新为版本 11，首轮提示使用 `answer/work/clarification`。公共 Resolver 模块契约仍为 `resolver/v4`，工作图仍为 `agentloop.planDraft/v2`。
- 首轮私有 checkpoint 为 `agentloop.firstDecision/v2`，决定 scope 增加 `firstDecision: work/v2`。旧的未提交首轮候选或修正草案明确报告协议退役，不另设双读或静默回退。既有正式语义、Action/Result、已交付产物和历史事件仍可读取。
- 同步迁移 Kernel、Local Runtime、Desktop、Multi Runtime 的合成模型生产者。共用测试投影只把测试持有的正式语义装配成当前模型提案；生产 Runtime 不使用该测试辅助函数，非法协议回归仍直接提交原始参数。
- 第一轮以外的历史会话 Resolver 不在此次记忆字段消除范围内；不改变正式记忆数据协议。

## 体积测量

使用同一份合成目录：一个示例 Skill ID、一个示例 capability ID，无历史、附件或业务日历提供方；用户输入为报告生成请求。测量为 `JSON.stringify(tool).length`，不是供应商 Token 或账单。

| 项目 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 完整首轮工具定义字符数 | 26,679 | 19,662 |
| 模型分支数 | 4 | 3 |
| 同一任务的 `taskIntent` 定义份数 | 2 | 1 |
| 同一任务的 `catalogNeeds` 定义份数 | 2 | 1 |

减少 7,017 字符，约 26.3%。原业务 Run 的 28,448 字符 Schema 不作为本合成测量的基线，目录不同不能直接相减。没有据此宣称真实模型耗时、Token、缓存或正确率收益。

## 验证

最终验证结果与合成 Schema 保存在 `docs/verification/first-decision-contract-20261223/`。

| 检查 | 结果 |
| --- | --- |
| 完整内核源码回归 | 3098 通过，8 跳过，0 失败 |
| Local Runtime 完整回归 | 138/138 通过 |
| Desktop HTTP/会话回归 | 41/41 通过 |
| Multi Runtime 受影响工厂、报表、授权与代理回归 | 46/46 通过 |
| 默认 Resolver 回归 | 4/4 通过 |
| 内核与默认 Resolver 构建 | 通过 |
| Local Runtime、Desktop、Multi Runtime 类型检查 | 通过 |
| data-agent 临时候选包类型映射 | 通过 |
| data-agent 相关规划测试 | 7 通过，1 既有文案断言失败；原安装包同项失败 |
| `git diff --check` | 通过 |

结构和请求边界覆盖：每项工作字段只定义一次；模型不声明 Runtime 拥有的记忆字段和短目标；约束与方法同轮进入执行；方法修正及中断重开保留来源、时间和交付；不提供未授权操作 schema；撤权立即生效；直接答案仍通过正式交付；Chat Completions / Responses 在三种非 legacy 布局下的最终 HTTP 体保持字段和工具集合。

应用边界：Local Runtime 和 Desktop 验证实际工厂、HTTP 会话、HIL 等待及续做、已有数据和重开；Multi Runtime 验证报表依赖、账套导出、云端产物交付、授权及代理路径。data-agent 使用临时模块与类型映射消费候选包，不改动该应用的 vendor、源码或服务。

data-agent 的规划测试有一项既有文案断言失败：测试期待“只继承该目标已有的范围”，实际应用说明为“只继承当前请求明确指向的历史范围”。原安装包下同一测试也失败，未将其记为通过或修订该应用。未进行真实数据源、真实模型或报表业务验收。
