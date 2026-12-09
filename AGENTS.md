# 仓库工作约定

## 内核改动与应用兼容性

从现在开始，所有 AgentLoop 内核改动（包括优化、重构、缺陷修复和依赖升级）都必须排查对基于 AgentLoop 实现的应用的兼容性影响，避免内核优化导致应用功能退化。

- **改动前梳理影响范围。** 检查受影响的公共 API、类型和导出、工具名称与输入输出协议、配置和默认行为、事件与运行状态、持久化数据及历史记录、产物交付协议，并沿实际调用链确认消费这些能力的 Runtime、Desktop 和下游应用。
- **保持既有契约。** 优化不能仅以内部测试通过为依据，必须检查既有应用依赖的行为、扩展点和数据语义是否仍然成立。涉及接口删除、重命名、字段或语义变化、默认策略调整时，必须明确兼容方案或迁移方案，并同步处理受影响的调用方；不得静默引入破坏性变化。
- **验证真实消费路径。** 根据影响范围运行相关内核回归测试、消费方类型检查或构建，并验证受影响应用的关键用户流程。涉及旧配置、已有数据或历史 Run 时，必须覆盖相应兼容场景；不能以健康检查、模拟测试或单独的内核测试替代应用链路验证。
- **针对风险补充回归覆盖。** 对跨边界契约变化及已复现的应用回归，优先在真实契约或消费路径上补充有意义的回归测试，避免仅验证内部实现细节。
- **如实记录验证边界。** 完成交付时说明受影响的应用与契约、采取的兼容措施、实际执行的验证及结果。无法访问或运行的下游应用必须明确标为未验证，说明剩余风险，不得宣称整体兼容或验收通过。

## Prompt 布局与 Prefix Cache 契约

涉及 Prompt 构造、上下文追加、Skill 生命周期、工具目录、历史投影、模型适配器或模型代理的修改，必须检查实际发送给供应商的前缀稳定性，避免把每轮变化重新放到可复用内容之前。

- **布局策略由 Runtime 统一配置。** 新配置通过 `RunService.promptLayout` 或直接调用的 `AgentLoopOptions.promptLayout` 传入，对所有模型统一生效；不再把 `promptLayout` 作为模型编辑项。模型／provider 旧字段仅为未迁移宿主保留读取兼容，显式 Runtime 配置优先，包括显式 legacy。模型适配器只负责编码，不能反向覆盖 Runtime 策略。Data Agent 的入口为“运行设置”，与评估方式共同保存，重启后生效；迁移先持久化全局值，再备份并清理旧模型字段。新旧代理须协商 Runtime 布局字段能力，无法理解时发送完整 legacy 并记录降级，不能静默采用远端模型的其他布局。

- **保持稳定内容在动态内容之前。** `stable-prefix-v1` 的既有布局为：固定系统规则 → 当前精确 Skill 正文 → 动态 system 内容 → Runtime 动态块 → 原有消息历史。snapshot ID、revision、epoch、时间、激活身份、当前授权、工作集、摘要、结果目录和修复提示均属动态信息，不能插入固定规则或 Skill 正文之前。正文及工具集合相同时，仅动态状态变化不应改变前面的稳定内容及其顺序。
- **长历史布局独立维护。** `history-prefix-v1` 的布局为：固定系统规则与当前精确 Skill → 当前投影保留的时序历史 → 最新 Runtime 高优先级尾部。尾部必须保持供应商原生 system/developer 角色，不能改成 user、工具结果或历史 assistant。Responses 只将首个静态 system 写入 instructions，尾部留在 input 末尾；SDK 转换后必须检查尾部权威、内容与位置，无法保持时在 HTTP 发送前拒绝。估算、reasoning continuation、无工具收敛与请求计数都必须覆盖尾部。历史释放、纠正、压缩和 Skill 撤权可以且应当重建前缀，不得为缓存固定旧交换或阻止释放；通过诊断区分追加和重建。
- **从结构化来源构造，追加时同步维护分段。** legacy content 与 `promptSections` 必须来自同一份类型化区块；修改已有 system 或 Runtime content 时同步更新分段及 `legacyContentSha256`，优先复用 `prompt-sections.ts` 的构造和动态追加函数。检查所有追加层，包括 Runtime 时间、bound Result、历史元数据及恢复提示。不得通过解析最终字符串、正则删除身份或分别维护两套事实来获得稳定前缀。未知内容保守归入动态区。
- **当前语义优先于缓存。** Skill 更新、撤权、用户纠正和工具 schema 变化必须在下一请求生效，允许对应前缀失效；不得冻结旧正文、旧授权或旧状态。精确用户输入、证据、Result 身份、工具调用／结果配对及 reasoning continuation 继续遵守原契约。缓存命中 Token 仍完整计入窗口，不能为缓存丢弃内容、放宽完成判定或改变历史释放条件。
- **编码、预算与诊断一致。** Token 估算和发送复用同一布局编码器；采用 sections 时不得再重复发送完整 legacy content。验证 SDK 和 transport 最终发送的 Chat Completions `messages/tools` 与 Responses `instructions/input/tools`，不能只验证内存里的字符串。前缀诊断只记录有界摘要和变化信息，不记录原文或凭据。
- **工具目录变化必须可解释。** 检查相同授权集合和 schema 是否因偏好或非确定顺序而改变目录；不得为命中保留已撤权工具或旧 schema。改变排序、具名 toolChoice 或 strict 行为时，需单独验证工具选择质量及实际缓存影响，不能把稳定排序视为已验证的默认策略。
- **保留旧接口及代理兼容。** 新字段保持可选；旧适配器通过完整 content 继续工作。无分段的旧请求走 legacy；已有但非法或错配的 sections 明确拒绝，不静默遗漏或降级。新旧代理遵守能力协商和完整 legacy 降级，保留大小限制及实际布局诊断。`promptLayout` 不得泄漏为供应商参数；两种非 legacy 布局与 `user-envelope` 的冲突必须在配置准入时拒绝。
- **缓存观测必须可信。** 从供应商原始 JSON／SSE usage 区分明确零命中与未报告；不得把 SDK 补零或旧事件字段缺失解释为零命中。共同前缀或哈希相同不能代替真实命中证据。报告收益时同时给出明细覆盖率、样本范围和质量验证，不把单次最快请求或合成输出检查当作业务验收。
- **按改动边界运行回归。** 至少覆盖仅 revision／身份变化时稳定前缀不变、动态状态正确更新、Skill 不重复发送，以及正文更新和撤权立即生效。涉及追加层、代理或 usage 时，补测分段配对、两协议实际发送体、新旧版本往返、零值／未知及容量和恢复场景。基础入口为 `packages/agentloop/tests/prefix-cache-contract.test.ts`；代理入口为 `apps/agentloop-multi-runtime/tests/prompt-prefix-proxy.test.ts`；Local 配置与重开入口为 `packages/agentloop-local-runtime/tests/model-settings.test.ts`。结合上节兼容性要求运行相关消费路径验证。

当前 `stable-prefix-v1` 只保证固定指令前缀，动态 Runtime 状态仍在历史之前。`history-prefix-v1` 使保留且不变的历史具备前缀复用条件，不保证实际历史始终只追加。新增布局或改变消息角色／历史投影协议时，须独立版本化，并验证供应商能力、指令权威、当前状态生效和下游流程。调整默认布局须依据真实供应商和下游验证结果，不得静默切换。实施依据见 [实施方案](docs/context-compression-prefix-cache-implementation-plan-20261204.md)、[首期实现和验证边界](docs/prefix-cache-implementation-results-20261205.md) 与 [长历史布局实现结果](docs/history-prefix-implementation-results-20261205.md)。回归入口另含 `packages/agentloop/tests/history-prefix-contract.test.ts`。

## 长文件与工具输出读取

处理长设计文档、事件流、日志或大批量源码时，必须先用 `rg`、`rg -n` 或等价索引定位相关段落，再按明确的行号范围分批读取。单次读取和一次 `functions.exec` 聚合输出应保持有界；多个独立文件不要无上限并行合并。若输出可能被截断，应缩小范围后重读，并在分析中记录已读取的段落范围；不得把被截断的结果当作完整证据。

