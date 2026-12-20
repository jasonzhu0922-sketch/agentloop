# Planner 首轮 Skill 与方法选择优化（2026-12-13）

目标是让 Planner 在首次决策时看见正确方法，选择一次，随后由既有 Runtime 契约落实加载入口、目录、动作工具和证据要求。保持 `agentloop.planDraft/v2`，没有新增必填协议字段、解析 objective 猜测授权或放开 Skill 目录权限。

## 失败证据与首个错误边界

原 Run `9ca156be-f269-4bdf-9ade-3ae206d2c9bf`、`66613736-d8d8-4cbb-be8a-73179c8333cf` 的请求相同：生成账套 5651、2026 年 10 月的禁入供应商报告并交付 DOCX。两者均已使用 PlanDraft v2。

- 包目录中存在四个已授权报告 Skill；首轮候选却只有 `enterprise-info-query`。
- `banned-supplier-report` 声明 `artifactKinds=[document,code,none]`。通用筛选把出现 `none` 当成了不能产文件，丢失了混合工作流的 document 模式；目录说明也有同样的歧义。
- Resolver 给出 `evidenceStrategy=none`、`sourceBinding.mode=none`；v2 编译器由此开放直接文件交付的省略方法路径。
- 两份草案在 objective 中写了绑定报告 Skill，却没有正式 `execution`。编译后 `skillIds=[]`，读取 `@skills/banned-supplier-report` 正确地被拒绝。执行随后扫描工作区和内部上下文，未收敛到业务动作。

## 实现

1. `run-service.ts` 将产物种类按可选模式处理：`none` 不取消同时声明的 document/presentation 等模式；只有单独声明 none 才是不能生产文件的工作流。保留同一 Skill 的无文件分析能力。
2. 小型已授权目录（不超过既有语义召回上限 12）完整进入 Planner，相关性推荐与可选目录分开。初始规划和用户补充后的重新规划共用边界；较大目录继续有界召回。目录刷新和平台实时授权仍检查当前包，发现不等于执行授权。
3. v2 候选中存在声明取数及来源证据能力的 primary_builder/source_provider 时，方法仍是未完成的真实选择，不由 Resolver 的 none 自动推成文件生成。模型在同次请求明确选择 Skill 或通用能力即可；候选不强制使用。没有此方法歧义的普通交付仍可省略 execution。
4. Planner 明确只在 execution 选择方法，objective 描述交付目标；继续复用既有 Skill 加载、根目录绑定、动作及来源证据推导。未新增第二套绑定字段或正文生命周期策略。
5. Report Agent 明确账套、期间是查询参数。`sourceBinding.mode=none` 表示不另绑定 Runtime 来源，不能证明业务数据已经提供。需要由 Skill 获取业务事实的报告使用 source_grounded；具体 Skill 留给 Planner 选择。业务语义留在应用知识中。

## 真实模型与业务结果

模型目录 revision 8。先分别向宝武 `DeepSeek-V4-flash-GC` 和百炼 `deepseek-v4.1-flash` 提供原请求，以及历史 source=none / 修正后 source_grounded 两种语义状态。最终四次均只用一轮 PlanDraft v2，选择唯一 `banned-supplier-report`，通过真实 Admission，绑定正确根目录。此项是首轮决策验证，不单独作为业务验收。

随后使用仓库 Report 模块、现有私有 Connector 配置、系统命令沙箱、隔离工作区和真实模型完成 Resolver → Planner → 执行 → 独立模型 Assessment → 注册交付。最终代码下结果如下，时间为一次样本的整体耗时，Token 包含全部阶段。

| 模型 | 隔离 Run | 状态 | 规划轮数 | 工具错误 | 时间 | input / output tokens |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 宝武 DeepSeek | aa479ae4-e6c8-4a47-ab0f-4aee43c37f74 | completed | 1 | 0 | 59.1 秒 | 211,953 / 3,123 |
| 百炼 DeepSeek 4.1 flash | 198c38ce-80da-4614-95ae-06cd3f799aa6 | completed | 1 | 0 | 41.1 秒 | 219,091 / 3,724 |

两者均只执行一次 load_skill、一次报告命令、一次产物验证和一次注册。回执为 `status=success,dataMode=live`，source_summary / record_counts satisfied，没有 caveated/failed 项。主报告及两个 DOCX 附件均生成，OOXML 主文档和内容类型可解析。未用工具错误消失代替正式 Run 完成。

这是有限样本验证，不代表供应商全面稳定，也不用于推断整体加速或缓存收益。历史失败 Run 原样保留，未重放其业务动作或修改终态。

证据：

- [首轮模型结果](../verification/report-planner-first-choice-20261213/live-planner-results.json)
- [宝武业务结果](../verification/report-planner-first-choice-20261213/live/model-74da0574/report.json)
- [百炼业务结果](../verification/report-planner-first-choice-20261213/live/deepseek-v4-flash/report.json)
- [验证汇总与源码摘要](../verification/report-planner-first-choice-20261213/validation-summary.json)

## 兼容性与验证边界

未删除类型、导出、工具或字段；既有 Plan/Step、Skill 包、Result、产物注册和历史读取协议不变。v1 草案继续原有编译路径，历史 Run 固定的 v1 不改成 v2。方法省略范围的调整只作用于 v2 新决策；显式通用能力选择继续合法。

Prompt 变更来自类型化 Skill/Runtime 目录和既有规划区块。没有新供应商参数、布局默认切换、正文释放或解析最终字符串推断来源。静态规则更新允许对应前缀失效；动态目录仍使用原布局。原生 Chat Completions / Responses 请求、代理布局和根目录读取消费均有覆盖。

| 检查 | 结果 |
| --- | --- |
| 内核构建；Multi Runtime / Local Runtime / Desktop 类型检查 | 通过 |
| 本次定向回归、普通交付省略、混合产物模式及目录说明 | 6 / 6 |
| Report 模块、两协议真实发送边界、目录授权与撤除、Prefix 代理 | 15 / 15 |
| 旧 v1 在 v2 宿主重开、恢复身份/保留步骤、Local 配置与布局 | 54 / 54 |
| Context / Prefix / 候选与来源召回较宽回归 | 84 / 99；15 项失败与修改前集合一致 |
| 草案和产物较宽回归 | 29 / 55；26 项失败与修改前集合一致，本次两条缺陷回归在基线失败、候选通过 |
| Skill 包回归 | 12 / 13；现有加载消息断言失败，基线同样失败 |
| Data Agent 通过 import hook 消费候选包的固定规划、Result 复用及布局 | 23 / 24；剩余并行读取历史呈现断言在修改前同样失败 |
| Data Agent 映射候选声明的类型检查 | 2 项错误，修改前相同：仍传入已不存在的 retainUnconsumedReads |

修改前比较在临时副本中撤销本次语义改动，保留工作区既有变更；未重置用户工作区。更宽测试有未通过项，因此不声明全套绿色或 Data Agent 整体兼容。

Report 验证走真实模块和内核消费链，但使用隔离状态，未验证线上 Router 分发、用户浏览器历史恢复或发布后的 Host 行为。Data Agent 未安装候选包、未重启服务、未进行真实语义查询业务验收。当前仅完成源码及候选构建，未发布、安装或重启线上 Runtime。
