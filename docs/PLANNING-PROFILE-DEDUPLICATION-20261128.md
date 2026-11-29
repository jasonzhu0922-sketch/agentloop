# 规划画像单一提示投影（2026-11-28）

## 契约与改动

在同一次正式 Planner 调用中，规划阶段的完整 operation profile 数组只由 planning_context.taskProfile.operations 呈现。保留全部规划规则与成功证据，保留 system 的原有画像投影、Runtime 权威链和阶段职责。

- 删除 planning_context.operationProfiles 完整数组别名。operationProfileCatalog 的分类命名空间与 ID 清单继续保留。
- 不再在 planning_context 之后追加相同的 dynamic_prompt_context。
- 从现有 formatDynamicPromptContext 提取 projectTaskProfileForPrompt，规划上下文复用原有安全投影。practices 只投影 id/version/contentHash/reason；完整 guidance 在原有 system 位置保留，canonical intent 与 planning.profile.created 仍保留完整不可变 selection。
- 执行、评估、压缩阶段的 formatDynamicPromptContext 序列化结果保持一致。本轮不优化这几个阶段。
- 不增加运行时字符串比较、引用池、摘要、权限状态或新的提示协议。

首个重复边界是 planningRuntimeContext 直接序列化 taskProfile 的多个别名。本次在该边界确定唯一拥有位置，没有删除画像规则或重新解释用户要求。

## 回归

新增 planning-profile-projection.test.ts 共 12 项，加入默认 kernel 套件：

- 无画像、单画像、双画像（数据分析加来源获取、数据分析加文件制作）、网络研究，分别覆盖 practices 开/关。
- 每条规划规则原样存在一次；完整数组与正式画像目录投影一致。
- practices 元数据与 guidance 的职责分离；canonical state、事件与输入对象保持完整。
- 同一规划契约重试、用户修订、已接受 HIL 答案、历史消息和序列化恢复输入保持一致，规划结果仍通过 Admission。恢复输入检查不等于进程崩溃恢复验收。
- 四种生命周期阶段的动态上下文继续使用原有内容与字段投影。

| 验证 | 结果 |
| --- | --- |
| 规划、来源约束、能力恢复、文件 Skill、扩展、画像等相关测试 | 99/99 |
| 模型传输、证据投影/引用、Skill 生命周期、Round 和输入恢复边界测试 | 190/190 |
| build:kernel | 通过 |
| 根 typecheck（包含 Desktop、multi-runtime） | 通过 |
| git diff --check | 通过 |

没有重跑完整内核套件；以上结果不代表此前完整套件的既有失败已修复。

## 请求体对照

以本轮修改前保存的 Planner 源码和修改后源码，分别对同一 TaskSpec 组装请求：5 种画像组合 × practices 开/关，共 10 对。核验仅发生预期字段删除与投影迁移，其他上下文、systemPrompt、messages、tools、toolChoice 和输出上限一致。

再通过实际 Chat/Responses SDK，分别使用 system/user-envelope 两种上下文放置方式，得到 40 组请求体对照，全部通过；fetch 被本地 fixture 截获，没有联网。

以下仅列 Chat/system 的受控样本：

| 画像组合 | practices 关闭：减少字符 | practices 开启：减少字符 |
| --- | ---: | ---: |
| 无 operation profile | 608 | 1,017 |
| data_analysis | 6,668 | 7,077 |
| data_analysis + artifact_build | 10,750 | 11,159 |
| data_analysis + source_acquisition | 8,818 | 9,227 |
| web_research | 1,652 | 2,061 |

这些是固定测试任务的完整 SDK 请求体字符数变化，不是线上分布、真实 token、费用或耗时；不可与先前 37 个规划样本的中位数混用。system 中原有高层画像仍保留，所以“单一投影”特指规划上下文里的完整画像及规划规则，不声称整个请求中的每一个画像字段都只出现一次。

模型语义行为、冷暖缓存费用和真实业务 Run 级收益尚未做真实模型 A/B。

## 变更与证据

产品源码仅修改 src/planning/planner.ts、src/runtime/dynamic-prompt.ts。新增回归文件，并在 scripts/run-test-suite.mjs 注册。共享工作区已有的其他修改保持原样。

证据目录：.workspace/planning-profile-dedup-20261128/，包含修改前副本、相对本轮起点的 diff、10 对正式请求、40 组 SDK 对照、测试/构建/类型检查日志。

未 commit/push、未发布或更新 data-agent/report-agent 的安装包、未重启服务或安装 Desktop。
