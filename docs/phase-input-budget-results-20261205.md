# 恢复／评估 Prompt 分段与输入预算准入

2026-12-05。源码实现已完成；本轮保持 Runtime 全局 promptLayout 配置归属。重复读取问题的独立证据与未解决边界见 `json-read-consumption-results-20261205.md`。

## 根因与修复范围

恢复规划、恢复图结构纠正、修订评估和步骤评估此前构造完整 content，却没有 promptSections；即使宿主选择 history-prefix-v1，编码器仍按兼容契约使用 legacy。这些入口也没有执行阶段的预算准入，直接调用适配器。cd3246ea 恢复请求供应商报告 129,554 输入 Token，超过本地声明的 128,000 窗口；供应商接受请求不能证明本地容量契约成立，也不能据此推断供应商真正的窗口上限。

现在各路径复用 `renderPromptBlocks` / `buildDynamicSystemPromptRepresentation`：固定系统规则与动态上下文来自原有类型化来源；完整 content 与 sections 同时生成和配对。恢复纠正提示属于动态系统块；状态、身份、权限、提案、反馈、证据、Result 引用和历史保持动态。没有解析最终字符串来生成分段，也没有新增 Skill 激活、冻结旧正文或重复复制 Skill 正文。

步骤评估的首次生成、授权历史读取后的继续、根结构重提、字段修复和持久化后的仅评估重试均经过同一入口。修订评估保留原有独立判断；恢复结构纠正保留原提案业务字段和后续准入。

## 输入预算

新增 `model-input-budget.ts`，复用执行阶段既有安全余量，按本次实际输出上限预留输出空间。128,000 窗口、16,384 输出预留、4,096 安全余量的例子，可用输入为 107,520；缓存读取仍完整计入输入。

1. 阶段入口优先调用适配器估算，缺少估算器的旧／自定义适配器保留完整 content，并使用通用布局编码估算。无 telemetry 的直接调用也执行准入。
2. RunService 的时钟包装和全局布局包装把同一次追加／布局传给估算，避免旧适配器缺少 estimator 时漏掉 Runtime 时钟或全局布局。
3. 内建 SDK 适配器补充 planning/assessment 准入，并在 SDK 与 transport 完成 Chat Completions messages/tools 或 Responses instructions/input/tools 编码后、HTTP 前重算最终输入。两层都使用现有文本 Token 启发式；前置估算和最终协议封装可能有差异，最终发送体还会独立检查。
4. Responses encrypted reasoning continuation 在所有布局均计入估算和请求项计数，最终 wire 中的不透明项也计入输入；不读取或解密其内容。

超限返回 MODEL_ERROR/413，details 包含 `inputBudgetExceeded`、stage、窗口、估算输入、输出预留、安全余量和超出数；保留完整证据，不截断或自动放行。容量失败不进入适配器传输重试。阶段发出 `model.input_budget.checked/rejected`，成功发送的 Prompt 诊断另记录 provider_wire 预算明细，均无原文或凭据。

执行／压缩仍使用自己的 ContextPolicy（包括显式安全余量），没有把其他阶段塞入 ContextAssembler。新检查不改变权限、Result handoff、评估语义、历史释放、压缩或默认布局。既有无分段请求仍完整走 legacy；非法 sections 仍明确拒绝。

## 兼容路径

Runtime 与直接 ModelStepAssessor/ModelRecoveryPlanner/ModelPlanRevisionAssessor 入口均覆盖。Local/多 Runtime/桌面继续使用现有可选分段和布局能力协商，不新增供应商参数、模型配置项、数据库表或持久化格式迁移。Data Agent 设置仍与评估方式共同保存，重启生效。

旧 peer 继续完整 legacy 降级；只有升级后的内建供应商适配器能提供这里新增的最终 wire 检查。自定义外部适配器可被阶段估算约束，但其专用协议编码和旧远端的最终发送不能据此宣称已验证。

## 实际验证

验证日志在 `packages/agentloop/verification/phase-input-budget-20261205/`。最终结果清单和包 SHA 由 `verification-summary.json` 记录。内核 386/386、Local/代理 25/25、Desktop 229/229、Data Agent 32/32、HR 7/7、Report 14/14 通过；对应构建／类型检查通过。

- 新增 25 项阶段回归：三种实际入口、无事件直接调用、两协议两种非 legacy 布局最终 SDK 体、修复／历史补读后准入、完整证据超限拒发、reasoning continuation 三种布局、最终发送体重算与零 HTTP 发送。
- 读取消费回归、既有上下文／恢复／评估／布局契约，以及模型、修订与 Result handoff 回归均执行。
- 恢复工作流旧夹具未显式选择 model，受既有 auto_approve 默认影响而有 9 项基线失败；隔离的改动前源码复现了同样 9 项。现让相关夹具显式选择 model，并把预期三次同提案失败对齐既有两次无进展停止策略；没有修改应用默认配置、恢复策略或断言的 Result/目标/事务完整性。该套 120 项补充回归通过。
- Kernel、Local、Multi、Desktop 构建／类型检查；Local 配置重开与新旧代理、Desktop 全套；Data Agent 已安装包的类型与宿主消费；HR/Report 当前内核导入钩子的隔离消费与候选声明类型检查均已执行。
- Data Agent 新增实际宿主回归：全局 history 布局进入独立模型评估并经过真实 SDK；预算超限保留原候选、在 HTTP 前暂停，容量恢复后仅重试评估；原始任务不重新执行。另有真实 Python worker 的仅评估重试与 JSON 精确读取回归。测试使用配置中的 Python 3.12 路径；系统 python3 缺少依赖时的一次环境失败已排除后重跑通过。

## 交付边界

Data Agent 已安装 `vendor/zhujun-agentloop-0.1.0-phase-context-20261205-5a2e71860041.tgz`，SHA256 `5a2e71860041b71535afcebfaee2d842da2ff199826369d4672e0fdf1958ad58`；包内 468 个文件与安装目录逐文件一致。该包是当前工作区内核的完整构建，包含已有未提交源码状态，不是只有本轮差异的补丁包。更新了本地 vendor、package.json/lockfile 和 node_modules，增加 `tests/phase-context.test.ts` 并注册到测试入口。运行中服务没有重启；生产在线进程不能据此认为已经加载新包。HR/Report 仅使用隔离测试和类型映射，未更新其安装包。

本轮没有真实供应商恢复／评估请求，没有重跑业务 SQL、完整 Data Agent 业务 Run 或生产 Redis/TiDB 验收。第一部分的一次真实 Qwen 调用是原生历史消费对照，不是这部分的真实业务验收。Token 检查是现有启发式估算加安全余量，不是供应商精确 tokenizer；最终 JSON 已检查仍不能保证任意供应商计量与该估算完全相同。

无关脏工作区保留，未提交、推送、发布或自动重启。
