# 首次决策控制命名迁移

2026-12-20，接续 [Responses 首轮决策收口](responses-first-decision-results-20261220.md)。本次把模型可调用控制、schema 分支及澄清字段按实际职责命名，并同步当前生产者、诊断、测试和文档。

## 当前契约

| 位置 | 当前名称 | 职责 |
| --- | --- | --- |
| 首次决策的唯一 callable | `submit_first_decision` | 提交尚无正式 Step 时的首次决定 |
| schema 分支 | `answer` | 提交完整、自包含的文字答复候选，正文在 `/output` |
| schema 分支 | `methods` | 选择可用 Skill、能力和取证策略 |
| schema 分支 | `constraints` | 解析交付、时间、指定方法等需要正式绑定的用户要求 |
| schema 分支 | `clarification` | 对阻塞当前工作的目标或对象歧义请求用户决定 |
| 独立语义解析的 callable | `resolve_conversation_turn` | 历史、附件、目录、HIL 等需要独立解析时提交正式语义选择 |
| 正式执行步骤的 callable | `submit_step_candidate` | 提交当前 Step 的候选与已准入产物绑定 |

四个分支仍由原有定义派生，分支名是 `oneOf` 的 title，没有新增需要模型重复声明的分支参数。原参数含义、方法枚举、来源与权限准入、候选和交付链路继续由原拥有者核验。

`firstDecisionOptions.read` 对首次响应始终给出决定或定位到当前入口的反馈。旧 `resolve_conversation_turn` 即使携带合法语义参数，也不能绕过首次入口校验并落入独立 Resolver 的解析路径。独立解析阶段仍使用其正式名称；执行阶段的候选控制不改名。没有增加旧名别名、双写或兼容探测协议。

## 澄清字段冲突

真实模型验证发现：分支改为 `answer` 后，澄清原有的可选参数 `answer`（实际描述 choices、确认标签或原始文件数量）与答复分支重名。模型把“三角形有几条边”编码成了让用户选择答案的澄清请求，甚至说明本来无需澄清。这是命名与参数作用不一致导致的具体回归。

已将该澄清参数统一改为 `responseFormat`，由 `planning-input.ts` 的同一份定义供首次 `clarification` 分支和独立 `clarify_goal` 使用。Runtime 继续编译原有 `HumanLoopRequest.responseSchema`，等待事件、回答入口、选项 ID 和文件上传约束不变。旧模型参数 `answer` 不作为别名接受。已有正式 HIL 请求按已编译记录继续读取。

没有针对问候或常识题增加关键词分类。回归核对完整答复仍在 `/output`，真正的选择题/确认/文件补充由 `responseFormat` 进入正式等待。失败样本保留在验证目录，后续模型验证与此边界分开记录。

## 当前生产者与验证

模型入口按实时提供的控制识别首次决策与独立解析。已同步内核合成模型、Local Runtime、Desktop、Multi Runtime 的相关夹具、等待条件和真实模型脚本；测试中的当前两个阶段名称不构成产品旧协议桥接。当前应用源码没有硬编码原首次入口的执行分支，data-agent 自定义规划入口仍按自身适用的独立解析路径工作。

Chat Completions 和 Responses 的 HTTP 请求覆盖两种现有布局，断言首次仅提供 `submit_first_decision`，分支名准确、方法 ID 仍来自授权目录、澄清不再含 `answer` 参数，并验证旧入口拒绝后可以改用新入口完成。Runtime 的 promptLayout、指令权威、来源和授权契约未切换；工具名变化允许缓存前缀按新定义重建。

机器证据位于 [命名验证目录](../verification/first-decision-names-20261220/)：标准内核结果、全部测试文件结果、候选应用类型检查、宿主消费测试及真实模型合成验收分别记录。当前服务未替换、未重启，没有重写历史 Run 或重放业务动作。
