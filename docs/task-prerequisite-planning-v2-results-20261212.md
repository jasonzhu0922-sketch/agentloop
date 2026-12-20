# v2 任务前提、规划出口与输入等待：实现和验证

日期：2026-12-12。用户明确要求按 v2 调整，不为 v1 规划新增兼容设计。本文区分当前源码验证、真实模型样本和应用安装验收；不将其中一项替代其他项。

## 问题与通用职责

真实失败 Run `27ef1505-2a7e-423a-9823-f908f851e95e` 接到“给我制作一份游戏介绍，可以是html格式的，文件要自包含。”，没有附件。解析选择了 source_grounded，计划却只绑定文件构建能力；随后在来源绑定、receipts 数组与对象、局部修正之间反复，8 轮后失败。原失败和历史不修改。

修复围绕任务成立条件，而非游戏、合并或某种格式的特例：

| 可组合的工作模式 | 应落实的前提 |
| --- | --- |
| 内容生成、推演 | 现有上下文、稳定知识或创作是否足够，适用范围和假设是什么 |
| 获取、分析事实 | 缺少哪些事实，来源是否覆盖范围和时效，如何获取并用于结果 |
| 处理指定对象 | 哪些具体对象不可替代，数量、身份、可读范围是否满足 |
| 外部操作 | 对象、访问能力、实际权限、必要用户决定是否满足 |

模式是组合的推理框架，不新增互斥的任务分类或领域关键词。继续使用正式 taskIntent、sourceNeed、输入目录、能力声明、Plan 方法和依赖。

Resolver 解析目标和必要前提。Planner 选择依据、输入、方法和依赖；Admission 验证真实可执行路径并推导最低契约。Runtime 获取实际内容，Assessment 验收用户要求。选择来源、实际读取、操作成功和业务接受继续独立。

## 已实现

1. `ModelPlanner`、`RunService` 的新规划默认 v2。解析和 v2 Planner 同时提供原有提交工具与 `request_planning_input`，原生 `toolChoice=required` 选择其中一个。缺输入、缺用户决定和缺授权均有明确原因；计划字段不合法仍走内部修复，不能让用户修 receipts 等内部字段。
2. 新的会话解析只提交 reply/execute；需要用户时直接选择同一个等待控制，而非构造 `mode=clarify` 的占位输出。历史重建的内部未决目标也进入等待，不创建澄清 Plan/Step。
3. 等待由已有 Action、HIL request、规划恢复记录持久化，发出 `run.waiting_user`，复用现有身份。Run 保持 running，当前 HIL 是可操作状态；不写 run.completed 或 run.failed，也不建立另一套状态机。
4. 用户回答后继续同一 Run。解析阶段等待恢复时，从 HIL 正式拥有者重新提供已接受回答；范围和时间的原文校验也接受这些正式回答。只有实际填写的文本、实际选定的选项进入用户原文判断，文件引用、问题前提和未选选项不成为新用户要求，不用摘要或旧引用恢复权限。普通用户补充不授予额外技术重试额度。
5. `source_files` 是规划输入控件，包含实际文件引用数组及可选数量约束。模型对明确的必需文件数只声明一次 `fileCount`，Runtime 推导 HIL 的 `minFiles=maxFiles`，不让模型重复表达同一基数。文件经既有上传入口和 Source Store 处理，校验 ready、owner、conversation 和版本。追加 Run 来源位置不会覆盖已有绑定。非法数量、外部用户文件不产生已回答事件或来源授权。
6. 最低 `source_summary` 义务从明确选定的来源 Skill/读取能力推导，不再要求模型重复声明 receipts。只出现于目录中的来源、通用 Tool 授权和输出格式都不等于选定来源。schema、counts、extraction 等额外门槛不能因为能力存在而被自动要求；缺少真实来源方法的 builder-only Plan 仍拒绝。
7. 来源准入反馈指向 inputs/execution，而不把内部 sourceGrounding 对象放到 receipts 修正路径。模型知识只在正式证据要求允许时使用，不替代指定对象或外部核验。

## 应用与跨边界契约

- Desktop 和 multi-runtime 共用的 HIL 组件支持文件选择、上传后保存引用、未确认响应重试复用上传引用、同请求同 revision 的原 DOM 保留。普通表单值在禁用 fieldset 前快照，避免原生 FormData 丢失输入。
- Desktop 通过既有 `/api/sources` 上传。multi-runtime 通过 Router attachment broker 上传；浏览器传 attachmentIds，不能传自造 resourceRefs、文件路径或下载 URI。
- Router→Host HIL 提交新增可选 `supplementalResources`。Router 根据真实待回答 schema 投影文件字段，并验证请求、revision、用户和会话。Host 重新检查请求、部署/主体和当前授权，沿既有 HttpResourceImporter 核验来源、大小、hash，然后将 Router 引用映射为 Runtime Source 身份。
- 平台原附件下载契约只允许原始派发附件。新迁移 `router/0010_human_loop_resource_imports` 增加按 assignment/request/revision 的短期导入授权；不修改不可变派发及其 fingerprint，不扩大到整个会话。授权在导入响应后关闭，崩溃遗留有过期边界。进行中的不同附件集合不能相互覆盖。
- HIL 历史显示“已补充 N 个文件”，不展示内部 Source ID。旧的 selection/form/confirm 和 file_ref 意义保持原样；source_files 需要同步更新前后端。旧适配器未提供资源导入能力时明确拒绝，不只传引用或改用其他来源。
- 未为 v1 Plan 新增降级/迁移路径；已有读取代码没有在本次顺带删除。用户授权的变化是新规划默认 v2，而非改写历史 Plan。

## 验证证据

专项入口：`packages/agentloop/tests/planning-prerequisites.test.ts`。

- 生成依据、选择搜索/工作区来源后首次准入、builder-only 仍拒绝、缺决定/授权的控制出口。
- Chat Completions/Responses × stable-prefix/history-prefix 的实际 HTTP 请求核对：两个控制工具、required 选择、动态修订生效、稳定指令共同前缀覆盖；无 Runtime 元数据泄漏到供应商参数。不以共同前缀代替实际 cache-hit 证据。
- 缺输入在 intent/plan 两个阶段发现，均无占位 Plan；重开、拒绝数量不足和跨用户来源、正确补传、实际 read_source、写文件、登记、候选映射、独立受控评估和正式交付。SQL 与独立原生 Redis 均通过；Redis 使用临时实例，没有连接或清理应用数据。
- 消费方 `planning-input-attachments.test.ts`、`agent-platform-http.test.ts`、`prompt-prefix-proxy.test.ts` 通过，覆盖真实 Router→Host HTTP/broker 导入、请求 revision、伪造浏览器资源忽略、部署主体错配、撤权先于导入、导入授权关闭，以及已有代理协议和布局。
- 现有 v2 连续性/上传契约专项、统一上下文与 Prefix Cache 回归、共享 HIL/UI、两端类型检查通过。Local Runtime 的旧 outcomePlan 测试夹具已迁到 planDraft/v2，文件证据/评估契约与重开通过。
- 新 Router 迁移、prepare/read/close 授权在本机 PostgreSQL 的独立随机 schema 验证，结束后只清理该 schema。没有迁移正在运行的应用库。TiDB 未进行真实数据库验证。
- 最终源码构建、Desktop/multi-runtime 类型检查、12 项前提专项通过；其中覆盖已接受 HIL 时间原文与文件数派生。`git diff --check` 通过。

真实模型证据位于 `verification/planning-prerequisites-20261212/`，使用现有 DeepSeek Flash 配置及隔离状态，不向当前应用提交任务：

| 样本 | 实际结果 |
| --- | --- |
| 最初的原始请求复验 | completed，1 次 Plan；无规划契约拒绝，登记自包含 HTML。发生在中间实现版本，单列保留 |
| 首次缺文件样本 | 模型服务连接失败，MODEL_ERROR；不归为规划质量通过 |
| 旧澄清入口复验 | 创建澄清 Plan 后失败，暴露入口遗漏；原失败保留 |
| 嵌套 inputRequest 试验 | 字段缺失和局部修正锁定错误出口，未通过；该设计已撤回，保留样本 |
| 最终共享原生控制，缺“两份文件” | 首次解析直接请求两个 source_files，Run 等待，0 个 Plan、0 次解析/规划契约修正 |
| 最终生成请求，补充自主选题授权 | 同一 Run 接受文字回答；1 次 Plan，0 次契约拒绝；真实执行、登记和独立模型评估后 completed，HTML 20,696 字节 |
| 后续双样本复验 `final-acceptance` | 生成样本补充选题授权后 completed、Plan 1 次，但解析曾拒绝一次无关 recurringTime 结构；不能算首次决策通过。缺文件样本首次等待，但模型声明 min=2/max=5，未准确保留“两份”的基数 |
| 单次基数声明后的 `single-file-count` | 首次解析请求两个文件，Runtime 生成 min=2/max=2；0 个 Plan、0 次契约修正，`firstDecisionPassed=true` |
| 最终源码生成复验 `current-generation` | 先询问未指定的介绍对象，补充自主选题授权后继续同一 Run；1 次 Plan，0 次解析/规划契约修正，经执行、登记、独立模型评估后 completed，产物 `tetris-intro.html` 18,738 字节，`firstDecisionPassed=true` |

最终生成样本包含测试操作者的明确自主选题补充，不应描述为“所有原始含糊请求均无需提问即可完成”。另有仅停在目标澄清问题的样本；未将等待标成业务交付成功。失败记录和旧 Run 均未重写或删除。

复验脚本现在分别记录交付/等待结果与 `firstDecisionPassed`，等待样本同时检查文件数上下界。旧报告不回写。recurringTime 仅补充了“无真实重复时间条件则省略整个字段”的 schema 说明，未放宽校验；没有保留导致该次拒绝的原始参数，不能推断具体坏值。最终源码的单次生成复验未重现该拒绝，但不足以证明在多次调用中已消除。最终 HTML 静态检查未发现外部资源属性、CSS url 或 import 依赖；不等同于浏览器行为或领域内容全面验收。

## 剩余边界

### 真实 Host 巡检回归与修复

用户在 13:57:58 发起“两份文件合并”的真实 Run `96af0695-c39c-409a-9f90-9a25322bc4d6`，首次解析即选择正确的缺文件控制：事件 14 为 `run.waiting_user`，要求两个文件，未生成 Plan。但约 0.7 秒后的 Host 周期巡检产生 `action.interrupted`，随后事件 17 以 `EXECUTION_AUTHORITY_LOST` 失败。该失败记录保留。

首个错误边界是控制原因写入：调用方把 `missing_input` 放进 Action 的 `metadata.reason`；`createRecoveryReview` 的展开顺序允许诊断元数据覆盖正式 `human_loop_requested`。事件的原因与持久 Action 原因因此不一致，巡检把正常 HIL 当成旧执行中断。前面的独立模型与重开验收未调用 Host 的巡检边界，未能发现该问题。

修复由 Action repository 保留正式控制原因；规划缺口改用 `inputReason` 记录。没有在巡检中添加 `missing_input` 等领域/原因白名单，没有放宽真正的 deadline 或 lease 丢失判断，也没有恢复或改写已失败 Run。

- `runtime-actions.test.ts` 13 项通过，新增元数据覆盖回归，同时保留真实过期 Action、旧中断和跨 Host 作用域检查。
- 前提专项 12 项通过：缺文件在 intent/plan 两阶段均经过巡检、重开、再次巡检、补传、真实读取与交付；独立临时原生 Redis 下也通过。
- multi-runtime 的真实工厂增加 SQLite/原生 Redis 两项验证：Host dispatch → 用户决定等待 → 按 ownedRunIds 巡检 → 重建工厂（含启动巡检）→ Host 接受回答 → 同 Run 完成。Redis 这两项只验证热状态和控制边界，关闭 SQL 历史导出 worker，不包含 SQL 历史查询验收。
- 已有工厂 2 项，以及 Router/Host HTTP、资源导入与代理专项 12 项通过；相关测试分批运行。内核构建、Desktop/multi-runtime 类型检查通过。
- 最终隔离真实模型样本 `host-reconciliation/report.json` 首次解析等待两个文件、0 个 Plan、无契约修正；显式调用同一巡检入口返回 0，Run 仍在等待。验收脚本现在对待回答状态调用此入口，避免再次仅验证等待事件已发出。

没有重启用户正在运行的 Router/Host；源码和候选内核已构建，运行中的进程仍需重启加载。未进行此次修复后的现有应用浏览器验收。

HIL 旧套件有 5 项失败；关闭本次默认协议/来源契约行为后，同样 5 项仍复现。它们涉及已有评估/恢复/产物夹具，未在本次扩大修改或计入通过。未声称全仓测试通过。

没有重启/安装当前 Desktop、Router、Host，也没有浏览器人工验收完整的文件选择流程。验证覆盖源码、候选包类型检查、原生 Redis/SQLite 恢复、PostgreSQL 迁移、消费方 HTTP 和隔离真实模型；未验证的下游应用、真实 TiDB 和外部搜索业务调用不声称通过。生产需同步发布 Router、Host、Web，应用新迁移并刷新页面；普通源码本地启动仍使用仓库根目录 `npm run start:multi-runtime:build`，先停止旧服务。

没有增加正文释放、改变压缩策略或冻结旧授权。新增控制工具/用户回答导致的目录和动态上下文变化按原布局编码；真实缓存收益未测量。
