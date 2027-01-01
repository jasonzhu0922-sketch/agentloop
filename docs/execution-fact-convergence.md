# 从正式提交到下一次执行决定

## 编码前的范围与契约

已读两仓工作约定、标准执行范式、压缩设计与实施、执行自主恢复设计及交接、联合架构复核。冻结的是当前工作树。AgentLoop 在 codex/context-compression-engine 的 a652ee7d，data-agent 在 main 的 4d5f4c1a。临时只读对照目录 /var/folders/nx/tkxmmzq11cs1r8tm4j48224r0000gn/T/exec-unify-dp9uq2lk 下按仓库保存 HEAD、status、diff、index.diff、源码与文档快照。manifest.json 的 SHA-256 分别为 f0081e3f20901f8410d0e7b335ec22db96d942d47f0afb8f16060ff68762997e、acd3d6d170729a767e5de7dd707daf4c4031999c0d9e00e4bb591a9cefccc76f。依赖安装、运行数据和凭据不作为源码快照。原 data-agent 锁定的核心包前缀 3da5cc938b91。禁止用 HEAD 重建覆盖工作树。

以 fea48aa2、d84ea66e 为问数历史对照。a3b8f50c 和 b14d333e 按 Desktop 取证交接作为文件反例，前者未生成文件，后者写入文件后辅助检查失败，均未交付。写入、检查、绑定、登记、候选、发布逐项核验。历史终态原样保留。

|正式来源与决定者|生产者 → 当前消费方|确定性投影、需删除的判断|失效与使用边界|
|---|---|---|---|
|用户原话、确认、有效纠正|resolver-binding / run-input-decision → conversation-task-intent → canonical-run-state → criterion-basis、规划、执行、审阅|Resolver 只解释变化。保留未被修改的交付身份和强制属性，验收依据取 canonicalTaskGoal，删除催促原话二次绑定|新目标分离，明确变更才替换相应项。原话留作溯源，目标不授权|
|调用与执行效果|ToolRegistry / 执行器 → agent-loop.recordOutcome → Action、Result、回执、领域 updateAfterToolCommit|每次调用保留自身身份、参数、错误、版本和结果地址，未启动、失败、未知效果各自保留|仅正式提交有效。checkpoint、租约、fence、当前 grant 和版本独立检查|
|观察来源|data_access / 网关 → service、evidence 的 queryObservationAdapter → observation-identity → lineage、observationFact、current-evidence、decision-evidence-projection、execution-progress、领域 facts|调用 requestKey 仍用于操作诊断。生产者声明的采集来源、时间、权限域、版本、依赖和选择共同确定观察，同一采集重复使用不随调用文本改变。状态变化不能单独算进展|缺失声明不猜原采集。原件不匹配、变版、换范围不合并。共享值不能证明相同来源，不能授权再次执行|
|当前需要与供给|工作与输入绑定、RuntimeResultRepository → bound-result-preparation、current-decision-view、decision-working-set、领域 provider → context-assembler、context-compression、SDK|当前目标、已选输入精度、实际回执、未结缺口及方法目录直接呈现。历史结果卡只导航。未交付的已提交只读结果与已发布结果分开。逐来源保留 exact 指针，重复值共享锚点|每次重验所有者、会话、生产者、准入、版本、选区和读权。读回缺口保留。压缩仅试算核验合法表达，无新增历史释放|
|证据解释和局部行动|run-decision-state、analysis-progress、domain-context-view → Execution|分支最后尝试独立于观察集合，实际列和精确计算可见。消除别名缺失、多载体歧义和历史错误重提。计算、补查、必要选择属于 Execution|换绑定、版本、读权或来源不完整时不得沿用精确计算，编译限制不产生用户义务|
|操作、当前工作与 Run 预算|execution-failure-guard / execution-progress、正式事件 → agent-loop、step-lifecycle、RunService|操作指纹隔离，失败族按责任，目标进展与原错误修复分开。按正式目标继承消耗，不按全历史地址集合重置，不把其他目标的失败算入|新叶和技术重开按正式事件重建，无额外业务调用，无上调阈值。局部停止保留成果和未完成项，不调度失败依赖|
|候选与正式交付|Execution → submit_step_candidate / 普通正文、freezeStepReview → 验收、terminal-committer|技术 readiness 只允许准入。删除重复后强制正文，统一文本协议拒绝与就地修正。文件快照须有真实绑定。审阅仅建议|实际版本、授权、检查、用户要求、产物和发布回执分别核验，部分交付不能覆盖缺口|
|终止与说明|AppError、正式停止快照、Canonical、Plan、已提交操作 → completion-failure、RunService、终态输出|用确定性投影取代自由报告和历史重组。分别显示已取得、已发布、未完成、停止原因、未知。草稿和历史猜测无决定权|只展示有权元数据。投影失败保留原错误。沿现有延迟终止入口，独立工作之后读取最新事实|

## 改变行动范围和终态的入口

- 准入、grant、执行器、Skill、宿主过滤和工作变更决定当前合法操作。容量压力可在当前方法内按既有协议缩减目录，保留已用方法、证据生产者、读回、澄清和控制入口。硬输出上限、必需证据和文件绑定单独处理。
- 参数拒绝、局部方法失效、文本协议污染、候选缺口回当前执行。操作隔离只拒绝原操作。正式需要改变方法、依赖或用户决定分别走 select_methods、replan、HIL。技术续跑不选择业务路线。
- 核对 agent-loop 的条件文件、重复观察与调用、已检查文件、Skill 组合、结构化结果、宿主策略和硬预算分支。重复只提供一次有工具的综合机会，耗尽走当前工作诊断。不能因具备准入条件关闭其他方法。诊断不代表业务失败或审阅拒绝。
- Execution 的正常提交、真实文件选择和硬预算边界分别核验。工作停止由 RunService 保持失败依赖和未结目标，继续独立叶，最后由同一终态契约提交。

## 先行反例与验收顺序

先对冻结代码验证换参数复用、同值独立采集、分组列、目标继承、辅助方法失败、技术就绪后的重复、协议污染和失败说明。再迁移生产者与消费方。依次核对逻辑内容、无损编码、Chat/Responses 拦截发送体、实际操作和发布。隔离包按 SHA 对比，覆盖 Local、Desktop、Multi 和 data-agent。合成整段 Run 记录失败分母、轮次与耗时，供应商 usage 缺失保持未知。无外部模型、服务切换或发布。

## 实施与复核

以冻结工作树为对照。编码前的五个反例在冻结版本均未通过，涉及采集身份、独立同值来源、失败族、催促续作和同工具误判修复。现有用例见 [合成反例](../packages/agentloop/tests/execution-fact-convergence.test.ts)。[离线记录](verification/execution-fact-convergence/offline.json)保留原始对照的用例名称、迁移文件摘要、两组逐轮计量、工具目录指纹、动作、交付分母和包摘要。以下结论仅覆盖所测路径。

### 正式事实的消费路径

1. Resolver 选择前序目标。未完成的任务在交付清单省略或仅重述已有规格时继承原清单。明确的替换、格式变更、完成后的转换仍走交付校验。规划生成及验证 criterion basis 统一使用 canonicalTaskGoal。保留原话用作溯源。没有按文件扩展名、名称或目的相似性自动选文件。
2. 内核把调用、Result、来源观察、物理发布分开。observationIdentity/v2 的 requestKey 保留调用差异。生产者确认采集且提供实际范围时，观察按来源域、声明版本、依赖、采集原点、采集时间及选区核验。未知采集不推断复用。没有采集配方的确定性工具仍使用自身声明的版本化输入和选区。旧 v1 留作审计，不能据此恢复 v2 的证明。当前视图和工作集共享 observationBasis，进展不把纯 status 变化视为新观察。调用回执指纹只诊断活动，不能授权复用。
3. 领域宿主以完整提交的 Result 核验顶层来源声明。query_reuse 保存采集时的精确 SQL 和参数，复用沿用原执行范围，当前 Action 仍保留本次请求。data-agent 的 reducer 41、MCP 声明、分支诊断和精确载体选择同步迁移。操作状态只读正式回执。唯一列可用于确定性计算，别名不符和多个载体不再产生未满足义务。相同观察只计一份证据，独立采集保留不同身份。精确共享须保留逐来源指针与限制。旧 reducer 的存量记录不参加当前精确投影。
4. 同账号、同会话的失败 Run 可导航未退役失败叶中成功提交的独立只读 Result。仅接收带来源 ID、操作身份一致且无输入依赖的直接读取。Resolver 看到有限的元数据卡。跨 Run 要求当前 Plan 和 Step 显式选择、绑定摘要、实时来源和方法许可，读时再核对 Action 及 Result。没有扩展已发布目录、历史正文权限或自动重放。没有来源的读取、委托动作、依赖输入的成果缺少该直读凭据，不自动扩展到这些场景。
5. 当前工作在执行和就地修正时均核验输入。曾发现 data-agent 在进入 repairable 后丢失已绑定数据集的缺口，已修正并用重开后缺少原始数据集的反例验证。此状态不新增精确交换转移资格。当前视图和局部读取修正共用版本、视图及建议指针核验。兄弟字段和被忽略的指针不能关闭读取问题。压缩层仍只校验表达，没有放宽正文释放、授权或版本规则。
6. 文件第一次出现可供检查的版本、目标生产进展、某次读取的修正和正式交付分别处理。辅助文件不触发目标选择。失败族保留生产者和阶段。预检隔离仅阻止原操作，已提交的隔离尝试计入同一修正上限，独立于实际失败执行数。删除隔离两次直接停工、自动检查的额外准备计数和旧 onLocalRepairExhausted 回调。局部进展保留原隔离。工作按显式目标及修正关系从现有事件重建预算。文件修正窗口、已复用检查、技能组合、重复观察的消耗从提交记录或原 checkpoint 恢复。未加入单独恢复规划或反思调用。
7. 重复观察的综合机会保留当轮准入工具。删除重复后强制正文、重复通过的文件检查强制定稿。硬轮次、显式宿主策略、条件交付已正式证明无匹配、结构化审阅回复和容量压力仍各有原边界。候选正文及 submit_step_candidate 使用相同协议污染判断，无文本调用执行。自动文件核验和普通工具耗尽均走同一停工出口。停止叶保留正式诊断，调度独立工作，失败依赖不能被部分完成覆盖。
8. 终止说明在最终决定后读取正式错误、Canonical、Plan、已提交操作与诊断快照。区分已发布、已验收、可选文件待核验登记、未交付和未知操作。无模型请求，不采纳草稿或猜测方法失败的业务影响。保留失败事件，报告投影不可用时沿已有路径保留错误。旧报告构造仅在历史压缩测试夹具中。报告不复述未授权数据或把写入说成已交付。

### 应用与候选包

AgentLoop 基线为 a652ee7d559aeb6f084e13d78c9b55bab7c5fa17。打包使用带未提交变更的工作树。data-agent 基线为 4d5f4c1a1ea5189e779d2960762b6a12cfb3f99d。其 vendor/agentloop-delivery-9f4eb76b9591.json 由四包核验通过。内核 0.1.0 的 SHA-256 为 `9f4eb76b9591da2720d540a30339a45eb81b7cb6ae3b22cb33a1cd1619735fd9`。重建的 Resolver 和 Planner 与原来锁定的 be18be89b42e、273216024a23 相同，保留 Skill 9bfb678ab57a。数据应用源码依赖新增公开导出 verifiedObservation，工作树同步更新内核归档、package.json 和锁中对应的 resolved、integrity，保留其余依赖。原 node_modules 未切换，旧安装不具备新接口，不能与新宿主源码混用。没有改动服务、推送或发布。

|验证入口|实际观察与限制|
|---|---|
|内核 build、test:unit、test:kernel|构建成功，769 和 1964 项通过。两个外网 DNS/HTTPS 沙箱用例跳过。并行压力下初始规划重开曾在等待 worker 就绪时超时，完整 kernel 单独复跑通过，未改超时。含 HIL、租约、撤权、未知效果、文件、跨 Step、技术续跑及 Chat/Responses 拦截发送。|
|内核全测试类型检查|仍有 575 个诊断，冻结版本 581 个。按文件和 TS 编号计数无新增，不能据此称全测试类型检查通过。|
|Local Runtime、Desktop、Multi Runtime|三者类型检查通过。Local 143 项，Desktop 默认通过 262 项。另用本地临时账号、无头 Chrome 和回环网页执行 browser-host 全部 10 项，覆盖默认跳过的 7 项，含授权变化、重开、下载和正式交付。Multi 73 项及前缀代理 14 项通过。|
|隔离 data-agent|stageDelivery 四包离线安装、类型检查及 617 项测试通过。Python 查询与观察 51 项通过。按工作树锁文件另建空目录 npm ci --offline --ignore-scripts，类型检查和 9 项重开、SVG、XLSX、精确数据缺口、MCP 与 Python Skill 测试通过。初次隔离目录缺 web 及审计夹具，补齐后复跑。|

### 完整 Run 与成本

固定脚本模型的九组配置均计算失败。七组按契约交付，两组重复或变名无进展按边界失败。执行器调用总数保持 52。以下时间为单次本机计量。字节统计覆盖脚本记录的模型视图，供应商输入、输出、未缓存用量和真实缓存命中均未知。

|范围|正式模型请求数|本机耗时 ms|模型视图 UTF-8 字节|
|---|---:|---:|---:|
|冻结版本全部 9 组|72|1029|4888643|
|迁移后全部 9 组|69|918|4712219|
|冻结版本已交付 7 组|48|756|3081211|
|迁移后已交付 7 组|48|716|3084001|

减少的请求来自两个失败样本，重复从 7 到 5，变名从 17 到 16。成功样本请求不变、合计增加 2790 字节。data-agent 独立对照中 full、focused 各四次 SDK 拦截请求均为 12 个可见工具，前后逐轮字节相同。固定月有精确交接的 Run 均为 5 次请求和 4 次工具调用，查询后首个 Runtime 块从 57184 到 57035 字节。六个记录成本的时间范围样本有升有降。不能从本机单次时长推出真实提速。

保留 [问数历史复核](execution-decision-loop-compression-recovery-review-20261231.md) 的 fea48aa2 和 d84ea66e，以及交接的 Desktop a3b8f50c 和 b14d333e。未重放四个历史 Run。没有付费调用、私有业务实模、生产服务切换、GUI 实模或线上供应商 usage。真实模型能否自主采用正确口径、选择文件并满足内容质量仍待授权控制实验验证。离线证据不能据此认定整体业务验收完成。

## 后续实模验证

[百炼 DeepSeek 4.1 Flash 实模记录](verification/execution-fact-convergence/live-20270101/README.md)仅纳入该模型的 3 个合成任务，共 16 次请求。CSV 汇总通过。SVG 文件正式交付且画面通过，正文另含未绑定链接。问数答案正确，但隔离环境缺少依赖，未取得派生计算成功回执。整体尚未验收通过。
