# 首决直答选择与交接：2a7832c4

## 实际问题与证据

只读检查本机 Multi Runtime Redis 的正式 Run 与事件，未修改或重放原 Run。

Run `2a7832c4-2a09-45f8-a941-a33c9cba9ac6` 输入为“你好”，最终 `completed`，输出为“你好！有什么我可以帮你的吗？”。问题是重复决策开销，不是交付失败。

| 正式事件 | 已核实事实 |
| --- | --- |
| seq 10，`model.request.completed` | 首决一次，`purpose=first_decision`，耗时 2943 ms，`contentLength=0`，一个控制调用；输入 13740、输出 30 Token |
| seq 12，`conversation.turn.resolved` | `mode=reply`、`operation=answer`、`evidenceDemand=none`；无输入、方法要求或记忆提案，也没有答案候选 checkpoint |
| seq 35，`plan.admitted` | 一个会话交付叶，无 Skill，无业务工具绑定，目标仍为“你好” |
| seq 51，`model.request.completed` | Execution 再调用模型，耗时 2079 ms；输入 19808、输出 8 Token |
| seq 52 / 61 | 执行模型提交问候，随后正式完成 |

原 Run 共两次模型调用，模型为 `DeepSeek-V4-flash-GC`，布局为 `history-prefix-v2`。没有证据表明已生成的答案在交接中被丢弃：首决只提交了任务分类，根本没有提交完整答案。不能从 `reply` 或 `operation=answer` 推导出已有可发布的正文。

## 分支职责与选择偏向

原契约中 `constraints` 可表达没有任何条件的普通 `reply`，`methods` 可提交空方法选择，`answer` 则提交实际正文。这三条路径都能描述普通会话工作，但只有最后一条已经完成了内容生成。

原首决提示先要求“分类请求结果”，主要展开指定方法与记忆；`constraints` 位于 schema 首项，`answer` 的描述主要列禁止项，还把未指定的可选偏好指向方法分支。记忆提示又笼统要求返回 `memoryAction/memoryIntents`，而直答 schema 不接收这些字段。这些是可确认的契约引导问题；单个历史 Run 不能证明每项措辞或顺序的独立因果作用。

| 阶段/分支 | 正式来源与实际用途 | 本次处理 |
| --- | --- | --- |
| 首决输入 | 用户原文、当前条件、授权能力元数据、已提供的 `priorPreferences`；不包含尚未取得的来源正文 | 保留，不精简目录 |
| `answer` | 模型在当前信息上形成完整会话答案，`output` 是正文 | 正向说明适用条件和候选交接，置于可选分支首项 |
| `constraints` | 解释需要绑定的用户方法要求、来源、时间、记忆等语义 | 明确其不提交答案；保留不可用方法及全部输出要求 |
| `methods` | 选择尚未完成工作的可选方法及交付清单 | 明确空方法选择仍可能有局部执行工作，不等于答案 |
| `clarification` | 真正缺少用户决定 | 保留现有正式 HIL 请求与恢复路径 |
| Runtime 绑定 | 从用户原文派生短请求目标，核验正式语义与当前权限 | 不要求模型重复填充，不新增状态或字段 |
| Execution / Runtime 交付 | 候选正文、当前正式工作、来源/版本/权限、显式应用检查、Result 与终态回执 | 沿用既有实现，不把模型分类当完成凭据 |

默认 Resolver 首决改为根据剩余工作选择分支；已足够的信息应在当前决定中完成答复。记忆字段只由暴露这些字段的控制契约接收，新的持久记忆提案继续进入 `constraints` 并等待实际保存结果。Resolver 实现版本从 9 更新为 10，协议保持 `resolver/v4`。

不新增问候白名单、关键词判断、模型调用、完成短路或另一份候选协议。不删除空方法选择或普通 `constraints reply` 的合法表达能力，不为了消除分支重叠而破坏有实际后续工作的任务。

## 候选交接与正式核验

现有交接已满足目标，因此本次没有另写 Runtime 快捷路径：

1. `first-decision.ts` 将 schema 合法的 `output` 投影为 `opening.candidate`；原控制调用保留，不伪造新的原生工具调用。
2. `openingCheckpoint/resumeOpening` 保存并恢复未准入候选，受原有 basis、请求回执和宿主策略约束；不保存供应商私有推理。
3. `RunService` 仅将候选交给未改变的单步、无 Skill、无文件目标且无用户修订的当前会话工作。
4. `runAgentLoop` 首轮消费该候选，经过正常候选核验、应用显式检查、Step Result 提交和正式终态发布。只有真实拒绝或新工作才需要再次生成。

工具名、参数形状、事件名、Run 状态、持久化形状、Result 与文件交付协议均未改变；增加的是字段说明与分支说明，并调整首决 schema alternative 顺序。没有缓存布局、目录范围或排序改造。旧正式记录继续按既有读取契约检查。

## 回归结果

全部模型响应均为合成 fixture 或本地 mock HTTP，不是实际模型选择质量验收。

| 场景 | 首决与候选检查 | 生成调用与最终结果 |
| --- | --- | --- |
| 问候、改写、算术、概念解释 | `answer` 形成准确候选；授权目录中有无关工具也不隐式选用 | 各 1 次调用；原文候选进入 `assistant.committed`、`candidate.approved`、`plan.step.completed`、`run.completed` |
| 原 Run 的 `constraints reply` 形状 | 无答案候选 | 仍需 2 次调用才完成，不能把所有 reply 标为完成 |
| 必须检索 | `methods` 保留 `source_grounded` 与能力绑定 | 3 次调用：首决、读取、综合；工具实际读取一次，交付观察值 42 |
| 指定方法不可用且要求文件 | `constraints` 保留方法和 DOCX 交付责任 | 1 次首决；正式 `CAPABILITY_UNAVAILABLE`，不提交虚假完成 |
| 严格来源与固定时间 | 保留 `strict_user_source`、指定服务与 2026 年完整区间 | 不产生直答候选；时间与来源绑定检查通过 |
| 澄清 | 建立真实 HIL 请求，无 Plan 准入 | 1 次首决，正式 `run.waiting_user`，不宣称完成 |
| 已提供的记忆偏好 | 首决可见称呼偏好并据此形成候选 | 1 次调用，原候选完成交付 |
| 新的持久记忆 | `constraints` 提交提案，保留正式保存结果 | 2 次调用；执行答复反映实际 `not_saved`，不冒称保存成功 |
| 显式应用检查拒绝直答 | 先核验原始候选，拒绝后才交给 Execution 修正 | 2 次调用；原稿拒绝、修正版核验通过后只正式完成一次 |

- 首决、默认 Resolver、方法/来源、时间、记忆、交付及 Chat/Responses 两协议与前缀契约：165 项通过。日志 `/tmp/agentloop-first-answer-regressions.log`。
- 当前构建包的 Multi Runtime 新旧模型代理、模块包与 HIL 附件消费：12 项通过。日志 `/tmp/agentloop-first-answer-consumers.log`。
- Local Runtime 运行、模型设置持久化/重开、记忆结果，以及 Desktop 会话投影：80 项通过。日志 `/tmp/agentloop-first-answer-local-desktop.log`。
- 内核与默认 Resolver 构建通过；内核、Resolver、Local Runtime、Desktop 及 Multi Runtime 应用源码类型检查通过。
- Multi Runtime 原始配置包含测试的完整类型检查未通过：33 项诊断，包含代理测试夹具缺少 `refinementState` 及测试导入内核源码后触发的严格类型诊断；未位于本次修改的生产文件。完整日志 `/tmp/agentloop-first-answer-multi-types.log`。应用源码单独检查通过，不能据此把包含全部测试的类型检查标为通过。
- `git diff --check` 对本次文件通过。工作区已有其他改动，本次只修改上述首决/默认 Resolver 源文件、相应回归与本文。

没有涉及 data-agent；未修改原 Run、重启运行宿主、发布部署或调用真实模型。源码测试不等于宿主已加载候选。

## 用户手动真实模型验证

让实际宿主加载当前内核和默认 Resolver 构建后，使用原模型与原目录，新建会话分别检查“你好”、可直接改写/解释的问题、必须检索、指定方法不可用、真正歧义和记忆偏好建立。

分别检查四项，不能仅看最后一句答案：

1. 首决是否选择正确分支；足够的信息是否直接通过 `output` 提交完整答案；指定方法、来源、时间和记忆是否仍保留。
2. 答案候选是否原样进入正式执行提交和发布；无候选的 reply 不得伪装成已经完成。
3. `model.request.completed` 按 `purpose/phase` 分开计数。`auto_approve` 下自足直答期望只有一次生成；默认 advisory 可能有现有的独立建议审阅，需与重复生成答案分开统计。
4. 最终 Result、正式终态、HIL 或不可用方法错误是否与真实完成情况一致。来源工作应有真实读取回执，记忆保存应有真实保存结果。

是否提高真实模型首次选择率、在实际目录中是否稳定减少重复生成，仍须由这组手验确认；本地 fixture 不证明模型行为或性能收益。
