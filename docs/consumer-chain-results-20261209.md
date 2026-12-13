# AgentLoop 消费链完善结果（2026-12-09）

## 结论

已完成内核修复、隔离消费方集成、兼容构建和受控真实 Run。未完成 data-agent CSV 的完整 `execute → inspect → export → register` 业务验收：最终样本在 Planner Human Loop 等待，尚未执行工具。不能据此宣称文件链路、整体业务正确率或真实 Run 性能通过。

原 Run `2a5ba211-f3cf-49cd-8e33-644b4d5622c2`、data-agent 原依赖、监听 8810 的 PID 71995 和业务数据库均未修改。所有新 Run 使用 `/Users/zhujun/coding/agentloop/outputs/consumer-chain-20261209` 下的隔离副本。报告数据、事件、原始响应、包清单和失败样本均在此目录保存。

## 修复和契约

- `ContextAssembler` 的普通压缩投影复用 Decision Working Set 的生命周期。当前证据承接的内容不重复常驻；仍未承接的失败、unknown、副作用状态、partial/continuation 等控制边界保留原生交换。每个交换仍按原调用与结果配对；不把失败之后的整段历史钉在窗口中。摘要作为历史索引，并明确服从精确已提交事实。
- resolved observation 使用既有语义项的 `resolves` 生命周期退休旧的失败正文；unknown 副作用仍保留原生交换与恢复边界。未创建第二事实库或新重试系统。
- 可信 observation adapter 在输入捕获边界提供失败指纹。等价键由工具名、参数、依赖内容版本、来源授权范围及 Runtime actor/Run 共同确定；调用句柄、Result ID、路径和采集 fence 不形成新进展。publication 目标纳入执行指纹，避免把不同写入目标合并。生产者伪造的 observation 字段不参与该判断。
- 成功 observation 的进展比较忽略单独变化的 status 选择，比较同一可信请求下非 status 的实际选择内容；既有 synthesis/reviewStalledWork 负责无进展收敛。零、NULL、false、空集保持原内容语义。
- temporal correction 测试覆盖规范范围错误而来源覆盖正确的情形。经现有 Recovery 修正范围和版本，保留来源证据，不重新执行正确查询。
- ModelPlanner 对重复 target ownership 和 source-grounding Admission 错误给出原 draft 字段诊断，进入已有精确字段修正协议，保留其他步骤、依赖和 target 支持义务。最终 CSV Run 仍未通过修正闭环，见坏样本。
- `candidate.approved` 与公开终态事件传递 `approvalPolicy`、`assessmentMethod`、`skillQaPerformed`；Desktop 和 data-agent 进度把 auto_approve 显示为“允许提交、未做业务核验”，模型评估显示为模型评估，旧事件显示为“获准提交”。没有恢复旧评估器或增加第二评估路径。
- 模型调用成本审计脚本从已持久事件统计各阶段 provider usage，并把 prompt composition 估算作为互斥分量；缓存输入是总输入子项，未报告不当作零。诊断另外记录 Native Result 与 Runtime context 的精确字符串重叠，不推断语义重复。

未修改业务指标、来源、SQL、SKU、单位、产品粒度、目录语义或样本专属流程。

## 精确依赖与兼容验证

本轮开始的 HEAD 为 `eaeb7d72e2b86b544424964961321c1d651954a8`。原工作区含其他任务的已修改和未跟踪文件。本轮从该 HEAD 建立隔离源码快照，只叠加 manifest 中逐文件 SHA256 的审查文件，不含并行的 `source-intake-service.ts`、其他 agent-loop 同文件修改、其他 UI/附件/PDF/ZIP。

最终内核归档：

- SHA256：`bea78ec4080e88950331b7e48e01582f62637ff866fd321ac589efba213181fe`
- 隔离消费者实际模块：`outputs/consumer-chain-20261209/data-agent-consumer/node_modules/@zhujun/agentloop/dist/index.js`
- 实际 dist SHA256：`6487f9a6a5c7570a3ce7db64fd4b93bb0dbeace4bb7ed01c2ed790126561467b`，与归档中的 dist 字节一致。
- data-agent typecheck 通过；最终包 MCP/导航/领域消费定向回归 39/39 通过；审批展示回归 13/13 通过。
- Kernel、Local Runtime 和 Desktop 构建通过。Local 配置重开、Multi Runtime Prompt Proxy 的布局和实际请求兼容回归 26/26 通过。
- 全量 kernel 1298 项，1243 通过，53 失败；与同环境 HEAD 基线相比无新增失败，解决 1 个既有失败。Unit 657 项，641 通过，16 失败；失败集合与基线相同。针对压缩、MCP/Result Store/真实分页续接/恢复、身份、时间纠正、评估及两种 prompt layout 的最终定向组 152/152 通过。
- `git diff --check` 对审查文件通过。完整日志及差集见 `outputs/consumer-chain-20261209/`。

原始工作区没有执行 `npm install`、kernel 更新脚本、打包全脏工作区、服务重启、发布或提交。原 data-agent 服务仍加载其旧包，没有安装到该进程。

## 回归和边界

实际压缩测试将已提交 `source_unbound` 失败置于大量普通历史之前，给 summarizer 一个格式正确但声称 SQL 成功、来源绑定且无 blocker 的摘要。压缩后失败状态和结果引用仍在模型下一次输入。MCP/native × 两种布局的 Result Store 测试还检查了 0/NULL/false、原始 SHA、精确 continuation 参数、事件重建及 Chat Completions/Responses 发送体。

身份测试覆盖同版本换 opaque handle、真实 selector/source authorization/version 变化、不同 publication 目标、伪造 producer identity、同状态无新内容、persisted failure guard 重建。相同可信输入跨 RunLoop 重启后仍触发原 failure budget；该机制没有声称跨进程 exactly-once。

恶意摘要的真实 MCP 提交/Result Store/恢复/压缩测试覆盖 failed、unknown、partial preview、未开始的 prepared 结果，以及未登记事实。续接仍映射到该 MCP server 实际暴露的工具名。auto_approve/model 展示和真实 `candidate.approved` 事件传播有独立回归。

## 真实 Run 样本

三个 Run 使用隔离副本、demo 场景、同一个显式模型 key `model-3eba18f1`（配置的 DeepSeek-V4-flash-GC）、MCP v1、history-prefix-v1、`assessmentMode=model`。候选与基线应用源码和目录快照一致。模型 token 有供应商事件 usage，cache 字段按子集报告。

| 样本 | 结果 | 证据 |
| --- | --- | --- |
| 旧内核基线，对话问题 | completed，141.967s，12 个已完成模型请求，7 次工具调用；答案为温度传感器 标准型-041，288，已完成订单口径 | SQL 保存结果 1 行；日期参数 2026-07-01 至 2026-08-01；两次统一 model assessment 通过。答案没有单位，不能作业务数值完整验收。输入 605,336，输出 5,648，cacheRead 196,608。 |
| 候选内核，Skill 未显式点名 | failed，144.986s，13 个模型请求，6 次工具调用。模型提交 entity-only binding_refs，应用抛 EntityBindingError，MCP 包装为 gateway 503；未执行 SQL | 失败 Run 完整保留。误导性的 gateway 分类属于应用边界；不是数据库连接故障证据。输入 503,610，输出 6,267，cacheRead 139,264。 |
| 候选内核，完整 Skill，原对话问题 | completed，245.647s，20 个模型请求，12 次工具调用；SQL 三次，结果均为同一 288 行；答案包含年份、范围、来源和“已完成订单”口径，但最终文本混入内部执行叙述 | 两次 model assessment 通过；其中最后评估有 QA。回答的事实范围可核对，表达质量未通过。输入 1,333,492，输出 9,564，cacheRead 57,344。 |
| 候选内核，CSV 双目标 | Planner 两轮都重复拥有相同 target，Admission 拒绝；确认后重试仍失败 | 未执行工具，没有文件和登记证据。坏样本保留。 |
| 带精确 target 诊断后，CSV 双目标 | 重试仍产生无效计划/字段格式，进入 planner confirmation Human Loop | 仍未执行工具。表明现有模型修正契约仍需完整应用消费路径验证。 |

所有相对日期 Run 的 canonical scope 均为上海时区 2026-07-01 至 2026-08-01。基线和完整 Skill 候选的 SQL 参数相同，没有为提速改变业务口径。样本提示模型/Planner 随机性很高；单次延迟没有性能结论。原历史 Run 约 2,014,153 input / 9,037 output、26 个模型完成事件、22 次工具调用，只作历史基线，不与异问题的文件 Run 混算。

真实文件链 `execute → inspect → export → register` 未通过验收：目前两个文件 Run 都在 Planner/HIL 阶段停止，未生成 CSV。原问题因而尚未完成全部交付要求。下一步应修复 planner 字段纠错的真实消费者协议或更换同授权模型后，重新执行隔离 Run，逐字节核对 CSV 与保存的 288 行来源结果及 registration snapshot，再跑多个文件/答案 Run。

## 安装、进程和发布状态

最终包只安装在隔离消费者，未安装进原 data-agent 的 node_modules。隔离 Run 明确记录模块路径、dist SHA、运行时 loop 函数 SHA、服务启动记录和 request/usage；候选与旧包对照都不触及原服务。未重启原服务，未发布，未推送或提交，未迁移历史 Run。没有生产业务验收。
