# 意图、恢复与初始规划契约优化（2026-12-05）

工作区 `/private/tmp/agentloop-kernel-planning-main-20261205`，直接在 main 上分阶段提交。基线 `950a1fe`。原主目录的多 Agent 平台分支及未提交内容未改动。

## 第一阶段：正式输入的期间继承

首次断点：resolver 已选中失败导出目标，但其用户原话没有期间。正式输入 Result 的生产者已有准确期间；旧实现先校验失败目标原话，后继承 Result 期间，导致合法候选反复被拒。这属于 Runtime 对已有身份和事实的保存边界。

现在先校验 Runtime 发出的候选身份，再沿已授权 Result 的输入/生产者关系取期间。原始用户输入仍在 Run；模型解释仍为 effectiveGoal/taskIntent；计算边界保留 temporalScope 及原 clock/specification；新增可选 temporalScopeInheritance 单独记录 Result、生产者、期间来源和路径。重复提交旧 specification 时验证后沿用原区间，不按新时钟重算。没有扫描任意历史输入。

新增可选 scopeChanges（dimension、最新用户原话 sourceQuote）表达期间、主体、口径、刷新变更；与旧 Result 当作新范围或纯 continue 冲突时明确拒绝。旧事件可不含新字段。旧适配器、工具名称和发布 Result 身份不变。

合成复现先失败，修复后查询→导出失败→重做一次 resolver 即进入规划且同 Result/期间不变；新期间、主体、口径、刷新路径保持当前解释。conversation-reconstruction 与 runtime-result-contract 共 45 项通过。build:kernel 通过。conversation-workspace 两项失败已在未修改基线复现（prior artifact reply、resource-free artifact 的旧预期），不计为本次通过。

## 验证边界

尚未完成其余阶段、真实模型对照及消费应用验证，不代表业务验收。禁止据此安装、重启或发布任何应用，也不推送远端。

生产含 main 之外的模型流重试：现有隔离目录 `/private/tmp/agentloop-model-stream-retry-20261205` 的 agent-loop.ts / run-service.ts 尚有未提交差异。本轮保留，发布前必须与实际生产归档逐项比较，不能仅从 main 打包并假定已包含上线能力。
