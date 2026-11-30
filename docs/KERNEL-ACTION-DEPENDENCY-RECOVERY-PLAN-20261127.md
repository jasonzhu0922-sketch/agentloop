# AgentLoop 行动、依赖与恢复优化实施方案

日期：2026-11-27。状态：仅完成方案；本轮未实施以下接口、代码、测试或安装包。

目标契约：用户目标与授权进入既有 CanonicalRunState/Grant；每次普通模型决策消费可定位的当前证据；受控动作提交真实 Action/Result；后续决策、恢复和评估从同一账本派生事实。历史成功定位、执行成功、证据成立、目标满足分别判断。

本方案依据 [三层方案](/Users/zhujun/coding/data-agent/docs/three-layer-action-evidence-optimization-20261127.md) 及用户本轮执行指令。后续实施只修改内核及其测试/文档，交付可独立安装包与迁移说明；不修改 data-agent 业务目录、SQL、manifest，不替消费者安装，不重启共享服务，不提交、推送、发布。真实数据库和生产 Runtime 不属于本任务工具授权。

## 1. 本轮核查与证据边界

已检查仓库及上级目录的 AGENTS.md，并搜索仓库隐藏目录；本次未发现该文件。实施开始时重新检查，不把本次结果视为永久约束。

核查基点为 `main`，HEAD `1f00fc44020b83f549ad324875f0e2ad83504ab2`，工作区已有相关未提交改动及未跟踪文件。源码身份是该 HEAD 加当前工作区，不能写成纯 HEAD 构建。本轮只新增本方案文件，保留原有内容和暂存状态。

已读取的证据：

- [review.md](/Users/zhujun/coding/data-agent/outputs/repetition-path-analysis-20261127/review.md)、[diagnostics.json](/Users/zhujun/coding/data-agent/outputs/repetition-path-analysis-20261127/diagnostics.json)、[focused-events.json](/Users/zhujun/coding/data-agent/outputs/repetition-path-analysis-20261127/focused-events.json)、[replay.json](/Users/zhujun/coding/data-agent/outputs/repetition-path-analysis-20261127/replay.json) 及 replay.mjs。
- [原始事件](/Users/zhujun/coding/data-agent/outputs/context-optimization/isolated-1795762923094-11fcc0e6/5ac7eaa2-7f7a-4bc9-bef1-3f26a0dfebf7.events.json)：474 个已导出事件，seq 范围 1–633，不能把数组下标当事件 seq；文件 SHA-256 `b31c47a52350534701957be743b23373b235548a55c83618327048114df26a4d`。
- [package-provenance.json](/Users/zhujun/coding/data-agent/outputs/kernel-integration-20261127/package-provenance.json) 及 [TiDB 补丁](/Users/zhujun/coding/data-agent/vendor/patches/tidb-history-index.patch)。上游包 SHA-256 为 `087f5c7ea39f41acf6c931ec341cbd2863c564c0263a6f5e25bbe8c17fcbccff`，消费包为 `e6021b5b34496c63901f3e7d881f05177835d8fd2bb567832d60b7bf42fe225c`；记录的唯一文件差异是 `dist/storage/runtime-history.js`。

Run `5ac7eaa2-7f7a-4bc9-bef1-3f26a0dfebf7` 的 396.895 秒、20 次模型请求、六次相同检索、四次相同 367 字符请求文件写入尝试来自以上归档。完整历史 Provider 请求正文没有录制；不能声称模型没有看到某段正文，也不能将全部重复行为归因于下面的机制缺陷。

本轮用 Node `v26.0.0` 直接导入当前源码 reducer，对原事件做只读回放，未运行会覆盖 replay.json 的原 replay.mjs。仅核对 committed records 的成功定位和 outcome，没有把空 native messages 的诊断当成 Provider 完整回放：

| 事件前沿（seq 小于该值） | 当前源码 priorMatchingSuccess 数 | 诊断副本按已观测同 SHA 对齐版本后的数 |
| --- | ---: | ---: |
| 128 | 0 | 0 |
| 162 | 0 | 0 |
| 193 | 0 | 1 |
| 224 | 0 | 2 |
| 255 | 0 | 3 |
| 287 | 0 | 4 |

这复现了当前源码的依赖匹配缺口。同 SHA 对齐仅是定位实验，不能用作生产版本规则。前沿 467、499 的失败观测仍只有 failed/unknown/execute；前沿 590 的当前执行成功也未补回旧失败的执行边界。

## 2. 当前实现核对与修复边界

| 能力 | 当前源码证据 | 后续处理 |
| --- | --- | --- |
| 成功定位 | `runtime/decision-working-set.ts` 的 actionKey 仍将整个 basis.workProductVersions 纳入 hash | 修复真实输入依赖建模，不改实际执行次数 |
| 执行前事实 | `runtime/action-effect.ts` 与 ToolRegistry 已标记 not_started；Action repository 已持久化 effect_state | 复用并贯通；不再建立另一套判错器 |
| 事实丢失 | `agent-loop.ts` 的 executePrepared catch 将异常变成 publicErrorMessage，写 tool.failed 时固定 unknown/execute；committed records 还按事件类型重建 phase | 在首次序列化前保留结构化事实，统一派生 |
| immutable 输入 | `skill-action-tools.ts` 将 evidenceInput 转为 computationInputs；`computer-tools.ts` 的 workflow 匹配也依赖该字段；executor 同时交给计算及 workflow 验证 | 三处一同解耦，不能只改一个映射 |
| 已有动作测试 | `skill-action-tools.test.ts` 已含 immutable 输入，但 fixture 同时输出 commandComputation/v1 | 补普通生产者回执场景；不能沿用“当前测试没有 immutable 输入”的旧描述 |
| 双身份、包与权限 | 已有 invokedToolName、skillActionBinding、包 hash 重核验、原 command 委托、Grant/Host policy 检查 | 保持现有链路并增加跨投影回归 |
| 取消、超时 | executor 已保留执行回执、输出及文件变化，outcome 已处理取消/超时 | 回归启动前和启动后边界，不重写或降级 |
| 文件冲突 | executor 的 create 冲突仍建议 set mode=overwrite | 改为冲突事实、既有身份和核对入口，不保证 Host policy 允许覆盖 |
| 资源身份 | WorkProductObject/Version 已有 workspace、path、versionId、SHA、来源 observation；ResultRef/结果读取已存在 | 使用现有对象和版本，不增加资源数据库或状态维护模型 |
| TiDB 历史 | `storage/runtime-history.ts` 创建索引的 catch 仍只检查错误文本 | 将 driver code/errno 的精确处理纳入源码及测试 |

执行链继续是 RunService → ToolRegistry/原 command policy → 既有 Action tracker → ComputerExecutor/Host transport → Result commit → 现有事件与投影。模型负责正常决策；不加入重复检测代理、业务工作流引擎、固定业务阶段或维护轮次。

## 3. P0-A：真实输入依赖与历史成功定位

### 3.1 每次执行与匹配依据分开

每次执行保留独立 actionId、fence/attempt、toolCallId、ResultRef，以及实际读写和文件版本历史。actionKey 只用来定位历史候选，不能吞调用、合并写效果、改 replayPolicy 或建立缓存许可。

匹配依据复用既有 checkpoint、tool.planned、Action metadata 和正式执行回执：

- 身份包括 tenant/owner 的现有授权边界、workspace、Run、Plan（含版本）、Step、已核验 packageHash/Skill/executor/action、invokedToolName 与底层 operation、实际 effect；显式刷新范围或授权变化不能沿用旧候选结论。
- 领域参数保留实际类型和原值；剥离的只能是既有模型上下文封套及可信声明明确为传输用途的字段。输出位置不机械成为输入依赖，但默认保留输出选择差异；不同目的地的效果不能仅因计算内容相同而等同。
- 输入以已解析资源身份和读入版本为依据，保留 bytes/SHA 与来源 Result/observation；已观测外部来源版本单列。read-write 分别记录开始读取版本和结束写出版本，写出版本不倒灌进该次读入依赖。
- 未声明路径、未观测来源或通用命令的隐藏输入必须标记依赖覆盖不完整/新鲜度未知。不得把“没有声明”解释为“没有输入”。

当前模型请求的 basis 早于模型给出参数，不能事后改写它来假装输入早已确定。请求 basis 保存当时可见身份；具体调用在 prepare/执行前由可信解析器绑定读入依赖，持久化到同一次调用的现有记录，并在真正启动前复核。恢复按精确调用关联读取该片段。纯投影索引可丢弃重建，不新增权威账本。

### 3.2 匹配与保守降级

输入版本相同才形成完整依赖匹配。不同 versionId 默认保持不同，即使 SHA 相同也不全局归并；只有可信资源契约明确允许按内容比较时才记录内容等价关系，并保留两个原版本。输出文件同字节重写和无关文件变化不参与该动作输入 key，因而不破坏既有成功定位。

定位结果给出精确 ResultRef、匹配/不匹配原因、依赖覆盖、新鲜度已知/未知和来源版本。依赖不完整只能呈现历史候选；不能标记为已验证可复用。用户刷新仍正常执行；历史成功提示不能阻止新读取或自动重放写操作。

原 committed fixture 没有新声明时，仍能保留相同接口、包、作用域和原参数的历史成功入口；完整依赖未知应明示。不得为让旧 fixture 命中而批量删除 workProductVersions、根据 output/query-plan 等字段名猜角色，或向原归档补造输入事实。可验证的资源声明与来源只能来自对应 hash 的包、已有正式回执或关联的权威记录。

**回归落点**：current-action-decision、decision-working-set、committed-decision-basis、work-product-observations 和固定事件回放。增加真实输入/来源版本、包、owner、Run、Plan 版本、Step、workspace、刷新变化的反例；相同输出重写仍保留两次 Action/Result。原“任意文件变化都阻止匹配”的测试应拆成真实输入阻止、无关变化不阻止，保留原场景归档并说明契约修订，不能只改预期求绿。

## 4. P0-B：同一个执行事实贯穿在线、恢复与评估

### 4.1 复用原始边界

以已有 action-effect 和 commandExecutionReceipt 为起点，建立一个共享的事实规范化函数/类型，由权威执行边界填写；它是派生工具，不是第二套状态机。AppError 的结构化 details、policy 返回的字段定位、原始 phase 和执行回执在转为 publicErrorMessage 前保存。

传递的事实包括 action/attempt/fence、双身份、invocationStatus、operationStatus、真实 failure phase、字段 JSON Pointer/schemaRef、startState、completionState、effectState/effectScope、原错误码和可信诊断来源。现有 prepare/execute/operation/runtime 分类不足表达具体子阶段时，只扩展结构化阶段字段，不依错误字符串补猜。

必须保持三条独立轴：

| 事实 | 正确表达 |
| --- | --- |
| 策略/preflight/文件冲突在效果前拒绝 | invocation failed/rejected，startState=not_started、effectState=not_started；operation 没有成功结果，不能伪装为执行成功 |
| 已启动后断连、取消、超时，外部效果不明 | 保留 started 和真实终止状态，effectState=unknown；不能因 workspace 无变化、后续成功或模型陈述改成 not_started |
| 正常返回进程成功，但某项证据不成立 | 操作结果与证据校验分别保留；不能把坏证据盖成好证据，也不能把已发生操作说成没执行 |

ToolRegistry 的 WeakMap 标记适合原进程边界，不能作为重启协议。应把同一个已判定事实写进 Action 的既有记录与事件，沿 ToolOutcome → tool.failed/rejected/completed → Result/Observation → 原生 tool message → committed records → working set/currentEvidence → recovery transcript → assessor 传递。所有视图使用同一派生路径，不重复分类错误文本。

失败不应被伪造成正常生产者输出。若当前 Result 发布链只支持正常返回值，应在现有 Action/Result 提交边界保存中性失败观察及其关联引用；不制造成功业务 Result，不绕过 fence/事务、不建立独立失败库。记录 schema 及生成声明同步更新。

### 4.2 旧事件、修正关系与并发

原事件中能看到 action.failed 的 not_started（例如 seq92、461），但这些 action 事件与 tool.failed 没有直接携带完整双向调用关联。不能凭相邻 seq、相同错误码或同一步唯一猜测补回事实，尤其不能在并发情形这样恢复。新事件必须带精确关联；旧归档仅在已有 Action metadata/可信导出映射证明关联时补充投影，否则保留 unknown 并说明缺失字段。本轮没有为此读取业务数据库。

技术修正关系复用现有 Result binding 的 correct_prior 语义及已提交调用/资源身份。模型可以随正常决策提出关联，但它只是候选；Runtime 验证作用域、包/动作、输入依赖、被修字段范围、前次 not_started 和新 Result。路径修正前后参数不同，不能直接套相同参数 key；无法证明修正范围或多候选时并列呈现。

已验证修正后，当前视图显示“旧尝试未启动；后续调用成功且 Result 可读”，旧错误留在历史入口。只取消该旧技术诊断对当前调用的适用性，不关闭 canonical 业务缺口，不消解其他未知效果，也不因 success 数量较多就吸收失败。没有 Result 的旧失败仍按 Action/toolCall 精确引用，不强造 ResultRef。

**回归落点**：runtime-actions、tool-registry、skill-action-tools、committed-decision-basis、current-evidence、recovery-transcript、source-evidence-recovery、assessment-contract、HIL/取消/并发及重启。对同一账本比较在线投影与销毁内存后重建结果，检查值、身份和字段指针，而不只匹配提示文字。

## 5. P0-C：通用输入溯源与计算协议分离

现有 SkillExecutionInput 文档已将 evidenceInput 定义为来源捕获，故纠正错误映射不需要把普通生产者迁移成计算生产者。

实施分成三个独立校验：

1. **输入身份与不可变**：复用 executor 的受控路径解析和 hash 捕获，在启动前绑定工作区对象/版本，结束时核对不可变输入。溯源回执进入同一 Result，保留开始/结束身份与错误。启动后输入变化不能抹掉进程、文件变化或未知外部效果。
2. **workflow**：withWorkflowEvidenceBinding 从可信动作与通用输入绑定匹配 workflow，继续核验 packageHash、声明动作和精确 argv。不能因字段解耦使合法 workflow 不再匹配，或允许任意命令发布控制信号。
3. **计算声明**：原 command 工具显式 computationInputs 和生产者显式 commandComputation/v1 仍保持计算契约；具名动作要通过受校验的动作级计算声明明确选择，不能因为 evidenceInput 非空就自动开启。缺输入、输出、facts、inputRefs 不一致、输入变化、非零退出和取消/超时仍拒绝相应计算证据。

通用输入捕获与计算验证可以共享底层文件读取/hash 实现，但不能共用“出现输入就要求计算输出”的开关。只将显式计算声明的输入送入 bindCommandComputationEvidence；workflow 使用完整的通用来源绑定。同步修改 command parser/preflight、执行器参数、workflow 授权匹配、Grant 中绑定元数据、导出类型及所有错误引导。

普通生产者 fixture 用中性 JSON 回执和已有 workflow evidence，不连接 SQL 网关；验证来源 hash、workflow、Action/Result 成立且无 computationEvidenceFailure。另保留真实计算生产者 fixture，不能把所有 computationEvidenceFailure 清掉。

领域状态仍由 Skill/生产者拥有。若需接入通用 outcome，使用生产者显式声明并由 Runtime 验证的版本化中性结果结构；指定唯一 schema、状态枚举及与执行失败冲突时的优先级后再启用。普通 stdout 的 status/completed/rows 等键不能自动成为业务成功。该可选扩展不能阻塞前三项修复，也不能以 SQL 专用判断替代它。

## 6. 资源与路径契约：在原扩展点收敛

### 6.1 最小接口路线

继续使用 `agentloop.skillExecutors/v2` 的 input schema/serialization 和现有 evidenceInput；P0 先修正其来源语义。后续资源角色采用 **SkillExecutionInput 内一个可选的受校验资源声明**，以现有 WorkProductObject/Version 和 ResultRef 为身份，不新建资源表、全局 alias registry 或应用解析器。

该声明需表达输入、输出、read-write、工作区基准、输入是否不可变及版本要求。这里只确定扩展位置和语义，字段名称/完整 JSON schema 在实现前以导出类型和 authoring guide 共同定稿；本文概念不能直接作为可调用 API。evidenceInput 与新角色声明若语义重复或冲突必须显式拒绝，不悄悄设优先级。read-write 不得把同一对象整个标为执行期间不可变。

同一份已核验声明编译 Provider schema/描述、参数引用解析、containment/symlink、输入快照、输出观察与 argv；禁止五处各自实现字段推断。模型收到工作区内资源身份及版本，显式 `@workspace/...` 可作为现有传输入口；宿主绝对路径只在 Runtime/transport 内解析。普通 CLI 路径语义保持独立。

精确输入引用由现有 Result 的资源记录、workspace/path/versionId/SHA 共同核对；若需承载新引用形状，扩展现有工具/manifest 引用 schema 并版本化，不能把 ResultRef 直接假称为已存在的文件引用 API。陈旧版本可以作为授权的历史读取对象，但不能冒充当前输入；精确版本执行不满足时在启动前拒绝。

### 6.2 用途、冲突与权限

Work-product 中模型可提交的 role 是解释/选择，不是草稿覆盖权限。可信资源用途来自宿主政策、生产者声明和已验证消费记录；模型不能将正式证据重标为草稿。内核提供既有资源/消费事实，应用后续自行接入用途政策，本任务不替 data-agent 修改它。

create 冲突返回 CONFLICT、真实 not_started、授权可见的既有对象/版本/SHA/bytes 和核对入口（文件读取或原 Result）。观察不到版本时明确未知，不为填字段生成假版本。诊断不承诺 overwrite 可行；仍由 Host policy 决定。相同内容也保持第二次 create 为冲突，不合并成另一次成功写。

检查与消费必须重新核对版本/hash，避免冲突后文件已被并发修改的竞态。使用原子 create/既有写入保护，不能用先 exists 再无条件写入替代。越界、系统目录、只读包、symlink、跨 workspace/owner/Run、过期输入引用和包变化均维持拒绝。

**验收**：367 字符请求首次成功后，后续读取/消费同一精确资源即能继续；Host fixture 仍禁止 overwrite。另测内容不同、版本过期、read-write 读写版本、同字节两次写和证据重标攻击。内核测试验证合法路线存在，不要求模型必选某条路线。

## 7. 输入成本：先测量，再评审呈现

观测基线是工具数 16→31、首个执行输入 tokens 21,048→28,902、load_skill 后 36,872→50,057；原请求正文缺失，不能将全部增量精确分摊给 schema。

优先扩展现有 ContextAssembler/模型请求诊断，按同一请求记录完整工具定义、Skill 正文/加载说明、当前精确证据、历史错误、其他指令各自的序列化 bytes/字符和估算 tokens，以及最终 Provider usage/cache。估算项不能伪装为可相加的实际 tokenizer 账单。记录工具身份/schema hash、包/配置 hash 和必要的脱敏输入视图，凭据和无关业务数据排除。

基于现有 Skill 激活和工具目录评审渐进呈现：候选是已授权动作保留可发现目录，仅对当前激活动作展开完整 schema；通过原 load_skill/正常调用更新呈现，不新增维护模型轮次。Provider 如不支持安全地变更呈现，保留完整定义并报告成本，不制造第二个调度器。

Grant 的授权集合与 Provider 本次呈现集合分离：目录精简不撤销已有授权；完整接口可在正常探索中取得，不能按检索/SQL/报告等固定业务阶段裁动作。原生 Provider 工具调用/恢复协议和双身份必须连续。

原值、复杂公式、错误和精确证据保持完整或有可读的原 Result；不能提高上限、截公式、删失败或以短字符数代替正确性。该阶段不以减少调用数作为硬门槛。

## 8. TiDB 历史索引回归归入内核

修改落点仅 `storage/runtime-history.ts` 及对应测试。创建已存在索引时识别 driver 的 `code=ER_DUP_KEYNAME` 或 `errno=1061`，保留当前 SQLite/既有消息兼容；不扩展成忽略所有 DDL 错误。不能仅新增对英文 exist 的宽泛正则。

使用可控 SqlConnection fixture 测首次打开、已有全部/部分索引后新实例重开、每种 driver 身份、其他 DDL 错误继续抛出及失败后连接关闭/重试。SQLite 持久化重开继续测；未跑真实 TiDB 时如实标记。包文件一致性核对必须包括该模块，消费方后续才可按 hash 去掉 vendor 补丁，不能叠加两次或提前删补丁。

## 9. 实施顺序与验收矩阵

| 顺序 | 交付 | 完成条件 |
| --- | --- | --- |
| 0 | 证据与基线冻结 | 保存工作区清单、逐文件 hash、既有脏改动；固定原事件及输入文件身份；先运行原套件记录失败 |
| 1 | 事实与输入接口 | 定稿现有类型的最小扩展，先贯通执行事实及通用输入捕获，提供新旧契约测试 |
| 2 | 依赖匹配与当前视图 | 使用可信绑定生成候选；修正关系、成功 Result、旧失败和未知效果各自保留 |
| 3 | 资源/路径与 TiDB | 同声明驱动解析及证据，冲突有合法消费路线；TiDB 精确错误回归进入源码 |
| 4 | 成本测量与呈现评审 | 给出可核对分项；选择或保留现有呈现，不牺牲授权/自由分析 |
| 5 | 完整验证与包交付 | 失败路径、固定事件、独立安装、包/源码/构建身份、迁移说明齐备；所有未测项明确 |

以下是必须执行的机制验收，不以 build 或 Run completed 替代：

| 验收 | 断言与反例 |
| --- | --- |
| 原事件固定回放 | 固定全事件与 provenance；原始基线与新投影并列；无需业务数据库；不改 seq、调用或输出 bytes 以造成功 |
| 真实依赖匹配 | 同字节输出变版本、无关文件变化仍有历史入口；真实输入/来源/包/授权/作用域变化不形成完整匹配；新鲜度未知显式保留 |
| 拒绝→修正→继续 | 在线与重启均呈现 not_started、精确 phase/pointer、可读成功 Result；不能只靠文字“已解决” |
| 多尝试与未知效果 | 并发兄弟不互相覆盖；乱序/重复事件、Action fence、HIL、取消、超时、断连不丢事实；未知外部效果不被后续成功吸收 |
| 原请求文件消费 | create 已成功后读取并绑定既有版本；第二次 create 仍冲突；fixture 的 overwrite 仍被 Host 拒绝；无需改名重建 |
| immutable 普通生产者 | 输入身份/hash/不可变及 workflow 成立，无无关计算失败；执行期间输入变化如实失败并保留操作效果 |
| 真计算协议 | 缺输入/输出、引用/hash 不符、非零退出、取消/超时继续拒绝相应计算证据；不吞计算错误 |
| 双身份与授权 | Action、Result producer、Provider checkpoint、working set、恢复及证据能关联同一 invokedToolName/operation；typed input 不绕 command policy/Grant/SharedPython transport |
| 资源与旧契约 | v1 包拒绝，未知扩展拒绝，授权 pin 不符/变异包拒绝；陈旧精确资源执行拒绝，合法新引用可用；保护用途不可由模型重标 |
| TiDB | ER_DUP_KEYNAME/1061、既有索引重开通过，其他 DDL 失败仍显式暴露 |
| 成本与完整性 | 分项可核对；完整公式/原结果可读，授权集合与呈现集合可追踪；不宣称真实模型必然少调用 |

固定 fixture 应放入内核 tests/fixtures，并保留原档案 SHA、导出/脱敏方法及所有成功失败。去除无关业务正文时，保持动作、参数形状、身份、顺序、边界和原文 hash；脱敏副本使用独立身份，不能声称与原始字节相同。输入事实缺失的旧事件只能断言保守结果，另由新执行 fixture 证明完整传播。不得根据 seq 邻接伪造 Action/toolCall 关联。

相关现有测试之外，重点补充当前测试没有覆盖的组合路径，而非镜像实现的快照测试。把新增测试显式加入 run-test-suite 的适当套件，保留已有测试列表、断言与已知失败。

既有 [动作实现记录](KERNEL-SKILL-ACTIONS-20261127.md) 报告过：kernel 813/818 通过（3 失败、2 跳过），unit 367/368 通过，以及非默认 computer-tools/catalog 的旧失败。这些是前次记录，本轮未重跑，不代表当前基线。实施开始重跑并保存：failure-report no_progress、TiDB profile migration、v1 消费包规划 fixture、computer-tools 和缺目录 catalog 等原失败；不得跳过 v2 校验、删除 fixture 或改预期隐藏问题。环境权限失败、已有代码失败和本次新增失败分开报告。

## 10. 迁移原则与消费者接入要求

| 组合 | 处理 |
| --- | --- |
| v1 manifest → 新内核 | 保持现有显式拒绝，提供迁移说明；不能自动兼容执行 |
| 合法既有 v2，仅使用 evidenceInput | 纠正为通用来源绑定，生产者无须伪造计算输出；未声明的资源依赖不宣称完整 |
| 新资源/计算扩展 → 不认识字段的旧内核 | 保持严格拒绝；配对升级，不能在应用移除字段降级绕过验证 |
| 真正需要计算证据的 v2 动作 | 在新的显式计算声明下保留严格验证；核查旧消费者是否依赖错误的隐式计算行为并明确迁移 |
| 授权安装身份与包 hash 不符 | 在既有完整性/Grant 边界拒绝，不因包版本号同为 0.1.0 放行 |
| 旧事件或资源缺新元数据 | 可读历史并标记不完整；不给它新契约的已验证身份，不篡改历史记录 |
| 精确资源版本过期、跨作用域、用途越权 | 拒绝当前执行/改写，提供授权范围内核对入口；不自动回退当前路径或 overwrite |

若实现发现添加可选字段仍会改变旧声明含义，应提升对应协议版本并提供显式迁移，不在同版本中悄悄改语义。具体版本及字段以最终导出类型、strict parser、安装 smoke 和 authoring guide 同时确定；不能只写概念文档就声称接口已发布。

消费者负责后续的 Skill 声明、资源用途 policy、能力装配和 SharedPython 版本配对；安装前核对 tgz、manifest 与 packageHash。消费者自行选择无活动 Run 的窗口安装/重启并核对 worker 实际加载身份，本任务不执行这些动作。TiDB 补丁移除依赖新包对应文件 hash 和回归结果。

真实模型验证另列记录：固定 provider/model/配置 hash 和业务范围，保留所有样本、失败、HIL 与来源变化；记录 resolver、执行、评估、Provider 等待和工具耗时，以及输入/cache tokens、重复调用、补读、结果范围与最终交付。历史缺少请求正文不能补造。机制通过仅证明事实和接口成立，不证明模型稳定减少调用或节省固定秒数。

## 11. 后续安装包交付清单

交付时在新的 outputs 目录保存以下内容；本轮没有生成这些产物：

1. 源码改动清单、失败路径测试、固定事件 fixture/回放程序和原始日志；包括基线失败及未测环境。
2. 构建前后的 HEAD、分支、dirty 清单、相关源码及测试逐文件 SHA、源码树摘要、构建工具/Node 版本、构建身份；包含继承改动的包明确注明。
3. tgz、SHA256SUMS、包内文件清单，以及 dist/声明/资源与本次构建目录逐文件一致性核对。源码→构建清单→包内容→独立安装目录形成可核对链，额外检查包文件白名单无配置/凭据泄漏。
4. 在全新临时目录只安装交付 tgz，禁用安装脚本，使用包的公开导出 API 运行 smoke；不能从仓库源码或工作区 node_modules 偷加载。至少包括普通来源输入、显式计算、前置拒绝/恢复、create 冲突读取、双身份、包与资源拒绝反例、TiDB driver fixture。
5. authoring guide/迁移说明与兼容矩阵，列出确切协议版本、资源引用形状、旧声明迁移、Host policy 接入、SharedPython transport 要求、消费者补丁去重条件和实际未验证边界。

完成判定必须逐项给出证据：通用机制正确、包可独立安装、迁移可执行分别成立；真实模型行为、消费者安装生效、真实 TiDB/Provider 与业务验收未测时分别保留。未达到的条件不能用更短输入、较少轮数或单次 completed 替代。
