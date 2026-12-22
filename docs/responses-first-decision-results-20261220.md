# Responses 首轮决策收口与验证记录

2026-12-20。首轮控制名后续已统一为 `submit_first_decision`，分支名为 `answer`、`methods`、`constraints`、`clarification`；独立语义解析保留 `resolve_conversation_turn`，步骤候选提交保留 `submit_step_candidate`。命名迁移的最新证据见 [命名记录](first-decision-naming-results-20261220.md)。以下保留本轮收口验证的历史样本。

针对 Run `5ff703a8-22cd-4369-aa5f-e0595ebb7094`：输入只有“你好”，两次模型响应均为普通文字、零工具调用，最终以 `PLANNING_ERROR` 失败。

## 目标与定位

首轮模型一次选择答复、方法、额外约束或用户澄清；Runtime 绑定后，交由原有准入、候选核验和正式交付处理。接口不得要求模型把同一个决定再做一次，也不能把未满足来源、文件或方法要求的普通文字自动当作成功。

同一百炼 `deepseek-v4.1-flash` Responses 端点的诊断发现：最终 HTTP 请求确实携带 `tool_choice: required`，完整首轮契约仍可能收到只有 message 的原始 SSE。复验中的 SDK 结果与上游原始事件一致。单工具与四个简单工具均出现过正确调用，因此没有证据把问题概括成所有 Responses 或所有多工具均不支持 required。

固定标记对照中，`instructions` 与末尾 system/developer 状态块可以共同生效，未发现指令被整体覆盖。明确措辞和阶段视图调整后，五次问候仍分别有四次、两次需要格式修正。保留这些失败结果作为收敛依据，停止继续叠加措辞，最终把互斥的首轮选择收为一个 callable。

## 阶段目标结构与实现

| 阶段 | 正式来源与原发送项 | 本次目标与生产/消费边界 |
| --- | --- | --- |
| 首轮选择 | 用户原文、Runtime 当前约束、授权方法目录；四个互斥控制的完整 schema | `first-decision.ts` 从既有答复、方法选择、语义解析与澄清定义派生四个 `oneOf` 分支，只提供 `submit_first_decision` 一个 callable；不新增第二套方法目录或执行授权 |
| 当前阶段视图 | Resolver 通用策略仍描述 mode、历史输入和“无工具澄清” | `formatConversationTurnContext` 为首轮提供当前单一响应契约；省去不适用的 reply/source 入口策略；控制列表从实际定义派生。历史、有上传、目录或已回答 HIL 的独立解析继续使用各自契约 |
| 语义字段 | mode 的业务含义主要在独立 Resolver Prompt；首轮缺少“方法不可用不改变交付要求”的字段语义 | mode 的含义移入对应 schema 字段；文件清单在 `RESOLVER_TASK_INTENT_SCHEMA` 明确独立于输入和方法可用性。移除重复的旧 mode Prompt 指令。真实模型中曾丢失 DOCX 的拒绝样本保留在验证目录 |
| 候选承接 | 首轮 candidate 原来按 `submit_step_candidate` 原始调用再次识别 | 首轮拥有者验证 `/output` 后，生成已选择答复的 `ModelResponse` 候选投影。执行消费其正文，不伪造第二次原生工具调用，原模型 Action 保持原样。沿现有单步准入、核验与发布路径提交一次 |
| 失败修正 | 无工具响应被丢掉；下一轮只看到泛化错误 | `resolverRepairMessages` 保留未执行的原始文字与调用列表，明确为拒绝诊断。首轮拥有者报告缺少控制提交并负责有限修正；连续无进展仍停止 |
| 模型适配 | JSON 完成响应可能隐式重生成；Responses complete 的内部 SSE 被记作外部 sink 输出 | 已完整完成的响应统一原样交给负责阶段，不在 transport 隐式重做业务决定。complete 不传伪造 sink；收据区分原始增量与外部发送。网络/HTTP/超时等传输失败继续遵守既有重试边界 |

模型第一次面对的选择没有新增阶段、模型调用、状态表或持久化协议。首轮的 `submit_step_candidate`、`select_methods`、`clarify_goal` 独立 callable 已退出该请求；执行阶段的候选提交、工作变更与独立解析所需控制继续按各自职责提供。候选、方法与澄清分支的额外字段、跨分支混合的方法选择、非法方法 ID 和旧首轮并列调用均明确拒绝，语义字段继续交由现有绑定器完整核验。

## 兼容与布局

公共类型与导出、模型配置、授权、Action/Result、事件和正式历史事实保持现有拥有者。模型侧首轮 callable 集合发生变化，Multi Runtime 的首轮合成模型夹具已同步迁移。普通语义解析分支保持原有合法字段；历史、有上传、固定应用和自定义 Planner 路径仍使用实际适用的解析入口。没有回写历史 Run、清库或重放业务动作。

`AgentLoopOptions.firstCandidate` 的现有字段由 RunService 唯一生产，改为消费已验证的答复投影；仓库当前实际调用方已核对。它不再接受旧的首轮原生候选控制作为新入口。候选只在本次已准入的单步工作中消费一次，不跨重启复用未提交响应。

Runtime 的 promptLayout 与 provider/model 配置均未切换。Chat Completions 与 Responses 的实际 SDK HTTP 请求均覆盖 `stable-prefix-v1`、`history-prefix-v1`，核对单一首轮工具、方法枚举、当前状态、高权威尾部以及一次修正后的稳定 instructions。没有用缓存命中替代交付验收，也没有测量或宣称本次缓存收益。

## 验证与边界

完整内核共 2,259 项，2,257 项通过、2 项跳过、0 失败，见验证目录 `kernel-full.log` 与 [机器结果](../verification/responses-first-decision-20261220/kernel-results.json)。单入口回归覆盖立即答复、方法选择、非法和遗漏 ID、混合调用/分支、旧首轮控制拒绝、真正的用户澄清、未执行响应承接、无重复查询、文件和强制方法要求、两个 HTTP 协议与两种布局。SSE 回归分别核对 complete 的零外部回调与 streamComplete 的真实外部输出，完整响应均只生成一次。

一次完整检查遇到既有计时测试 `headersToFirstRawChunkMs >= 5` 波动，单独复验通过；日志保留为 `kernel-timing-failure.log`。另一次发现稳定知识测试仍在固定 Prompt 中查找已迁入 schema 的 mode 说明，已同步迁移到字段来源的结构断言。

隔离候选内核编译通过。Local Runtime、Desktop、Multi Runtime 与 data-agent 的生产源码候选类型检查通过。三个宿主候选消费测试共 93 项通过（Multi 12、Local 33、Desktop 48）。Multi Runtime 含全部测试的类型检查仍有 32 个诊断，安装包基线有 31 个；包括源码严格检查、可选操作调用，以及候选包与安装包混用产生的私有类型身份冲突。data-agent 全量候选检查仍有 12 个旧测试接口/包身份诊断，安装包基线有 51 个，未在本任务迁移旧 `repairDirective`、`maxExploratoryPrimarySteps`、`replayPolicy` 测试。两个全量测试编译边界均未标为通过；data-agent 真实查询和外部数据源未验收。

最终真实模型验收使用配置中的 `model-906bf7da`、`history-prefix-v1`、`auto_approve`，全部使用独立临时状态与合成数据，没有调用用户业务系统。结果见 [live-results.json](../verification/responses-first-decision-20261220/live-results.json)：

| 样本 | 最终观察 |
| --- | --- |
| 五次问候/致谢，目录中仍有可选业务能力 | 全部正式完成；首轮控制修正 0 次，业务读取 0 次。三次共 1 个模型请求，两次先提交 reply 工作再生成答复，共 2 个请求 |
| 稳定知识问答 | 1 个请求完成 |
| 合成余额 | 3 个请求完成，数据源只读取 1 次，答案 4279 |
| 指定不存在的服务生成 DOCX | 1 个请求保留 DOCX 与指定服务，仅报告真实 `CAPABILITY_UNAVAILABLE`；按样本预期失败，没有伪报交付 |
| CSV 全部行合计 | 结果 83；6 个请求，过程中有 1 次候选拒绝，最终业务正确 |
| 上轮已正式交付 Markdown 转 HTML | 5 个请求，1 次语义字段修正；HTML 正式交付，两个原始数值均保留。未验收视觉美观 |

这些是有限样本，不能推导所有模型、服务或任务的成功率，也不能承诺所有问候都只需要一个请求。代码、候选包和隔离业务验证已完成；当前运行服务未替换、未重启，实际部署后的在途 Run 与整组重开尚未验收。

复验入口：

```sh
npm test --workspace packages/agentloop
node verification/responses-first-decision-20261220/verify-consumers.mjs
node packages/agentloop/scripts/verify-first-decision-live.mjs model-906bf7da --greetings
node packages/agentloop/scripts/verify-first-decision-live.mjs model-906bf7da
node packages/agentloop/scripts/verify-first-decision-live.mjs model-906bf7da --constraints
node packages/agentloop/scripts/verify-first-decision-live.mjs model-906bf7da --followup
```
