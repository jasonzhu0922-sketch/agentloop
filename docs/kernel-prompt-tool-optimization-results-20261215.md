# 内核 Prompt 与工具契约精简：实施和验证记录

日期：2026-12-15。状态：已实施首批源码改动并生成隔离候选包；**完整候选实模与业务发布门槛未通过，未安装、重启或发布**。

依据：[分阶段方案](kernel-prompt-tool-optimization-plan-20261215.md)。本文区分确定的同请求去重、工具契约补齐、合成实模、应用消费回归及业务验收，不把其中一项替代另一项。

后续进展：已修复本文记录的交付分类及 Recovery 投影缺口，并继续完成时间/记忆规则归位和阶段统计。新候选合成完整 Run 已通过，业务发布仍未验收，见[后续实施记录](kernel-prompt-tool-followup-results-20261215.md)。本文的旧失败记录保持原样。

## 实施范围与基线

基线来自修改前工作区的源码快照，不等于 HEAD。开始时工作区已有 432 项变更，保留这些变更。基线 HEAD、源码哈希、最终文件哈希和包身份见 [manifest](../verification/prompt-tool-optimization-20261215/final-manifest.json)。只包含本轮 15 个源码和 4 个测试文件差异的补丁见 [source-changes.patch](../verification/prompt-tool-optimization-20261215/source-changes.patch)。未创建提交或改动已安装应用。

| 阶段 | 实际交付 | 边界 |
| --- | --- | --- |
| 0 | 工作区源码冻结、初始回归、隔离实模基线、失败对照、调用和 usage 统计 | 未完成生产正文增长、跨阶段实际依赖、CPU/存储与原始缓存覆盖率观测；不宣称完整观测基线已验收 |
| 1 | 默认 Assessment 同请求说明去重；execution operation 按 System 原则、Runtime 详细规则分工；类型化载体映射 | 独立调用保留完整默认说明；Planner 本来只在决策视图提供 profile，未额外删减 |
| 2 | patch 互斥 schema、revision 来源；write mode/command 字段说明；转换器和搜索说明精简 | 首批重点工具；保留其余已具备精确窗口契约的 reader。未知远端 schema 和 GUI 参数约定未改写 |
| 3 | 可选 catalogSummary、20 个显式内置摘要、解析器投影及完整说明回退 | Skill action/未知 MCP 继续完整说明；未对未声明摘要的生产者推断或截断 |
| 4 | 首批解析器目标范围、输入准备和控制工具职责合并；规则台账如下 | 未做全量 System 重写。时间/记忆字段迁移、Planner/Recovery 全量重组仍待独立覆盖；宿主图表规则完整保留 |
| 5 | 隔离包、消费方类型检查、候选加载回归、源码和编译候选完整合成实模 | 最终编译候选未通过完整 Run；真实应用业务验收、安装重启、部署发布均未完成 |

## 规则拥有者与新呈现位置

| 原呈现或重叠 | 新位置及保留语义 | 验证 |
| --- | --- | --- |
| RESULT_CONTEXT_ASSESSMENT_INSTRUCTION 同时在 System 和 submissionContract | 完整语义在 System；当前数量、顺序、结构、Runtime 身份归属留在 contract。只有明确供应完整 System 说明的内部入口省去副本；独立 assessmentView 仍有完整说明 | result-context、submission、两协议最终 HTTP 体每次一份 |
| operation 原则与详细规则同时在 System、execution_context.operationProfile、dynamic_prompt_context | System 保留 topLevelPrompt；Runtime profile 提供详细规则，其他位置保留身份。standalone builder 默认完整；classification-only 更正为 guidance-only，不产生授权 | 精确标记计数、规则更新、来源版本、精确 Skill 与前缀回归、模型实际动作 |
| profile 规则移动后的来源和载体 | 使用既有 contextValueSource 与 renderPromptBlocks。System profile 与 Runtime profile 分别登记真实派生内容、版本和作用域；Runtime 后缀单独成段，重装配继续维护 legacyContentSha256 | presentation/projection/prefix/history 共 139 项通过 |
| patch 定位仅靠说明与 Runtime 拒绝 | hunk schema 用完整 oneOf 分支表达 startLine/match 二选一。保留原子性、精确空白、不重叠/排序、stale 后重审内容、输出句柄和交付检查 | schema→SDK→Chat/Responses HTTP；parse/execute；实模两类 patch |
| write mode 用法重复；命令参数散在长说明 | mode 解释 create/overwrite/append 和无分隔符；command/args/cwd/timeout 字段表达真实参数和默认值。保留预算、证据、未知效果、隔离和现有 transport | 工具、执行器、输出与用户授权回归；实模 append |
| 转换器字体/渲染实现教程，搜索中的局部研究例子 | 删除无需模型选择的实现细节，泛化查询说明。保留 PPTX→PDF 限制、交付登记与 Skill 检查；搜索摘要仍不是完整证据 | 工具消费回归 |
| 解析器持有完整操作教程 | RuntimeTool 与 PlanningToolSummary 新增可选 catalogSummary；只在 resolver availableTools 选择非空显式摘要，否则原 description。Planner 和执行定义继续完整；来源、effect、dangerous 与授权集合不变 | 无/空/有摘要的真实 RunService 消费测试；旧对象、完整 Planner description、供应商字段不泄漏 |
| 目标范围反复提醒；清楚目标但缺文件的职责冲突 | 合并重复目标规则，保留精确用户主体、范围、时间、原话及 catalog 不得扩展要求。明确目标与生产准备独立；清楚目标的缺输入由 Planner/HIL 处理 | 固定解析案例与上传/HIL 继续流程 |
| 解析器与 Planner 共用“缺输入即提问”的工具说明 | 同名、同 schema、同 parse/continuation 的 INTENT_INPUT_TOOL，只说明当前解析职责。PLANNING_INPUT_TOOL 保持原完整协议；旧解析器提出输入请求仍可读取、继续 | 缺文件实模配对；15 项 prerequisites/upload 回归通过 |
| 用户权威、时间、记忆、Recovery、宿主呈现 | 保留共享权威及 HIL 作用域、精确时间语义、显式持久记忆规则、goal replan 与 legacy 路径、图表协议 | 本轮未证明可安全删除这些语义；不把保留规则记为优化收益 |

新增元数据不进入供应商原生工具字段。不调整工具排序、strict、toolChoice、默认布局、来源授权、标准执行器、上下文生命周期或正文保留策略。没有把摘要作为精确证据，也没有重放外部工具。

## 计量结果

[metrics.json](../verification/prompt-tool-optimization-20261215/metrics.json) 从类型化工具生产者构造 **26 个静态定义的子集**。这不是生产请求工具集合，也不是方案旧快照的全部 36 个工具；不含动态 Skill/MCP。字符数不等于 Token。

| 指标 | 基线 | 候选 |
| --- | ---: | ---: |
| description 字符总数 | 20,109 | 18,723 |
| name/description/inputSchema 序列化字符总数 | 36,842 | 36,543 |
| 解析目录采用显式摘要后的 description 字符总数 | 20,109 | 5,254 |
| 显式摘要覆盖 | 0/26 | 20/26 |

工具 schema 补齐消耗了部分 description 节省。尤其 patch 实模输入 Token 合计由 6,419 增至 6,941，18 次文件工具配对均一次成功；**不能把阶段 2 宣称为普遍降 Token**。append 的输入 Token 合计从 2,128 降至 2,072。

阶段 1 的固定合成配对，每个场景每组 3 个样本，分别使用 legacy/stable/history 布局：

| 场景 | 基线→候选输入 Token 合计 | 语义/动作结果 |
| --- | --- | --- |
| Assessment approve | 11,179→10,352 | 两组均 3/3，一次调用 |
| Assessment reject | 11,179→10,363 | 两组均 3/3，一次调用 |
| operation 实际提交动作 | 10,818→10,443 | 两组均 3/3，一次调用，保留 0/false/null 和规则要求 |

usage 是适配器报告，未保留足以审计覆盖率的原始供应商 usage，因此不据此报告缓存收益。阶段级字符数、usage 和完整 Run 调用开销分开记录；缺失生产分项仍为 unknown。

## 回归和消费方验证

| 范围 | 实际结果 | 归因/限制 |
| --- | --- | --- |
| 最终上下文、Assessment、presentation、projection、两种前缀布局 | 139/139 通过 | 包括最终 Chat/Responses HTTP、standalone、更新后的来源版本 |
| 工具/执行器/来源/Skill/产物/HIL | 194/197 通过 | 3 项在原始 computer 测试基线中同样失败；本轮新增 patch schema 两协议回归通过 |
| 目录、会话、规划能力恢复、Skill 披露 | 123/140 通过 | 17 项与冻结基线同名失败；新增无/空/有摘要 3 项通过 |
| 规划、HIL、candidate recovery、旧 replan 等阶段 4 集合 | 93/114 通过 | 21 项失败在基线中都有；基线另有 3 项仅基线失败，含迁移测试路径及复制后的新断言，不能算质量改善 |
| 最后一次 Planner prerequisites/上传继续链 | 15/15 通过 | 包括旧解析入口可继续、Planner 前置提问、附件授权和重开 |
| Local、Desktop、Multi 代理与 XLSX 上传的候选加载回归 | 71/72 通过 | 唯一失败是 Desktop/Multi 呈现快照不一致，基线同样失败；加载钩子确保实际引用候选 JS |
| data-agent 候选加载回归 | 24/27 通过 | 两个导出核对缺 openpyxl，一个 Python worker 停止；冻结基线相同。必须在 data-agent 自身 cwd 执行，初次错误 cwd 的结果不算验收 |
| 内核、Local、Desktop、data-agent 类型检查 | 通过 | 消费方 paths 明确指向候选声明，不代表安装生效 |
| Multi Runtime 与 report-agent 全部产品源码类型检查 | 通过 | 全量含测试检查另因 attachment-xlsx 同时深导入旧包产生私有类型身份冲突；未宣称全量类型检查通过。实际 XLSX 测试通过候选统一加载 |

[失败对照](../verification/prompt-tool-optimization-20261215/failure-comparison.json) 没有发现候选独有的上述源码/消费回归失败。**已有失败仍然是未通过的覆盖，不能据此宣布所有应用兼容**。第三方插件、自定义远端宿主和线上在途 Run 未实际接入；类型可选和 legacy 保留不替代这些流程验证。

## 真实模型与发布门槛

模型：现有配置 deepseek-v4-flash，配置内容和凭据不复制进交付记录。所有数据为隔离合成数据。新 Run 使用 planDraft/v2、result-context-v1；不修改历史 Run。

- 阶段 1：18 次固定 Assessment/operation 配对全部通过。
- 阶段 2：18 次真实工具 parse/execute 配对全部通过，覆盖 line/unique patch 的精确空白和 append。
- 阶段 3、4：能力问答、文件请求、显式来源及缺输入均做固定配对，保留失败。部分能力解析仍出现字段修正或未正式解析成功；指定来源案例经常选择 execute，未达到预期 reply，不能称全面一次正确。
- 缺两个文件的职责修正：阶段 3 对照 0/3 保留 execute；最终阶段 4 候选 3/3 保留 execute。候选只有 1/3 一次通过，另两次使用 3、2 次解析调用。这里只验证解析职责；完整 HIL 继续由上述源码链验证，未做真实用户上传验收。

完整 Run 的三个不同边界分别保留：

| 样本 | 结果 | 模型调用/拒绝 |
| --- | --- | --- |
| 修改前冻结源码 | failed，未进入 Assessment；JSON 已写入并登记但正式交付失败 | 35 次调用，25 次拒绝 |
| 修改后源码 | completed；独立 Assessment 一次，登记并读回唯一 result.json，精确值一致 | 7 次调用，0 次拒绝 |
| **最终编译候选** | **failed，未进入 Assessment**；持续 file format does not match admitted target，后续 Recovery 提交 Runtime-derived successCriteria 失败 | **57 次调用，42 次拒绝** |

证据：[基线](../verification/prompt-tool-optimization-20261215/live-before-1/summary.json)、[源码成功样本](../verification/prompt-tool-optimization-20261215/live-after-1/summary.json)、[编译候选失败样本](../verification/prompt-tool-optimization-20261215/live-candidate-final-1/summary.json)。样本数量及非确定模型行为不支持把成功或失败归因于某一单独规则，也不支持普遍提速结论。编译候选失败不得改标完成；没有继续无限重试。

因此发布门槛未通过。下一步应保留上述 Run，单独诊断 admitted file format 对候选的呈现/绑定与 Recovery 派生标准协议，并解决环境依赖后复验消费链；不能通过放宽交付验收、接受错误 format 或删除真实失败记录推进发布。阶段 4 其余重组及完整业务发布继续保持未完成状态。

## 候选、回退与未验证事项

候选包：[zhujun-agentloop-0.1.0.tgz](../verification/prompt-tool-optimization-20261215/candidate/zhujun-agentloop-0.1.0.tgz)。SHA-256：`0ad1e21baee6707c66ce3dab7a08649e7ad44447708fc1d60c82c133acba168f`。包版本沿用仓库 0.1.0，必须用 manifest/hash 区分候选。未替换 packages/agentloop/dist 或消费方 node_modules，未修改模型凭据、服务配置、安装、重启、生产数据或历史记录。

回退：先核对 final-manifest 的 after 哈希，再按 source-changes.patch 逐项还原本轮差异；不能重置整个工作区。若后续有人继续修改同一文件，应人工合并回退，不能覆盖后来的工作。Action/Result、失败 Run 与验证证据保持原状，不重放写操作。

未覆盖：真实 Desktop 用户交互/预览下载、线上 Multi Runtime 与 HR/report 源数据业务流程、data-agent 真实数据查询业务验收、历史 v1 Run 在已部署 v2 宿主中的实际恢复、线上撤权与在途 Run、生产缓存覆盖率和长期正文增长。既有源码回归覆盖不替代这些边界。
