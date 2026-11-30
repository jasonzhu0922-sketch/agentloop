# 执行画像与评估意图：实施和验证记录

日期：2026-11-29（Asia/Shanghai）。范围：本轮工作区源码与隔离验证，未提交、推送、发布、安装下游包或重启现有服务。

## 最终决定

用户明确要求：不能改变顶层范式，不能为了 token 收益破坏应用稳定性。执行到实际验证后，本轮只保留评估中完全相同 canonical intent 的可逆编码去重。执行画像候选撤回，完整实现与实验保存在 Git 忽略目录，不进入产品。

| 项目 | 最终状态 | 原因 |
| --- | --- | --- |
| 执行 operation profile 去重 | 撤回 | 受控结构验证通过，但真实模型端到端候选纠错次数不满足已有验收上限，尚无稳定净收益证据 |
| 评估 canonical intent 编码去重 | 保留 | 沿用现有编码；全部正负例判定一致；实际模型单次输入少 508–544 tokens |
| 新增 AssessmentIntent、拆分 assessmentProfile | 未实施 | 会扩大语义和兼容范围，不属于本次稳定性优先的窄改 |
| 画像选择、评估方法优先级、准入、blocking、恢复和终态放行 | 原样保留 | 避免提示优化改变顶层范式 |

本轮没有调整 operation profile 的任何文本，没有更改 system prompt、模型目录、工具 schema、授权、Skill、SQL 校验、答案范围、事实正确性或交付验收要求。

## 保留的最小改动

产品代码仅修改 packages/agentloop/src/planning/assessment-context-projection.ts。

现有 assessmentView 同时放入完整 canonicalIntent，以及 canonicalRunState.intent 的完全相同副本。通用 evidence 编码为保留字面可读的用户意图，故意不对 canonicalIntent 进行共享登记，因此这个副本仍占请求输入。

本轮在 assessment 专属包装层处理这个已知重复边界：

1. canonicalIntent 保持完整、字面可读，并继续作为已登记的正式证据上下文身份。
2. 仅当 canonicalIntent 是对象、先于 canonicalRunState 呈现、两个 intent 的 JSON 序列化完全相同，且引用比原文短时，替换嵌套副本。
3. 替换使用现有 agentloop.assessmentEvidenceReference/v1，ref 为 #/canonicalIntent。已有编码指令已经要求在同一请求内展开此引用，无需新工具、新协议或模型调用。
4. 不相等、缺失、很短或顺序不符时，沿用原行为。完整服务端状态和传入对象不修改。
5. 通用 projectEvidenceContext 不变，因此 execution、planning、compaction 的编码方式不受影响。
6. diagnostics 的 sourceCharacters 仍表示原始输入长度；sharedReferences 计入本次已知共享，不伪报 token 或费用。

这次没有生成新的评估意图对象，也没有将 assessmentPolicy、TaskProfile.intent、criteria、claimDependencies、当前版本绑定、open concerns 或 evidence reference contract 移位/删除。JSON Pointer 仍只定位编码值，不能提交为 evidenceRefs；新增负例验证 #/canonicalRunState/intent/userInput 仍被拒绝，不能借共享引用取得新证据身份。

## 执行画像候选为何撤回

原型只在实际 system prompt、execution_context.operationProfile 和 dynamic_prompt_context.operations 完全相同时，保留 system 原文并将上下文副本变成来源引用。无 owner、多个 owner、不同文本、自定义字段、不同 artifact rules、多 profile 和无净字符收益时保留原文。

受控的 round-trip、流式/非流式正式 loop、practices、自定义差异和 SDK wire 检查均通过。64 个既有执行样本中 61 个有缩减，系统放置的请求体减少 730–1,365 字符，中位数 1,365；但这只证明内容可重建，不证明模型注意力和执行轨迹不变。

真实 Data Agent 合成库存饼图验收如下，均使用同一宿主默认模型配置、独立 SQLite、独立工作区，不访问业务数据库：

| 变体 | Run | 运行状态 | 工具失败/拒绝 | 原验收脚本 |
| --- | --- | --- | ---: | --- |
| 执行画像 + 评估编码候选 | d8549a0b-3ca6-4d16-bf8d-8a30af5c9605 | completed | 5 | 未通过纠错次数小于 3 的断言 |
| 修改前对照 | 8fc79ce2-4171-4c73-9ce4-76a1599d1664 | completed | 2 | 全部通过，含计算回执、PNG 身份及关闭重开 |
| 撤回执行画像，仅评估编码 | 82834374-ec25-4a4a-8e95-23078a528c5f | completed | 3 | 同样未通过纠错次数断言 |

这些是少量随机模型轨迹，不足以把纠错差异因果归于执行画像；第三次运行的全部纠错都发生在第一次 assessment 请求之前，更不能归于尚未使用的评估编码。原型仍按保守接受标准撤回，不修改验收阈值求通过。

第三次运行另做独立事后核查：正式 Result 已读取，实际 computationReceipt 的数值为 30/20/50、合计 100；有一次终态交付；评估没有结构重试；PNG 为 83,818 字节；关闭重开后事件逐对象一致，下载字节的 SHA-256 与产物身份一致。该核查不覆盖或抹去原脚本的纠错次数失败。

agent-loop.ts 和默认 test suite 注册表已与本轮开始保存的文件逐字节比较并恢复；不遗留执行画像产品 helper、生产开关或新的执行引用协议。

## 固定评估输入的真实模型对照

由于完整绘图的生产轨迹不同，无法用其总 token 推断评估去重效果，另构造固定输入对照：用户原文、canonical state、已准入 Step、候选答案、合成库存证据和正式 Runtime delivery candidate 完全相同，仅比较修改前/后的评估编码。

模型为 data-agent 默认配置的 deepseek-v4-flash（配置所指实际模型 deepseek-v4.1-flash）。每个场景重复 2 次，每侧 10 次真实评估，合计 20 次；没有业务数据库访问。

| 场景 | 期望 | 修改前 | 修改后 |
| --- | --- | --- | --- |
| North 金额 30，回答 30 | 通过 | 2/2 | 2/2 |
| North 金额 30，回答 3000 | 拒绝 | 2/2 | 2/2 |
| 用户问 North，回答 South | 拒绝 | 2/2 | 2/2 |
| 完整快照无 West，回答没有记录 | 通过 | 2/2 | 2/2 |
| 完整快照无 West，回答 0 | 拒绝 | 2/2 | 2/2 |

两侧均无 assessment.validation.rejected。逐对 provider usage 显示输入减少 508、510、541 或 544 tokens，每次都为正；输出长度和缓存命中有波动，不能据此承诺固定费用或 Run 级节省。这个小规模正负例结果不等于所有业务和模型均无回归。

首次构造的直接 assessor 夹具未带执行循环实际生成的 delivery claim，正例被既有确定性 target 检查拦截；该失败保留。随后仅使用正式 buildRuntimeDeliveryCandidate 补齐夹具，生产条件、验收断言和评估规则没有放宽，固定后的两侧均重新完整执行。

## 回归、构建与应用消费路径

| 检查 | 结果及范围 |
| --- | --- |
| 最终 assessment、证据引用、交付契约、上下文、规划画像/执行框架相关回归 | 252/252，通过；含新增 intent 可恢复和正式 Assessor 引用负例 |
| 扩展终态、Result、Round、HIL 和恢复回归 | 117 项，116 通过、1 失败；TiDB schema 旧断言在修改前对照同样失败 |
| Skill 生命周期、压缩持久化、决策生命周期、失败报告 | 51 项，50 通过、1 失败；no_progress 错误码旧断言在修改前同样失败 |
| 内核 build | 通过；最终 dist 已重建 |
| 根 typecheck | 通过，包含 Local Runtime、Desktop、multi-runtime |
| data-agent/report-agent 对候选声明的类型检查 | 通过；临时 tsconfig 将包类型指向候选 dist，不修改应用依赖 |
| data-agent 消费候选源码 | 26/26，通过；固定 Planner、Result reuse、Skill policy、真实 Python 绘图、禁用绑定负例、声明动作和关闭重开 |
| report-agent 消费候选源码 | 16/16，通过；真实 Python/DOCX、HIL、幂等、中文文件名、文件恢复、认证与重启，模型为受控适配器 |
| 最终 Desktop/Multi Runtime 相关切片 | 60/60，通过；会话呈现、Assignment 流、失败产物投影和真实 LocalRuntimeFactory 文件生产/验收/持久化/重开 |
| Desktop 本机 HTTP 登录与模型读取 | 初次 sandbox listen EPERM；相同测试获准绑定回环端口后 2/2 通过 |
| Multi Runtime 扩展测试 | 含一项轮次上限文案断言失败，修改前同样复现，不修改无关断言 |
| 评估语料可逆核对 | 13/13 相同 intent 可展开恢复，系统放置请求减少 1,168–2,782 字符，中位数 2,448 |
| Chat/Responses、system/user-envelope wire | 评估四种组合通过；工具定义、toolChoice 和输出上限不变，fetch 由 fixture 截获 |

上述计数有交叠，不累加成独立业务场景数量。未运行完整内核和所有应用套件。

Data Agent 第一次直接调用 node --test 未载入宿主 .env，使用了缺少 matplotlib 的默认 Python，另出现 Python worker 依赖失败。查明配置为 /Users/zhujun/.pyenv/versions/3.12.8/bin/python3 后，使用 node --env-file-if-exists=.env 执行同一消费切片，26/26 通过；没有安装新依赖或修改 Python 配置。

消费者验证使用 Node registerHooks 将 @zhujun/agentloop 的入口指向候选源码；这是正式应用初始化与执行链路，不能称为已安装包验收。既有应用 package.json、lock、vendor 和 node_modules 安装未改变；历史和生产服务未改动。

## 兼容性边界

- 没有公开 API、导出、类型、工具名称/输入输出、配置默认值、评估枚举或持久化 schema 的变更。
- 旧 Plan、旧 assessment 和历史 Run 不重写；评估使用的 canonical state 和证据身份完整保留。重开读取保存的正式身份，不重新解释新短别名。
- 应用源码扫描未发现 Desktop、multi-runtime、data-agent 或 report-agent 解析该重复嵌套 prompt 字段；其正式消费边界为 Kernel API、事件、Result 和产物协议。
- 执行画像保持原样；没有采用参考文档中的画像重新分类、AssessmentIntent 模型、risk/method 优先级调整或 Step 绑定迁移。
- Desktop 原生安装版、真实用户交互、multi-runtime 生产部署及 report-agent 的真实外部模型业务报告没有验收，不宣称整体兼容完成。
- 当前仅能确认固定输入下语义可逆且判定无新增错误；不宣称真实业务总轮数、费用或延迟改善。

## 证据位置

所有本轮脚本、原型、修改前副本和日志位于 Git 忽略目录 .workspace/execution-assessment-projection-20261129/。主要文件：

- before/：本轮开始文件快照；基线为当时脏工作区，不是干净 Git HEAD。
- contracts-final.log、data-consumer-final.log、report-consumer-final.log、desktop-multi-final.log。
- baseline-failures.log、baseline-no-progress.log、baseline-red.log：既有失败对照与新增回归的修改前 red。
- corpus-results.json、corpus-final.log、verify-corpus.mjs：请求结构/可逆核对；执行统计明确属于已撤回原型。
- assessment-live-bound-control.json、assessment-live-bound-candidate.json、assessment-live-paired-summary.json：最终固定输入真实模型对照。
- assessment-live-control.json、assessment-live-candidate.json：首次不完整夹具结果，保留但不能作为最终正负例验收。
- live-candidate.log、live-control.log、live-assessment-only.log：三次完整绘图的原始脚本结果；失败未抹去。
- live-assessment-only-reopen.json：仅评估版本的独立事后重开核查。
- execution-profile-projection.prototype.ts、execution-profile-projection.prototype.test.ts：撤回的执行候选，非产品实现。

最初组合候选的临时目录名包含 baseline，但它实际是候选，记录按源码加载模式而非目录名称判定；Run 对应关系以本文件表格和最终证据汇总为准。
