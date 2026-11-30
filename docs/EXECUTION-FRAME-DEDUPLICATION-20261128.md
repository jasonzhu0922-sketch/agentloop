# 执行框架提示投影去重（2026-11-28）

## 契约与实现

在正式执行循环发送模型请求前，对 LoopStepFrame 做专用模型投影，移除有明确保留来源的两处完全相同副本。运行时完整策略决策、公开内存类型、授权、证据、评估、预算和收敛逻辑保留。

改动位于 src/runtime/step-execution-strategy.ts 的 projectLoopStepFrameForPrompt，以及 src/runtime/agent-loop.ts 的框架序列化调用处：

1. 当 currentStage.toolUsePolicy 与同一框架的 currentDecisionView.instruction 完全一致时，模型投影只保留后者。
2. 当框架 projectionIntent 与 decision.promptProjection 序列化内容完全一致时，模型投影移除前者；ContextAssembler 继续通过独立 prompt_projection_policy 块呈现完整策略。

这是两个已知字段的精确冗余消除，不是任意文本扫描或通用引用池。比较不成立就保留原内容。对象键顺序不同可能保守保留副本，不会为追求缩减而忽略内容差异。

以下语义继续存在：

- 收敛阶段独有的完成候选指导、允许有界读取和必需缺失证据获取的提示。
- 没有 currentDecisionView 时，首次行动、已有观察、workProductContext 和旧 evidence state 分支各自的 toolUsePolicy。
- 自定义策略中不同的阶段指令或 projectionIntent。
- currentDecisionView 的完整身份、决策依据摘要、契约、结果绑定、评估缺口、产物版本和原始指令。
- 内存中的完整 LoopStepFrame 和 StepExecutionDecision，以及 ContextAssembler 的实际大结果投影策略。

执行画像、评估意图去重未包含在本轮。之前完成的规划画像优化保留。

## 验证

新增 execution-frame-projection.test.ts 共 13 项，注册默认 kernel 套件：精确副本恢复、输入不变、收敛有/无视图、无视图各分支、自定义差异、序列化恢复，以及正式循环的普通执行和工具回执到收敛路径（含 streaming 入口）。测试中的实际领域工具只执行一次，其原始结果在下一次请求保留。

| 检查 | 结果 |
| --- | --- |
| 执行框架、策略、上下文、当前决策、收敛、决策生命周期和历史投影 | 148/148 |
| 扩展边界回归：规划投影、SDK、评估投影/引用、Skill、Round、输入恢复、recovery transcript、work-product replay | 142 项：140 通过，2 失败 |
| 修改前执行循环的同一 replay 文件对照 | 4 项：2 通过，同样 2 失败 |
| build:kernel | 通过 |
| 构建完成后根 typecheck，包含 Desktop 和 multi-runtime | 通过 |
| 本轮目标文件 diff --check | 通过 |

两项失败是 work-product-replay 的 fixture a/b：空模型回复后的终止错误与既有断言不符。修改前保存的 agent-loop 源码也报告同样的 two empty completion responses 错误，未更改断言、跳过测试或以成功替代。该对照只证明在本次保存的循环基线上已复现，不声称排除所有共享依赖的影响。未重跑完整内核套件。

一次并行 build/typecheck 中，build 清理 dist 时消费者出现 Cannot find module；依赖构建完成后按顺序重新运行根 typecheck 通过。中间日志保留，最终以 typecheck-after-build.log 为准。

共享工作区在本轮期间还有其他 agent-loop.ts 编辑（修复状态候选文本、prepare-rejection 参数签名等）。本轮只添加模型投影 helper 的 import 和序列化调用，未回退或混入这些编辑。全仓 diff --check 另报两个非目标 index 文件的尾部空行；本轮目标范围通过，未改动其他人的空白。

## 输入收益与对照

对既有研究语料的 64 个执行快照复核（包含 1 个预算拒绝候选）：61 个发生缩减，每请求减少 1,815–2,027 个编码字符，中位数 2,027；其余 3 个没有目标块或无需变更。逐项验证被删值可由保留来源恢复，消息、工具、system 和其余上下文保持不变。

以本轮开始保存的 agent-loop 源码与修改后源码，在相同 canonical state、工具和受控模型回复下执行正式循环：有/无 canonical context，各 2 回合，共 4 对请求。普通执行带当前决策时移除两项；收敛和无视图分支只移除相同投影策略，保留独有 toolUsePolicy。工具实际执行次数均为 1。

这 4 对请求经过 Chat/Responses SDK × system/user-envelope，共 16 组请求体对照全部通过：原始消息、system 提示、工具 schema、工具选择与输出上限一致，除两处明确字段外的上下文一致。fetch 由本地 fixture 截获，没有网络请求。

在本次较小的正式循环样本中，普通执行带视图减少 1,815 字符；收敛/无视图请求减少 314 字符。不同上下文大小下收益不同，不能把前者当作每个执行回合的固定节省。

以上均为编码字符与结构验证，不是 provider 真实 token、缓存后费用、模型质量、重复调用率或耗时证明；真实模型 A/B 尚未执行。

## 文件与生效范围

本轮源码改动：src/runtime/step-execution-strategy.ts、src/runtime/agent-loop.ts。新增 tests/execution-frame-projection.test.ts，更新 scripts/run-test-suite.mjs 注册。

证据目录 .workspace/execution-frame-dedup-20261128/：修改前源码、相对起点 diff、corpus-verification.json、paired-invocations.json、wire-verification.json、执行/扩展回归、修改前 replay 对照和构建/类型检查日志。该目录被 Git 忽略。

未 commit/push、未更新 data-agent/report-agent 安装包、未重启服务、未安装 Desktop。
