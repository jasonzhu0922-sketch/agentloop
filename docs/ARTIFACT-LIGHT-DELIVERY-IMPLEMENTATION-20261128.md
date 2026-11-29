# 轻量交付优化：实施与验证

日期：2026-11-28（Asia/Shanghai）。状态：本轮源码优化及受控验证完成；新契约继续默认关闭，尚未做最终真实模型与安装包验收。

本记录对应 [轻量交付审查](ARTIFACT-LIGHT-DELIVERY-REVIEW-20261128.md)。完整项目阶段、历史真实 Run 和发布限制仍见 [原实施记录](GOAL-EVALUATION-CONTRACT-IMPLEMENTATION-20261128.md)，不将历史实测改写为本轮已验证。

## 交付原则

同一轮的用户原文、目标身份、当前文件版本和评估契约保持一致。普通任务默认交付回应请求的可用首版，由用户检查后继续反馈修改。通用评估判断是否回应请求、是否切题，不扩成全文件断言审计。

检查只声明实际证明的范围：静态 HTML 边界通过不能代替标题语义判断；可选浏览器缺失或检查失败保留观察，不伪造通过，不自动要求重写或 HIL。已知的真实文件格式错误、文件缺失、版本错配以及用户明确要求的交付前检查继续约束完成。

## 实际变更

| 边界 | 最终行为 |
| --- | --- |
| Planner / Admission | 普通文件的格式、可打开性与附加验收默认保留为观察；路径和非空继续约束可用交付。允许 resultRequirements 为空，原始目标仍为语义权威。普通工作尽量在生产 leaf 完成，不为额外质量证书分解流程。 |
| 条件语义 | resultRequirements 使用 model_judged；checks 是局部物理观察。Runtime 内部 checksRequired 表示明确的交付前验证义务，不能由模型提交自由开关。明确强检请求仍需相应能力，恢复不能删除该义务。 |
| 检查目标 | Tool 执行时接收 Runtime 当前 artifactBindings。先核对规范化路径和 SHA-256，再选对应目标的条件；不再按文件格式合并所有目标。同一文件明确绑定多个目标时仅合并这些目标。未绑定/旧字节的独立检查不继承目标要求。 |
| 能力匹配 | 通用文件能力仅证明路径、非空、完整性和可读性；没有专用解析器的 TXT 可交付，但不宣称通用读取证明格式或应用可打开性。 |
| Assessor | 未请求的 planner necessary_condition 经 contractIssue 识别后保持建议性质，冻结契约不能把它升级为用户义务。用户条件、Runtime 文件事实及交付回执不能这样豁免。 |
| 语义与观察 | 检查通过不能覆盖语义不满足；可选局部检查失败也不能代替语义判断。语义判定使用当前 canonical 目标及候选文件身份，缺失或旧版本不能借此放行。回执保留原始 failed/skipped_unavailable，理由保留检查观察。 |
| Step / Terminal | 继续核对契约摘要、正式发布的 Assessment、当前目标版本和实际文件字节。Terminal 认可已发布的语义判断，不再把可选局部检查重新升级成独立否决条件。 |
| 有限纠错 | 连续参数拒绝、未消费依赖 Result 两条 Runtime 内部拒绝路径补齐 evaluationContractDigest，避免记录拒绝时误报契约冲突；沿既有有界纠错与恢复处理。 |
| 用户反馈 | 使用既有 refine_prior / prior_result，读取正式历史 Result 后局部修改并生成新版本；保持首轮计划和历史事件。未引入平行目标库、另一套发布状态或全局审计系统。 |

checksRequired 依据用户原文中的明确强检表达及 user_requirement 来源绑定，复用现有强质量识别并补充“检查通过再给我”“verify before delivering”等表达。这仍是规划解释范围，不声称覆盖所有自然语言表达或实现逐句语义证明。

## 回归证明

新增 `packages/agentloop/tests/light-artifact-delivery.test.ts` 纳入 unit suite，共 16 项。覆盖：

- 同格式目标条件隔离、明确共享文件合并、旧绑定及未绑定不继承条件。
- 普通与中英文明确强检请求；静态通过不能批准错误标题；强检缺能力拒绝、缺回执不通过、恢复保留强检。
- 真实 CSV 格式缺陷即使默认格式观察为 advisory 仍阻塞；候选缺 canonical 绑定或版本过期时语义 true 不能放行。
- HTML、CSV、TXT 完整 Run：每轮写入一次，可选浏览器不可用不进入恢复/HIL；额外质量证书保留未满足、非阻塞。
- 可选浏览器明确 failed 的完整 Run：不重写、不伪造 passed，原观察和理由保留；关闭重开数据库后计划、Assessment、事件逐对象相同。
- 两个 Run 的用户反馈：读取首轮正式 Result，修正“销售/研发均 300”的并列结论，保留数据，未重新取数；另一个分支故意跳过已绑定输入，先记录带正确契约摘要的拒绝，随后读取并完成。
- 参数连续三次拒绝后只进入一次恢复；拒绝记录含当前契约摘要，无最终交付事件。最后错误说明可能另有一次无工具模型调用，不算第四次执行。

原 goal-evaluation-contract 回归继续验证文件修改/删除、错目标/错能力/错 digest、矛盾证据及 Terminal 字节边界。LocalFactory fixture 同步区分“请求满足”与“浏览器是否真的验证”，并显式检查原始浏览器回执。

## 验证结果与限制

日志：`.workspace/light-delivery-implementation-20261128/`（忽略目录）。该工作区包含原有未提交修改；初始十文件快照位于 `baseline/`，不是干净 Git HEAD。

| 验证 | 结果 | 说明 |
| --- | --- | --- |
| Kernel / Local Runtime 构建 | 均通过 | 最终源码构建，不等于已安装应用加载 |
| 16 个契约、评估、恢复、候选、版本与反馈测试文件 | 308/308 | `regression-complete.log`，包含 16 项新增专项 |
| Local Runtime 全量 | 128/128 | `local-runtime-final.log`；最终构建，主机上下文，真实 Chromium 分支执行，模型为受控响应 |
| unit 全量 | 465 tests，463 pass，2 fail | `unit-final.log`；TiDB migration 旧 fixture 期待 CHECK_CONSTRAINTS，当前实现 SHOW CREATE TABLE；另有同步读取接口修改后 execution-context-policy 仍期待旧提示词 manifest table entries |
| Kernel 全量 | 877 tests，874 pass，1 fail，2 skipped | `kernel-host.log`；failure-report 的 no_progress 错误码旧失败。该全量发生于本轮收尾小改动之前，不能称最终快照全量通过 |
| computer-tools 显式回归 | 103 tests，100 pass，3 fail | `computer.log`；先前记录的 append missing、目录授权 fixture、aggregate 完整性三项，未以此宣称全绿 |
| Multi Runtime strict typecheck | 仍未通过，15 个诊断 | `typecheck-final.log`；与本轮先前 typecheck.log 按诊断正文比较一致（忽略行号），没有本轮新诊断；这不是干净冻结基线独立 typecheck |

共享工作区文件读取接口在收尾时同步修改，联合回归一度遇到写入中的语法错误及旧提示词断言差异；文件稳定后重新构建并取得上表 308/308；随后最终 unit 又观察到 execution-context-policy 的旧提示词断言差异，已在上表如实列出。未回滚或覆盖这些读取改动。

本轮未重启正式服务、安装 Desktop、发布 npm/镜像或重新跑真实模型任务。受控模型证明 Runtime 的边界与状态转换，不能证明真实模型一定生成正确内容或识别所有质量问题。浏览器检查也不证明业务结论正确。

P3 的跨宿主能力调度、就绪状态 TTL/自动重探测，以及 P4 最终真实任务、安装包兼容验收仍未完成；本轮未增加这些机制。当前完成的是已批准的轻量交付代码优化与验证，不表示整个契约项目达到默认开启条件。
