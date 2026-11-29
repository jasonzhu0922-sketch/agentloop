# Skill 正文与动作生命周期一致性

日期：2026-11-28。依据 data-agent/docs/kernel-skill-lifecycle-instructions-20261128.md。

## 契约与第一处断点

每次执行模型请求中，只要依赖 Skill 的动作可调用，该加载实例的确切操作正文就必须存在于本次模型输入。历史 loaded 只用于追溯和评估，不等于当前 active/callable。

旧链路有两个互不一致的投影：ContextAssembler 根据 load_skill 消息是否留在原生消息尾部发出 expired；deriveSkillLifecycle 根据已确认的加载事件维持工具选择。压缩在 materialize 之后发生，工具闭包仍可执行，正文却已离开模型输入。

本次采取优先方案：当前选中正文由已确认加载 Result 恢复，在 Runtime context 的 active_skill_instructions 中保留一次。它是预算内的当前操作上下文，不是所有历史 Skill 的永久 system prompt。历史交流仍可压缩；已切走的正文不会恢复。

## 同一身份投影

runtime/skill-activation.ts 从同一批确认事件派生 active、loaded、instructions、reloadRequired。

- 要求唯一成功 tool.completed、唯一成功 tool.result_committed、可信 loader 的 skillActivation/v1、精确 actor/Run/Plan/Step/Skill/contentHash/packageHash。
- activationId 使用该次已确认 load_skill 的 toolCallId。排队动作不能借同版本下一次加载的激活权执行。
- 正文只取成功完成事件里的原始 result，并和同 call 的 resultSha256、resultCharacters 对照；不从新版本文件、stdout、摘要、名称或 resultPreview 推导。
- 有历史加载事实但缺正文、缺摘要校验字段或校验不符时，不暴露动作；skill_reload_required 给出确切的 load_skill ID 入口。
- 当前安装身份或 owner/授权不符时不激活；历史后继失效不会复活前驱。
- loaded 保留既有按 Skill ID 的历史使用投影；它不再被当作当前正文来源清单。

## 状态转移

| 事件/边界 | 当前正文与动作 |
| --- | --- |
| 首次加载成功并确认 | 同一精确实例同时可用 |
| A → B，省略 retainSkills 或 [] | 只保留 B 的正文和动作 |
| B retain A | 同时保留 A/B 的原加载正文及动作 |
| 同版本重新加载 | 新 activationId 替代旧实例，旧排队闭包拒绝 |
| 加载失败或未确认 | 前一有效状态不变 |
| 历史 load_skill 交流被压缩 | 当前正文继续受保护；不产生 activation.expired |
| 正文丢失/校验失败 | 动作关闭，提供精确重载入口 |
| 正文超出可用上下文 | MODEL_ERROR 显式失败，不丢正文继续请求，不自动循环重载 |
| 精确失效事件 | 只卸载完全匹配的当前实例，loaded 仍可追溯 |
| 重启/恢复 | 重放确认事件恢复同一正文、实例和目录；不读当前文件替代 |

新的精确失效事件为 skill.activation.expired，data 必须含 schema=agentloop.skillExpiration/v1、activationId、skillId、contentHash、可选 packageHash、actorUserId、runId、可选 planId/stepId，作用域必须完全相等。迟到旧实例事件、跨作用域事件不能卸载后来实例。事件在 agent-loop 确认提交链和 recovery-transcript 同时消费。

旧 name/contextEpoch/reason=load_skill_result_compacted 事件只证明历史正文消息被移出，缺少实例身份，不能猜测回填或卸载同名当前实例。升级恢复时只在完整已确认 Result 可校验的情况下恢复正文；否则关闭动作并要求正常 reload。低层只处理消息的 ContextAssembler 用 context.skill_body_omitted 记录消息省略，不再声称撤销动作授权。

## 请求与执行链

ContextAssembler 将当前正文序列化为损失为零的 JSON，转义 XML 边界字符；原生 load_skill 工具消息投影为可追溯 receipt，避免重复正文。canonical messages 和 Result 完整保留。

assembleForModelStep 在普通 assemble、候选错误修复、checkpoint 后检查当前身份及授权目录。发生变化后重新 materialize 正文、工具目录和派发入口；最多三个稳定化尝试，持续变化明确报错，不无限重组。

ToolRegistry 在开始策略检查前、异步插件和 preflight 后、真正 execute 前复核当前授权、作用域、版本和 activationId。尚未开始的旧动作记录 not_started。已开始且已成功的动作保持真实完成回执，不伪装成未执行。

## 观测口径

context.assembled/context.compacted 记录精确实例、正文 sha256、sourceToolCallId、字符数、protected_runtime_context 驻留方式和 contextEpoch；不额外写入正文。

model.request.started 关联 contextEpoch/contextRevision。contextComposition.skillInstructionDiagnostics 指明正文新位置与精确身份。原 componentCharacters.skillResults 仅计原生 load_skill receipt；当前正文已属于 runtimeContext，不能再用 skillResults=0 推断正文缺失，也不能重复加入总计。

## 复现与验证

两个非 data-analysis Skill 的普通/流式受控 fixture 在修改前四项均失败：已经跨过加载交流的压缩边界，动作仍可见而精确正文为零。reproduction-before.log 保留断言。修改后验证正文解码精确相等且只出现一次，动作真实执行成功。

目标矩阵覆盖：默认切换、显式组合、同 Skill 重载、加载失败、反复压缩、完成修复压缩、普通/流式请求、组装中/检查点/错误修复时撤权、异步 preflight/plugin 间重载、排队旧动作、已开始效果回执、owner/Run/Plan/Step/ID/hash 隔离、精确与旧格式失效、提交截断恢复、缺正文关闭及重载恢复、大正文和多个保留 Skill 超预算。

真实 Run e0bda827-b31a-4886-9600-b608734204c3 的本地不可变归档共 775 事件。只读回放 #604、#605 和 #775：三个点均从同一确认 Result 恢复 19,327 字符正文，SHA-256=95853c234baae8d8f0dba181ae7ed923555cecb384bb431f3c78e1ddd18e88a3。原请求第20步 skillResults=19,437 包含附加 Result 引用；第21步为0，而 schema 数仍为31。修复后回放输入在 protected runtime context 明确保留正文；不把此回放当成新真实模型 Run 或消费端升级验收。

回放工具：packages/agentloop/scripts/replay-skill-instruction-lifecycle.mjs。real-event-minimal-redacted.json 仅含三条必要元数据事件，移除了正文、私有对话、stdout 和连接；缺正文回放必须关闭动作。完整只读回放报告只写身份、hash、计数与 verdict。

## 实际检查结果

交付目录：outputs/skill-instruction-lifecycle-20261128/；机器可读结果：build-state.json。

| 检查 | 结果 |
| --- | --- |
| 八个目标测试文件（含系统沙箱） | 158/158 通过 |
| 压缩持久化/恢复/确认语义/Runtime records/Redis journal | 89/89 通过 |
| 冻结源码完整 kernel | 930项：926通过，2失败，2跳过 |
| 冻结源码完整 unit | 465项：464通过，1失败 |
| npm run build:kernel、冻结源码 tsc | 通过 |
| tgz 内416个 dist文件对照冻结构建 | 全部逐字节一致 |
| 解包 smoke：公开入口、精确正文恢复、旧实例拒绝 | 通过（复用本机依赖树，未宣称全新 npm 安装） |
| git diff --check | 通过 |

实际命令包括用户列举的目标 node --test、npm run test:unit --workspace @zhujun/agentloop、npm run test:kernel --workspace @zhujun/agentloop、npm run build:kernel，以及同一 scripts/run-test-suite.mjs 在冻结副本中的复核。详细文件清单与最终命令见 validation-commands.md。

完整套件仍未全绿：kernel 的 no_progress 错误码断言、Planner aggregation/capability-recovery 提示断言；unit 的 TiDB profile migration 断言。no_progress/TiDB在隔离基线同样失败。Planner断言在较早快照通过、最终共享工作区/冻结快照失败；本次未编辑其拥有逻辑，不将其武断归因为本修复或已修复。

另执行 real-skill-compression-compliance.test.ts：旧 fixture 不能提供当前评估链要求的 committed Runtime result fact，隔离基线同样未通过。保留原测试文件，未放宽真实评估门槛，未宣称真实 package 的完整 Run 验收。两个新通用 package fixture 已覆盖本次压缩契约。

初次外层沙箱禁止 sandbox_apply；外层之外重跑系统沙箱通过。一次 Node26 runtime-records 原生进程断言失败后，在相同授权范围重跑完整持久化矩阵89/89通过。最初冻结副本缺仓库相对测试支持目录，补齐只读支持副本后完整 kernel 结果为上表。所有尝试日志保留，不将失败尝试算为通过。

## 构建来源与消费端边界

源 HEAD：9327a5e（完整值见 manifest）。工作区已有大量无关未提交改动，且其他任务同时变更 table-tools、Planner tests；本次保护并保留它们。最终包来自冻结源码快照，输入逐文件 hash 见 frozen-source-manifest.json。包包含冻结时已有的其他内核改动，不能被描述为只含本修复的干净发布。

包：zhujun-agentloop-0.1.0-skill-instructions-9df3c7563717.tgz。
SHA-256：9df3c7563717ead267b033e4e6592718f568748220ed5d6cfe37c96c58dfcb6c。

消费端仍为 file:vendor/zhujun-agentloop-0.1.0-skill-lifecycle-history-0cb3a2c26d0d.tgz，SHA-256=0cb3a2c26d0d8bf58bc3c580f1a8e337ec7f75bb8cd4879fa151771733a32d5a。没有修改消费者 node_modules/dist、依赖或配置，没有升级、重启、发布、提交或推送。

未执行消费端新真实模型 Run，不承诺时延/token 收益。安装及进程切换须另行授权，之后验收同一请求的精确正文、动作目录和执行一致性。搜索分词、分页、SQL、时间范围问题未混入此次修改。
