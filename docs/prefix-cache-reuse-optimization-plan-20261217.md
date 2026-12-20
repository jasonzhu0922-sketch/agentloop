# 前缀缓存复用优化方案

日期：2026-12-17
状态：C0/C1/C2 源码候选已实施，C3 定向验证已完成；冻结候选完整内核执行回归和消费方类型检查通过，全测试夹具静态类型仍有诊断。2026-12-18 使用包含目标继承修正的同源版本完成五组实模对照；C2 有下降方向，但成功配对不足且 PDF 交付未保持，不满足收益验收。未安装、未重启、未发布。见[实施记录](prefix-cache-reuse-implementation-results-20261217.md)、[集成验证记录](prefix-cache-integration-results-20261218.md)及[实模效果复验](prefix-cache-real-effect-results-20261218.md)。
目标：在信息、当前授权、合法选择和交付标准保持正确的前提下，减少无必要的请求前缀变化，提高供应商实际缓存读取并降低未缓存输入成本。

## 1. 与上下文精简方案的分工

本方案拥有发送顺序、稳定/动态分段、工具排列、缓存诊断与收益验证。它不负责缩减工具集合、删减阶段输入、改变来源选择或新增正文释放。
[上下文精简方案](context-minimal-view-optimization-plan-20261217.md)拥有阶段工具范围、最小充分视图、确定性绑定和重复表达收敛。

同一有效工具集合和相同 schema，应有可解释且稳定的发送顺序；真实授权、Skill、schema、工作和纠正发生变化时，下一请求立即体现。稳定顺序只能在本轮正式候选内生成，不能保留被撤权工具。
普通任务继续由 Runtime 建立当前工作，必要规划使用 planDraft/v2；不引入 Plan-first 前置或旧协议分支。
首批保留 history-prefix-v1、stable-prefix-v1 和 legacy 的现有定义与默认值。若后续需要改变角色、消息顺序或历史呈现协议，单独设计版本，不借本方案静默调整。

## 2. 已观察到的基线

数据来源为正式 Run 归档的 model.request.started/completed 与 SDK 编码边界诊断；缓存读取来自供应商响应 usage，不从共同前缀推算。
这些历史样本没有优化后的配对基线，不能据此承诺提升幅度。

| 样本 | 已完成且有 usage 的请求 | 输入 Token | 缓存读取 Token | 比例 |
| --- | ---: | ---: | ---: | ---: |
| e77decdf：合并两份 PDF | 9 | 260,879 | 81,792 | 31.4% |
| 其中 Execution | 7 | 227,790 | 61,824 | 27.1% |
| 7ca89b63：驾车路线与用户纠正 | 8 | 279,840 | 89,728 | 32.1% |

e77decdf 的关键现象：
- 执行第 3、4 次缓存读取均为 13,824 Token。
- 第 5 次从 produce_artifact 转为 verify_existing_artifact，工具仍为 37 个、定义仍为 41,763 字符，但工具目录哈希变化、共同前缀低于一个 1KB 诊断块；缓存读取降到 2,176 Token。
- 当前源码按 preferredToolNames 重排工具。此行为与上述变化吻合，但历史归档未保存逐工具有序 schema，不能把全部缓存损失定量归因给排序。
- 首次工具结果出现后，工具定义增加 1,113 字符；源码会按 hasObservations 添加可选 updates 结构。
- 执行历史有 4 次 rebuild；Runtime context 从 38,928 增至 72,664 字符。这些由上下文方案负责，不在缓存首批中改变。

当前代码入口：
- packages/agentloop/src/runtime/agent-loop.ts：orderDefinitionsByPreference、prepareModelStep 与再次 materialize 后的目录重建。
- packages/agentloop/src/runtime/step-execution-strategy.ts：工具偏好与 nextAction。
- packages/agentloop/src/runtime/decision-context-transport.ts：hasObservations 相关 schema。
- packages/agentloop/src/runtime/prompt-sections.ts、模型布局编码器、ProviderTransport、prompt-cache-diagnostics.ts：分段、最终发送和 usage。
- packages/agentloop/src/runtime/provider-registry.ts：共享诊断与适配器生命周期。
实施前重新定位实际文件，不以本文行号或旧构建状态代替源码核对。

## 3. C0：补足归因，不改变请求行为

复用已有 request/attempt/phase/checkpoint 身份，在最终 Chat/Responses 编码边界记录有界诊断：
1. 有序工具目录摘要。
2. 按工具名规范比较的集合与逐工具 schema 摘要。
3. 分别标明工具增加/移除、同名 schema 变化、仅排列变化；集合比较只用于诊断，不能改变实际发送。
4. 固定指令、Skill、历史连续性、动态尾部的现有分段摘要。
5. 供应商明确缓存读取、明确零、未上报及请求完成状态。

诊断不保存正文、参数值、凭据、endpoint 或私有推理，不建立第二套事实或身份体系。哈希只能证明字节关系，不能代替供应商缓存或提供/理解/提交证明。
输出为各阶段的变化原因分布、缓存明细覆盖率和未缓存输入总量；中断/失败请求的缺失 usage 保持 unknown。

验收：能在同一个请求链中区分“仅工具顺序变化”和“真实 schema/授权变化”；现有 usage 零/未知语义保持；额外 CPU、记录大小和装配耗时有测量。

## 4. C1：稳定同一工具集合的发送顺序

优先比较两种明确候选：保持已确定的注册顺序，或采用基于稳定工具标识的确定顺序；通过实测选定一种，不把排序方式当作天然更优。
- 停止因 produce/verify/submit 等每轮偏好变化而重排同一候选集合。
- 当前建议动作复用已有动态 currentDecision/step frame；不把每个工具的说明再复制为一份推荐教程。
- 检查首次装配、await 后重新 materialize、Skill 激活、再次授权、convergence/no-tools、代理和两种模型协议，统一走现有目录生成路径。
- 真实新增/撤销工具和 schema 更新仍允许并要求下一请求发生相应变化。
- 保留具名 toolChoice、strict 和原生调用/结果配对语义；不为了缓存新增工具、填充文本、固定旧状态或人为预热请求。

结构验收：
- 同集合、同 schema、仅偏好/nextAction/revision 变化时，有序 tools 字节保持一致。
- 撤权和 schema 更新立即反映；非候选工具不能因稳定排列重新进入请求。
- 实模中工具选择、首次参数正确率、修正和交付不退化。
这一项可独立交付，不依赖能力归属迁移或阶段工具裁剪。

## 5. C2：评估消除动态 schema 结构开关

以 decision-context-transport 的 hasObservations 为第一审查点：
- 区分稳定操作语法、Runtime 当前状态和真正改变合法调用范围的条件。
- 若 updates 可以采用稳定可选结构，当前观测集合与合法引用由 Runtime 提供并校验，不通过给每个工具增删同一字段反复表达。
- 先证明第一轮无观测、旧证据、空引用、虚构引用、非法更新、运行恢复和应用自定义工具路径的语义正确性。
- 若稳定字段会新增原本不合法的模型选择，或改变已有应用协议，先完成一体化契约迁移与所有消费者更新；不作为单纯缓存补丁上线，不保留双读/双写桥。
- 候选提交工具、时间控制和发布控制仍按正式阶段边界出现。真实控制可用性变化不能用常驻 schema 掩盖。

验收：状态变化不再引起不必要的同名 schema 变化；实际合法范围、来源校验、错误路径及工具业务参数保持正确。该项可单独验证，不能掩盖 C1 的效果。

## 6. C3：核对稳定/动态分段与跨宿主发送

逐项检查时间、revision、身份、能力快照、结果追加、纠正、恢复提示是否通过类型化动态追加维护 sections 与 legacyContentSha256。
- stable-prefix-v1：固定规则与当前精确 Skill 在动态状态之前。
- history-prefix-v1：固定规则/Skill、保留的时序历史、原生高优先级动态尾部。
- Chat Completions 与 Responses 在 SDK/transport 实际发送体核对；Responses 尾部不进入静态 instructions、不失去角色权威。
- tools、prompt layout、reasoning continuation、预算和 token 估算共用实际编码路径。
- 按既有能力协商核对 Local/Multi/代理；无法核对的旧转换保持 unknown，按现有合同处理完整 legacy。
本批不重新设计历史保留/释放；历史 rebuild 先按“必要纠正/权限/投影切换/未知”归因，交上下文方案判断。

## 7. 验证与收益判定

结构回归至少覆盖：
- prefix-cache-contract.test.ts、history-prefix-contract.test.ts、context-presentation.test.ts。
- Multi Runtime prompt-prefix-proxy.test.ts、Local Runtime model-settings.test.ts。
- 工具偏好变化、Skill 更新/撤权、具名 toolChoice、strict、首次观测、候选工具切换、流式与非流式、reasoning continuation、重开。
- 触及的 Kernel、Desktop、Local Runtime、Multi Runtime、Connector 消费者类型检查/构建；Data Agent 受影响路径单独验证。

实模按独立变更逐项对照：
1. 固定模型/provider、Runtime 配置、Skill、输入文件版本、授权和评估方式，记录候选源码/包身份。
2. 先比 C1 与基线；再在已确认版本上比 C2；上下文精简另作实验。
3. 合并 PDF 和路线连续对话各至少 5 组配对；补充 Skill 激活、用户纠正和撤权场景。隔离工作区，保留未知效果，不盲目重放写入或历史失败 Run。
4. 交错执行并记录时间间隔、供应商标识和配置差异；明确冷启动不可控及跨样本共享缓存的影响，不通过添加 nonce 人为制造冷缓存。
5. 所有成功、失败、修正和中断均纳入记录，不只挑最快/最高命中的请求。

主指标：供应商已报告的缓存读取/覆盖输入、未缓存输入总量和实际费用（仅在计价已核实时）。
同时报告：usage 覆盖率、模型请求数、输入/输出总量、首响应/总耗时分布、首次正确率、修正次数和交付结果。
通过条件：结构不变量成立；代表业务交付与权限/来源正确性保持；重复样本显示未缓存输入或实际成本改善，并如实记录时延变化与不确定性。未稳定改善则保留实验结论，不宣布收益，不承诺固定命中百分比。

源码、候选包、安装/重启、真实模型请求和下游业务验收分别记录。部署后的复验独立于历史样本分析。
