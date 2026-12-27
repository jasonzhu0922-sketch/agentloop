# Resolver 来源义务与局部修正（2026-12-27）

## 目标与拥有者
用户原文、有效纠正和 HIL 是权威；Resolver 唯一决定来源内容义务；CanonicalRunState.inputs 是正式来源；Runtime 绑定版本、权限与回执；Execution 选择局部方法并报告具体冲突。文件使用范围不等于文字理解范围。不新增任务分类、领域关键词、复审阶段或平行状态。

| 阶段 | 当前发送项与正式来源 | 目标调整 |
| --- | --- | --- |
| Resolver | 用户权威、短输入目录、inputs.scopes schema | inputs 只选材料；scopes 只声明内容覆盖义务，完整文件操作不自动产生全文义务；字段定义集中维护 |
| Execution | 当前工作、正式输入义务、真实 Result 与受限工具 | 扩展既有 report_semantic_conflict，允许选择 Runtime 提供的具体 scope 路径；不让执行直接删义务或重填身份/版本 |
| Resolver 冲突修正 | 当前权威、受争议字段、当前来源使用回执、理由 | 仅保留或撤销争议解释；不修改目标、输入身份、授权或其他义务；同依据不重复调用 |
| Runtime | 正式修正、当前 grant、Result repository、Plan admission | 一次提交正式意图与受影响工作准入；保留相同输入产生的有效 Result、产物及登记；实际交付继续独立核验 |
| 前端 | 正式终态、持久化处理说明、已登记文件 | 异常过程入口使用中性的“处理记录”，终态不重复显示红色遥测提醒；具体说明优先；不推断成功、自动恢复或要求用户操作 |

## 影响与兼容边界
触及内核 work transition 控制的范围投影、Resolver input_conflict 能力和 scopes 的字段描述；输入/Result/交付的既有正式存储不新增第二份状态。来源替换仍独立保留原有的读证据与授权检查；只纠正覆盖义务时继承当前来源的正式成果，禁止重放原动作。Multi Runtime 与 Desktop 的显示同步，data-agent 验证实际内核消费路径。历史 Run 不改写。

## 验证要求
覆盖文件操作无全文义务、全文分析仍严格检查、混合任务、局部纠错与保留/拒绝、过期版本/撤权、原目标与其他义务不变、成果继承无重放、Chat/Responses schema 与前缀，以及前端实时和重开一致。分别记录源码测试、消费方类型检查、实模验收、安装重启及部署；不以其中一项代替其他项。

## 实模发现的原件绑定问题与直接迁移
实模发现：来源义务判断正确后，合并/转换仍可能卡在多输入 editTargets；模型被要求先填写 Runtime 尚未分配的目标 ID，且纠正仅再次要求相同字段。旧 schema 对照也复现了此问题。此处不能把所有选中材料都猜成原件：一个输入可能只是参考资料。
模型输入契约改为 inputs[].outputIndexes：只有多原件存在真实角色选择时，选择当前 fileRequests 的位置；合并输入共同选择相同位置，参考输入省略。单一原件仍由 Runtime 直接绑定全部受影响输出。正式输入记录继续仅保存 Runtime 生成的 editTargets，不持久化 outputIndexes，不保留模型旧字段双读。首次解析、历史发现、活动 Run 修正及消费方 fixture 同步迁移。合法多输入组合与参考资料区分继续保留。
纠错阶段直接从同一 uploadCoverageDefinitions 投影争议字段定义，避免只提供枚举名却让模型重新猜语义；不增加领域提示或常规复审。

## 最终验证与边界

- 相关内核、首次解析、原件绑定、活动纠正、HIL、历史重开、结果交接、Chat/Responses 实际请求及双前端回归：361/361。
- 隔离候选包的 Multi Runtime、Local Runtime、默认 Resolver 消费路径：32/32；data-agent 阶段上下文、正式输入与运行设置消费路径：8/8。
- 内核与默认 Resolver 构建通过；Desktop、Local Runtime、data-agent 候选类型检查通过。Multi Runtime 全量源码和测试在等价候选镜像中通过原生 TypeScript 7 检查，直接 dist 引用与公共引用消费同一个候选，未替换本机安装。
- 同一配置模型 model-74da0574 的六个合成首次 Resolver 样本均一次选对：合并、拆分、单文件转换、全文总结、合并加全文总结、全部表格提取。额外双文件分别转换样本正确绑定，但用了两次 Resolver 请求；不宣称所有任务均首次成功。
- PDF 页面复制与 TXT 原始字节拼接各有两项实模纠错对照：未要求理解全文时，一次纠错后正式交付；用户明确要求通读全文时，真实全文缺口保留。每项生成、登记均一次。此处初始错误与执行选择由 fixture 注入，只有纠错责任方使用真实模型；来源版本核对、实际命令、登记、准入与交付走真实 Runtime。不能视作全模型端到端业务验收。
- 纠错阶段保留同源字段定义，并提供当前目标的实际生产者精确 Result。仅给物化回执和路径不足以解释某种处理是否需要内容理解；先前失败样本仍保留在验证记录中。
- 实际生产模板和样式的截图预览：verification/resolver-source-obligations-20261227/ui-preview.png。原有说明和文件入口保留，异常过程入口为“处理记录”，不再重复终态遥测或警告图标；正式 failed 状态、权限和交付判定保持不变。
- 未安装候选依赖、未重启服务、未发布生产，未改写或自动恢复原 Run，也未重跑私有报告 Agent 的业务任务。当前工作树其他并行改动保留，本次提交仅包含本轮修改。

验证证据位于 verification/resolver-source-obligations-20261227/。initial-live-*.json 保留不同尝试，不以最新通过覆盖早期失败。repair-live.json 与 repair-bytes-live.json 为最终恢复对照，regressions.log / consumer-regressions.log / data-agent-regressions.log 为相关测试结果。

## 提交隔离复验
本次按代码块暂存 Resolver 绑定与测试入口，保留工作树中其他模型适配器、字段解码和多字段诊断改动；仅同步一条已在原始 HEAD 复现失败的测试文案断言。独立暂存快照的内核构建及 361 项相关回归通过，Multi Runtime、Desktop、Local Runtime 类型检查通过，data-agent 8 项运行消费测试通过。

data-agent 当前工作树的 model-settings.ts 依赖另一个尚未提交的 LlmProviderRegistryOptions.decodeToolContainers。该字段在原始 HEAD 也不存在，因此独立暂存快照对当前 data-agent 的类型检查有此一项前置依赖缺口；此前共享工作树候选的类型通过包含了该并行 API。此次不将其混入提交，也不据此宣称此独立提交已满足当前 data-agent 的完整安装条件。安装到该应用前须先处理对应 API 的正式提交或依赖版本。

commit-snapshot-regressions.log、commit-snapshot-consumers.log、commit-snapshot-data-agent.log 为隔离提交验证；baseline-semantic-kind-test.log 保留原始断言失配的证据。生产服务与现有 Run 均未切换。
