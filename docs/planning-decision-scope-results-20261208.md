# Planner 决策范围与修复收敛：实现和验证

本次切片延续“模型提出语义计划，Runtime 编译并授权执行，Assessment 判定证据，TerminalCommitter 提交结果”的职责边界。它减少可选回执和修复时的上下文负担，不降低 Admission 或完成验收强度，也不把报告业务规则写入 Kernel。

## df70bc47 的实证基线

Run `df70bc47-d60a-4ccb-a747-5dbe129bd3aa` 最终 completed。三次 Planner 请求才准入：首次候选混淆前置叶和前置 Round，同时在无交付目标的事实叶中写入交付属性；第二次又因无法产生 `format_matches_request` 被拒绝；第三次通过。

原始事件 44、60、77 的完整候选保存在 `apps/agentloop-multi-runtime/tests/fixtures/planning/df70bc47-drafts.json`，仅保留计划候选与原始问题，不复制完整运行账户、凭据、业务数据或运行记录。历史 Run 保持原状。

## 本次行为变化

- `expandPlanDraft` 在结构可解析后一次收集输入身份、前置 Round、结果属性所有权、不可产回执的独立诊断。对于无目标事实叶上的结果属性，同时开放相关 `requiredFacts` 修正，以便保留独立源事实，而不是只能删掉属性或陷入修复死路。该编译器不自动删除或改写模型决策。
- ModelPlanner 使用当前 Run capability catalog 生成回执选项。顺序沿用静态 evidence enum 的规范顺序；相同能力集合的不同排列不会改变回执 schema。此列表只是候选范围，单叶绑定、权限、可产性与完成判断仍由 Admission 和执行层验证。
- 字段修复请求保留原始候选、诊断、用户原始输入/更正/HIL 权威、预算和当前可编辑项，只发送被修字段需要的精简目录。整组 `leaves` 的结构修正仍保留完整决策上下文；重新规划和能力恢复路径不使用字段修复的简化投影。
- 修复仍使用相同固定 system 规则和当前高优先级 Runtime 块，保持 `runtime.base` 与 `runtime.correction` 分段及摘要配对。未冻结旧 Skill、权限、历史或用户更正来换取缓存命中。

本轮复用了前一切片的 Report 模块修正：刷新当前授权 Skill 时保留 Kernel 选出的候选集合；正式 Planner 请求不再追加 Resolver 专用协议。报告应用通过真实 `plannerFactory` 回归确认 3 个候选不会被 5 个可用 Skill 扩宽。

## 兼容契约

没有删除或重命名 PlanDraft v1/v2、OutcomePlan、事件、持久化表、工具名称、Runtime 配置或 Round 协议。v1/v2 的完整读取 schema 保留，旧候选照常重新编译；可选的 `availableReceiptKinds` 只为草案编译提供当次能力约束。旧 `delivery_receipt` 审计标记继续由原 Admission 归一化，不被本次预检重新解释为新的硬门槛。

工具 schema 的结构及 strict 行为不变，`receipts` 的候选 enum 随当前能力集合变化；这属于当前语义生效所需的目录变化，不保证供应商缓存收益。canonical 目标格式继续保留，未知能力、未授权输入、非法所有权和缺失证据不会因精简提示而获得授权或通过最终校验。

## 验证结果

Kernel：120/120 通过，包含 PlanDraft 编译/证据/恢复/重开、源事实溯源、Round 持久化与多轮执行、两种供应商协议以及 stable/history 两种前缀布局的实际 HTTP 请求编码。新增的字段修复 wire 测试确认 Runtime 权威在正确的 instructions 或 system/developer 位置。

Multi Runtime：代理、Report 模块及原始候选回放共 13/13 通过。测试包含真实 Report 包装/授权模块、本机认证 HTTP 代理、mock Connector 的 Python 沙箱报告执行。最终这组在允许回环监听与 `sandbox-exec` 的环境执行通过，未修改生产沙箱策略。

原始首稿回放沿 Report 应用实际 `plannerFactory -> ModelPlanner -> compile -> preview Admission` 通过：一次收集三个冲突决策所涉及的字段，一次受限修正后准入，共 2 次确定性模型响应。保持 DOCX 目标、两叶依赖、有效事实和 Skill 绑定；旧的第三稿仍可编译，第二稿中无生产者的强制回执仍被拒绝。

回放首轮 Runtime context 为 24,584 字符，修复投影为 9,159 字符。该数字只衡量该 fixture 的字符串体积，不能当作真实供应商 token、缓存命中、延迟或模型成功率。

Kernel、Local Runtime、Desktop 构建通过。Multi Runtime 总体类型检查仍失败于本轮未改动的 `assessment-checkpoint`、`candidate-deliveries`、`runtime-record-*`、`tools/compose` 等文件。额外格式选择测试中的历史 `af08db9f` 用例因仓库缺少 `research` Skill 包无法执行；其余格式选择用例通过，包含 HTML 输入不覆盖 PPTX 输出目标。

## 验证边界与后续工作

没有发布 Report release、重启 Runtime、替换应用安装包或进行真实模型/业务接口的新 Run。原始候选回放的 3 次历史请求对比 2 次确定性响应，只证明故障可一次完整诊断并由受控修复收敛，不能证明真实首轮成功率或业务完整性收益。Data Agent、HR Agent 的真实业务用户流程未验证。

完整的 PlanDraft 决策面下沉仍未结束：模型还可以声明 requiredFacts、resultRequirements 和额外 receipts；本轮没有发布新协议或默默裁剪旧义务。下一阶段应基于真实模型 Run 验证后，继续把 canonical 目标已表达的常规属性和 Skill 已声明的确定性检查交由 Runtime 编译，并单独评估执行阶段目录重复搜索造成的上下文增长。
