# Run 34ada4f0：文档生成后被不可用格式回执阻塞

## 实际故障链

Run `34ada4f0-0e30-4fa2-8abd-96b6512b9549` 输入为“帮我写一份清晰的项目周报”，耗时约 57.5 秒。工具权限已开启，`docx` Skill 已加载。文件 `项目周报.docx` 为 10,570 字节；`register_artifacts` 在事件 297、355 成功登记。失败说明中的“尚未登记”不准确：未完成的是正式交付提交。

1. 规划把 `format_matches_request` 放入 `evidenceContract.requiredKinds`，但对应成功判据默认为 `blocking:false`。
2. 实际验收目录只有 `kernel.file`，提供路径、非空、完整性及读取观察，不提供格式判定。格式回执每次返回 `skipped_unavailable`。
3. Admission 仅按成功判据是否 blocking 检查部分 requiredKinds 的生产能力；执行循环却把 requiredKinds 当作必需回执。计划因此被错误准入，后续反复验证及登记无法消除缺口。
4. 事件 360 触发无进展恢复。恢复提议依次因改写既有判据、空 successCriteria 和空 planRevision.steps 被拒绝，最终错误为 `planRevision must contain between 1 and 100 new or retained Steps`。这不是文件生成失败，也不是工具再次被禁用。

规划 Prompt 也有冲突：前文要求保持物理交付最低条件、不因工具存在增加验收义务，后文却要求浏览器/文档产物必须有格式和可打开性校验。

## 修复边界

- 统一准入与执行对 requiredKinds 的语义：每个必需的工具回执都必须有绑定且可生产它的能力；非阻塞判据不能使 requiredKinds 可选。
- 去掉上述 Prompt 冲突：格式、可用性和内容仍保留在 canonical targets / requested_goal / resultRequirements 中，由当前文件和 Skill 检查支持判断；只有确实存在生产方时才要求专用格式/可打开性回执。
- 不把 `skipped_unavailable` 改成通过，不把后缀当格式证明，不伪造校验器，也不在渲染器硬编码周报逻辑。明确要求的专业检查继续保留；无法执行时仍不能声称验证通过。
- 没有改 recovery parser。当前源码已有保留判据引用支持；本轮不通过容忍空计划或改写旧记录掩盖失败。

公共 API、类型、工具 schema、持久化结构、Prompt 布局版本和默认评估方式均未修改。可见兼容变化是：旧 Planner/扩展若要求不存在的必需回执，现会在准入阶段收到明确错误，而不是执行后卡住；应补充真实 producer，或重新规划可实现的证据方法，同时保留用户要求的结果属性。历史 Run 和检查点不自动迁移、删减要求或标成成功。

实际消费者为 ModelPlanner → Admission → RunService → Multi Runtime/Local Runtime，Desktop 经 Local Runtime 消费。Data/Report/HR 同样可能消费这些内核入口，本轮未修改其安装依赖，未宣称这些应用完成真实业务验收。

## 验证与边界

- 内核针对性回归 90/90：含无生产者的必需格式/可打开性回执（判据缺省或显式非阻塞、两种评估契约）、真实格式 provider、原生 PDF Skill 选择、规划修复、恢复保留步骤、两种 prefix 布局及实际 SDK 发送体。PDF fixture 原本虚构了格式生产能力，现补充明确的测试 provider 元数据，保留原格式断言。
- 应用实际链路 2/2：Router 请求构造、持久调度、Host、内核 ModelPlanner/Admission、实际文件写入和命令执行到正式交付；第二例先提交同类不可能回执要求，下一轮收到能力错误后修复，最终交付，无执行恢复循环。
- Multi Runtime 标准 `test:contracts` 20/20 通过，包含上述 2 项应用实际链路。
- Local 模型设置重开和 Prompt 代理 25/25。测试的临时回环监听初次受沙箱限制，获得执行权限后通过。
- 内核 build、Multi Runtime、Local Runtime、Desktop 类型检查通过。静态规划指令只改变固定正文，没有把动态信息提前；实际 wire 的稳定前缀、Skill 更新/撤权、历史尾部权威和旧协议回归通过。
- 较宽的内核抽查 117 项：111 通过、6 失败。通过加载 HEAD 版本的 admission/planner 对照，6 项原样复现：4 项是旧轻量产物用例对 assessment.blocking 的预期不一致，2 项缺失本机 HR Skill 包。未修改这些断言或宣称全量通过。
- 真实 DeepSeek 对原始短句复测得到 conversation 文本完成，未创建文件，故不作为 Word 交付证据。该文本包含示例项目数据，本轮没有将其当成项目事实或周报内容质量验收。
- 随后以“帮我写一份清晰的项目周报，生成 Word 文档；没有提供的项目事实用待填写占位，不要编造。”验证文件交付。Run `9c4795d1-fbb3-4b5e-8d32-e605ac453bd6` 一次规划准入，加载 docx Skill，生成并登记 `project-weekly-report.docx`（10,311 字节），事件 434 正式交付提交、435 `run.completed`，未陷入不可用格式回执循环。

真实验证沿用原 Run 的 auto_approve，使用隔离 SQLite/工作区、已安装 Skill 与同一 DeepSeek 配置；没有用固定模型响应代替这次真实验证。它证明当前样本的文件交付链路，不证明文档排版质量、总体成功率或模型更快。未人工渲染检查文档，也未修复原始 Run。

私有脚本、事件摘要、完整验证日志及基线对照见 `outputs/cloud-format-receipt-20261205/`。确认本机两个 Host 无运行任务后，重启原本机验证栈加载当前内核构建，保留原 SQLite/工作区；未推送或操作生产服务。
