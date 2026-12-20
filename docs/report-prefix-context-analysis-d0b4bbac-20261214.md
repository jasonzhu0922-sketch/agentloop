# Report Run 上下文和 Prefix Cache 分析

## 证据和边界

读取 `d0b4bbac`、`6ab3fd3d` 和改造前同题 `15022038` 的 Runtime 归档。以下 Token 是供应商 usage，缓存命中为供应商明确报告；字符数是 `model.request.started` 对组装输入的分类统计，并非供应商 Token。布局及组件哈希来自 SDK 请求边界的诊断，存档不包含完整请求体。当前结果不能重建各轮完整共同前缀或供应商内部工具顺序，也不能认定模型实际理解了哪些内容。

| Run | 执行轮次 | 首轮输入 Token | 末轮输入 Token | 执行期输入 Token 总数 | 已报告缓存读取 | 比例 | 明确零命中轮次 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `d0b4bbac` | 10 | 23,945 | 56,072 | 406,325 | 53,248 | 13.1% | 6/10 |
| `6ab3fd3d` | 9 | 23,856 | 54,775 | 359,221 | 101,760 | 28.3% | 1/9 |
| `15022038` | 7 | 28,759 | 49,698 | 274,746 | 75,776 | 27.6% | 1/7 |

比例是本样本执行期各轮缓存读取 Token 之和除以输入 Token 之和，不代表后续命中率。不同模型和改造前后配置、流程、时间不同，不能当作受控实验。

## 具体变化

`d0b4bbac` 执行期首轮至末轮输入从 23,945 增至 56,072 Token，约 2.34 倍。组装输入由 88,831 字符增至 170,568 字符；增量 81,737 字符中 Runtime context 增加 62,964，工具 schema 增加 5,886，其他工具结果增加 11,047，余量来自动作参数和 Skill 结果。Runtime context 统计是布局编码前的组成，包含当前必要状态与 Skill 等，不能把全部增量认定为冗余或 MCP 负担；其内部哪些是可共享的精确重复，现有采样还不能证明。

`6ab3fd3d` 的输入和上下文增长形态相近，但末轮略少：23,856→54,775 Token，Runtime context 增 65,981 字符。两次最终都经过报告 MCP 取数、物化和生成；不同模型、额外的账套 Result 物化，以及模型各自决策使轮次并不完全对齐。

### MCP 精确重复核查

对 `d0b4bbac` 的三个原始 MCP Action Result，逐项比较 `text`、`content[].text` 与 `raw.content[].text`。账套 Result 的三份文本完全相同，额外两份合计 1,322 字符；两条报告数据 Result 各有三份相同的 179 字符摘要，额外各 358 字符，合计 2,038 字符。这是正式 Result 封装内部的精确重复，不表示全部这些重复都在每轮实际请求中发送。报告结果的主要明细在 `raw.structuredContent.payload`，并未在这三份 179 字符摘要中重复。

离线调用当前 `projectEvidenceContext` 并逐条输入这些正式 Result：账套结果识别出 2 个精确值共享引用；两条报告摘要低于现有共享门槛，分别未产生引用。此单源重放仅证明编码器的行为，不能代替历史供应商请求重建，也不能把原始字符节省数当作实际 Token 节省。另一个独立载体路径 `projectMcpTransportAliases` 对原生工具消息做投影，不能假定这两种路径都完整覆盖了每一轮的每个来源。

`context.assembled` 记录显示，在两次报告 MCP 调用之后，进入工作集的精确 Result 正文总量由 5,720 字符增加至 17,106 字符；结束前为 22,425 字符。这些计数不是最终 wire 字节，也不能与原生消息计数直接相加推断重复。MCP 原始三份文本的已证实重复规模远小于 Runtime context 约 62,964 字符的增量；当前记录不足以把其余增长逐字段归因。下一步应在类型化来源和最终编码边界做按载体的精确范围统计，并复验实际 MCP 业务，不以删除 `raw` 或隐去精确值来压缩。

### 与现有上下文精简能力对照

Run 的 `context.assembled` 显示，报告 MCP 两次成功后，原生消息数从 canonical 的 12 个投影为 3 个，4 个 exchange 已吸收到工作集；在生成报告之后的检查点，从 20 个投影为 7 个，6 个 exchange 已吸收。说明该 Run 确实执行了现有的原生历史投影和交接；消息数减少不等于等量内容已从整个请求消失，因为当前精确 Result 转入了工作集。

以当前源码、原事件和原 Result 离线重建工作集，比较 `encodeSelectedContext` 应用于此工作集的前后字符数：

| 检查点 | 正文 Result 数 | 编码前 | 编码后（含编码说明） | 减少 |
| --- | ---: | ---: | ---: | ---: |
| seq 127，账套查询后 | 1 | 8,616 | 7,138 | 17.2% |
| seq 243，报告 MCP 两次成功后 | 5 | 33,901 | 30,637 | 9.6% |
| seq 310，准备生成前 | 6 | 37,744 | 34,790 | 7.8% |
| seq 359，产物验收后 | 7 | 41,762 | 38,800 | 7.1% |

四个检查点重建出的当前 Result 个数及正文总字符数与各自 `context.assembled` 计数一致。重放解析本地精确引用并恢复 JSON Result 后，逐字段与原工作集相等，包括 Result 身份、参数、正文、零值和原生顺序。但这只验证局部工作集的当前源码编码；不能证明历史完整 Runtime 上下文采用相同编码、这些值以相同位置发给供应商、模型理解或正确使用了它们，也不能把字符比例当作实际 Token 节省。seq 385 离线重建出 9 条／31,563 字符，而运行时记录为 8 条／22,425 字符，说明离线缺少线上当前视图、预算或原生驻留等条件；不将其用于收益结论。重放程序见 [replay.mjs](../verification/report-context-slimming-20261214/replay.mjs)，输入为原归档快照和归档根目录。

在 seq 243 的离线工作集中，5 条 `currentEvidence` 记录序列化后约 26,559 字符，其中原 Result 正文合计 17,106 字符；其余包含 JSON 字符串转义、动作参数、身份和各自的 tool receipt 等。工作集整体余下主要是 actionHistory 约 2,744 字符和 evidenceInventory 约 2,560 字符。编码把可还原的规范 JSON 转为对象并共享长重复值，但条目身份与短字段重复、必要回执和跨载体重复仍占空间。不可把前述差额全部视为无用内容；需要按同一来源与版本核对实际载体，识别可共享的精确值后再改动。

因此现有功能**局部有效但不足以解释或遏制本次总增长**：它压缩了真实 Result 内的一部分重复，也把部分原生历史迁入工作集；同一完整请求中工作集、Runtime base、动态 frame、原生消息和工具目录的精确重复及最终净收益，目前缺少完整的同源同范围观测，不能据此断定精简已全面生效，或把 `wireVerified` 当作无冗余证明。

两个当前 Run 的请求均记录 `history-prefix-v1`。`d0b4bbac` 首轮激活 Skill 后，第 2–10 轮 `instructions` 哈希一致；但这只能证明该诊断组件的字节一致，不能证明供应商内部整个缓存前缀一致。Skill 加载后固定正文变化、工具集合变化或历史投影改变时，重建前缀可能符合契约。

`d0b4bbac` 第 5→6 轮历史组件由 5 个降至 3 个 provider wire items、6,571→1,499 字节，表明历史布局发生变化；该轮之前有结构化工具结果投影事件。不能仅凭这些有界信息判断是非法释放或错误重排，也不能据此证明模型丢失必要内容。第 5→6 轮工具组件字节数同为 41,517，哈希不同；现有归档无法判断是顺序、schema 还是其他字段变化。源码确实有按阶段偏好重排目录的路径，是否解释本次变化仍需实际发送体证据。第 8→9 轮工具组件大小及哈希均变化，与生成后新动作/能力可用有关的可能性需要进一步核对。

`d0b4bbac` 第 5–9 轮供应商均报告零缓存读取，其中第 8、9 轮总耗时分别 45.12、38.13 秒，首流事件 40.61、36.54 秒。第 9→10 轮的 instructions、tools、history 和 orderedPrefix 四项哈希均一致，但第 9 轮缓存为 0、第 10 轮为 16,384 Token；这进一步说明组件哈希一致本身不能替代供应商命中事实，且缓存零和慢存在相关性而非已证实因果。

## 诊断缺口

当前两条 Run 的所有执行轮次均报告 `comparisonAvailable=false`，`historyContinuity.change=initial`，因此不存在自动记录的跨轮共同前缀或 append/rebuild 证据。检查当前源码，`RouterModelCatalog.resolve()` 每次调用 `registry.create()`，`LlmProviderRegistry.create()` 构造新模型，而 `PromptCacheDiagnostics` 存在模型实例内部。这条路径可以解释每次请求都成为诊断初始样本；但当前源码与历史部署可能存在差异，需在对应宿主版本与真实请求中复验。共享诊断状态需按模型、Run、阶段、协议和布局正确隔离，遵守凭据轮换、并发、有界保留和重开语义，不能通过冻结供应商适配器来破坏密钥刷新。

本轮源码修复把有界诊断存储提升到模型注册表，同一注册表的同模型、同 Run、阶段、协议与布局下，不同适配器实例复用；其他模型或 Run 不复用。注册表仍按宿主的配置修订保留，适配器仍在每次调用时创建、读取最新凭据。诊断明确标注比较发生在 SDK 编码且 HTTP 派发之前，不能推断供应商已收到或命中；重启、存储过期或被逐出后对比仍为 unknown/initial。`comparisonScope` 的描述值同步修正为 `same_diagnostics_store_model_run_phase_protocol_layout`；仓库未发现读取旧描述值的消费者。旧事件仍按原值读取，不迁移旧记录。

`contextPresentation.wireVerified=true` 是类型化来源呈现与编码映射的局部核对，不是整个 Prefix Cache 契约、供应商缓存命中或完整业务需要覆盖的证明。它统计的 `repeatedAtomBytes=0` 只覆盖声明的编码 atom，`semanticDuplicateCoverage=unknown`，不能据此断言没有重复。Skill 正文和动态状态仍须结合两种协议在 HTTP 边界验证。

## 本轮验证和后续

源码回归：`prefix-cache-contract.test.ts` 与 `history-prefix-contract.test.ts` 38/38；统一上下文投影和呈现 27/27；多 Runtime 代理 `prompt-prefix-proxy.test.ts` 8/8（需要本机监听权限）。候选内核 + Runtime Host 模型目录测试 3 通过、1 项 PostgreSQL 专用测试跳过，覆盖实际 HTTP、跨实例前缀对照、动态内容、Run 隔离及凭据轮换；Report MCP/规划消费路径 4/4；内核、Multi Runtime 和 Local Runtime 源码类型检查通过。测试未覆盖所有下游应用；不能把合成 SDK/代理边界测试当作这两个历史 Run 的完整发送体核验。

补充隔离真实模型验证：使用候选内核与真实已配置模型、只读 MCP 启动 Run `9cc52400-1413-48b4-8e48-d7a22494d0ce`，最终 completed 并生成 42,240 字节 DOCX。10 个执行期请求第 1 次比较为 initial，第 2–10 次均得到跨轮比较；供应商报告输入 374,783 Token、缓存读取 45,056 Token（12.0%），其中 5 次明确零读取。Skill 激活后的后续轮次 instructions 未变；history 记录了 append、unchanged 和 4 次 rebuild，不能把 rebuild 本身认定为违规。报告 MCP 先有两次失败、参数修正后两次成功，故这次业务链通过不证明首次决策或时延问题已解决。该隔离脚本使用真实模型但不是正在运行的多 Runtime Host；Host 侧的跨适配器和凭据轮换由前述 HTTP 集成测试覆盖。未安装或重启用户服务，也不能据此回溯历史 Run 缺失的比较记录。

新增同题隔离真实 Run：按“生成宝钢股份2026年9月份的预付账款超期提示报告”运行 `debfac00-3850-4c5d-9a38-2a8f27df0e96`，使用当前源码、真实配置模型和两个只读 MCP，最终 `completed`，生成 42,240 字节 DOCX。产物位于临时隔离工作区，不是多 Runtime Host 上已发布或交付给用户的 Run。13 次模型请求输入合计 489,892 Token，缓存读取 79,872 Token（16.3%），6 次明确零读取。账套查询 Result 为 3,534 字符；预付报告 MCP 两次先返回 `invalid_arguments`（各 1,046 字符），随后两次成功 Result 为 2,445 与 6,637 字符；成功数据 Result 共 9,082 字符。

本次执行首轮至末轮的互斥顶层输入组成由 90,498 增至 172,544 字符（增量 82,046）：Runtime context 45,577→109,139（+63,562），tool schemas 29,636→35,363（+5,727），other tool results 0→10,771（+10,771），assistant tool arguments +1,280，skillResults +706；system prompt 和 user message 字符数不变。Runtime context 的 +63,562 与历史 `d0b4bbac` 的 +62,964 接近。活动 Skill 的完整加载上下文为 6,514 字符；其中源文件 Markdown 正文是 3,607 字符，Runtime 通用包装与动作目录是 2,890 字符，另有 17 字符闭合标签。末轮单独的 `skillResults` 顶层载体为 706 字符。工具 schema 在 Skill 激活后增加 4,597 字符，并在后续阶段再增加 1,130 字符。由此可确认大增量确实出现在 Runtime context，但不能把这整个桶归给 MCP 返回：载入 Skill 的 6,514 字符只占其中一部分；成功的报告数据 Result 共 9,082 字符，另有计划、绑定、工作集、Result 身份与回执等运行状态。

分轮观察也显示，Runtime context 在成功业务取数之前已从 58,915 增至 65,147 字符；两次失败 MCP 调用之后到 78,478；两次成功取数之后到 91,295。成功取数后的下一轮 `otherToolResults` 为 0，Runtime context 则保持约 91.3k，符合原生历史结果转入 Runtime 当前上下文的投影路径；这还不能证明每段 Result 正文是否在其他载体重复。到末轮 `otherToolResults` 为 10,771、Runtime context 为 109,139。因执行请求事件只记录 Runtime context 总字符数，没有按其 `promptSections` 保存子段长度与来源映射，无法准确分拆本次 +63,562 中的 currentEvidence、工作集索引、回执和其他状态，也不能计算跨 carrier 的精确重复量。Assessment 诊断另记录 110,836→107,382 字符的来源/投影编码（减少 3,454，约 3.1%，6 个共享引用，`parsedResults=0`）；这是 Assessment 路径的单独统计，不与执行上下文增量相加。

这次 Run 复现了“约 6.3 万字符增长在 Runtime context 桶内、工具 schema 另增约 5.7 千、历史工具结果另增约 10.8 千”的结构。下一步若要把 Runtime context 内部归因到 Skill、工作集字段、MCP Result 和 receipt，需要在请求构造期按现有类型化 `promptSections` 记录分段字符数及来源/版本/scope/selection 映射，并在同一请求的最终编码边界核对；不应只从总 Runtime 字符数推断，也不应把不同 carrier 的字符数直接相加成独立数据量。

### Skill 与 MCP 载荷细分

这次实际加载的 `SKILL.md` 源正文为 3,607 字符；Runtime 再注入 2,890 字符通用包装，占加载上下文的 44.4%。包装包括 package 身份、只读根目录、named-action-only 规则、861 字符的通用执行器说明与动作清单、Human-in-the-Loop 通用规则，以及重复的“Base directory”和“Read-only package directory”两行（两行的路径值相同）。本次只有一个 executor、两个 action；加载上下文又列出这两个 action 的 ID 和工具名，而 `toolSchemas` 同时提供相同 action 的工具描述及参数 schema。这里重复的是目录、标识和通用调用指导；参数 schema 本身没有再复制进动作目录，仍由工具定义提供。动作目录可能帮助模型把工具名映射回 Skill 工作流，但当前单 executor 场景下可合并为更短的提示。这些都是 Runtime loader 上下文，不应记作 Skill 作者正文。Skill 正文本身也有可合并的规则：规划契约和编号规则重复账套来源／目录查询；独立 DOCX、统计 JSON、目标绑定和状态处理在规划契约、编号 3–5、成果要求中多次出现；普通取数步骤之外还常驻 >32 个 Result 的分层索引和 producer-exchange 失败配对流程。精简时应保留一处常规流程与一处领域边界，把低频容量及失败分支放到按需读取的位置。

Report Data MCP 本身仅公开两个工具，JSON 序列化目录约 2,058 字符（主调用说明 426、主调用 schema 1,030、读回工具 540），描述覆盖 4 个 source、19 个 operation；它只是本 Run 34,233 字符执行工具目录的一小部分。两次成功结果分别是 RPT02 的 1 行／7 字段和 RPT01 的 8 行／22 字段，行正文分别 182 与 4,410 字符；RPT01 有 20/22 个字段名被预付报告 Python 实现引用，RPT02 有 6/7 个字段名被引用。两份 payload 之间没有相同记录哈希。现有证据不支持把这 9,082 字符原始业务正文判断为过宽或字段大量冗余；个别未直接引用字段仍需领域确认后才能裁剪。

更明确的冗余出现在 Runtime MCP 结果包装。服务端原始 MCP 返回以 `structuredContent` 承载完整数据，另用 179 字符的 `content[].text` 传送简短摘要，没有把完整行数据再编码进文本。AgentLoop loader 再把这段文本复制到顶层 `text` 和 `content`，同时保留完整 `raw`，并从同一文本生成约 1,015 字符的通用 `evidenceReceipt`。两次成功 Result 的正式封装各比原始 MCP 响应多 1,610 字符；本 Run 的两次失败调用也各有约 751 字符包装增量。模型上下文投影会删掉顶层别名，单个成功 Result 可由 2,445/6,637 字符降至 1,984/6,176 字符，但仍保留原始结构化内容、一次文本摘要和 evidenceReceipt。这里存在可优化的重复摘要与通用回执体积，但与约 63.6k Runtime context 增长相比是次要项，也不能据此删除正式 Result 的来源身份和审计字段。

同一 Run 的两次 `report_data_call` 先被模型发成 JSON 字符串而非对象，MCP 返回 `arguments must be an object`；随后修正为对象并成功。Skill 和 action schema 已说明应原样传 `calls[].arguments`，但模型仍需把准备结果重新编码进通用 `{source, operation, arguments}` 工具契约。该失败更指向工具交接契约的可执行性与 schema 精度，不是返回正文过长的证据。`prepare-inputs` 和 `generate` 还各自复制完整 `request` schema；配合 Skill 正文重复的公司和交付规则，可作为后续精简 schema/绑定流程的候选点。

使用安装重启后的真实 Run 验证跨适配器诊断及实际命中，特别核对工具目录相同集合和 schema 的顺序变化原因。再以真实 Run 按来源与 carrier 对 Runtime context 增量做细分，核对精确内容、现用范围及来源重复，再决定是否能去除重复包装。不得仅依据缓存收益释放内容、冻结过期授权或调整工具排序。另以同模型配置重复测试和供应商 request ID 排查等待，区分缓存、服务端状态与模型生成差异。
