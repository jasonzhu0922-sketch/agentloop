# 统一上下文实现与验证边界

日期：2026-12-10。基线：`d36daf69`。候选：当前未提交工作区。

实施依据为 [统一上下文方案 v2](unified-context-management-optimization-plan-v2-20261209.md)。本次完成各主要阶段的共同匹配和请求呈现核对入口，继续保持现有正文驻留策略。完整方案尚未验收：持久释放凭据、完整可信恢复能力及真实应用业务对照仍有缺口，受控恢复的真实模型样本也未通过。

## 已实现的共同链路

```text
阶段拥有者选择当前内容
  → 类型化来源声明（身份、版本、scope、selection、精度）
  → 原有 legacy content / promptSections 装配
  → 既有布局编码器
  → SDK 最终 HTTP 协议核对
  → 共用 need / provision 匹配
  → 原 request / attempt 诊断与完成、失败事件
```

`runtime/context-projection.ts` 负责纯匹配。精确需要要求同身份、版本、作用域及覆盖范围；来源定位与内容摘要不能互相替代。可信恢复需要 authorization、availability、retention 三项全部明确 available，并且种类、版本和范围一致。没有供应能力证明就保持 unknown，不根据工具名称、schema 或历史成功推断可恢复。

装配期 Shadow 与最终请求映射共用同一 Result 来源工厂和 `sourceKey`，回归直接比较两处键值，避免各自构造不同 scope/selection。最终真实批次之后只调整了这部分诊断身份与有界样本，没有改动模型输入；对应 SDK 请求等价回归再次通过。

`runtime/context-presentation.ts` 维护完整的临时来源映射，并在实际 HTTP 发送前核对 SDK 的消息内容、顺序、高优先级角色、工具调用/结果身份与参数、工具 schema 和 strict 字段。它读取协议字段，不解析最终 Prompt 来猜测业务来源。某个转换无法核对时，整个相应请求的呈现证明保守失败；它不会删除内容、改变权限、补读或触发重执行。

来源声明覆盖以下生产者；声明仍保留各阶段自己的选证职责：

| 阶段或来源 | 当前声明 | 边界 |
| --- | --- | --- |
| 会话解析 | 当前 resolver 上下文 | 保留元数据与权限边界，不将历史 Result 自动变成新授权 |
| 初始规划与纠正 | 当前 planning view、未执行纠正候选 | 使用真实 Run 作用域，不创建虚构 Plan/Step；重新装配保留来源分段 |
| 执行 | 当前基础上下文、工作集选定的 Result 文本 | 所选文本版本是该文本的 SHA-256，不冒充完整持久 Result 的 payload 版本 |
| 当前 Skill | 精确当前正文及其 activation 作用域 | 保留 stable body/dynamic identity 的原布局；更新、撤权与重载立即生效 |
| Bound Result | 真实 Result 版本及授权准备窗口 | selection 明确使用 UTF-16 code units 的 offset/end；部分窗口不声称完整读取 |
| 独立评估 | 当前 assessment view、评估自己选择的 Result 文本及 bound windows | 保留候选、标准、当前权威、效果及缺口，不复用执行的释放判断 |
| 恢复与修订评估 | 当前 RecoveryContext，以及其中保留的精确 Result 文本 | 被分页的历史只证明当前 view；不把 preview 的摘要当作原始正文证明 |
| 其他 SDK 入口与压缩 | 布局选定的消息表示及工具目录 | 只有协议组级核对，不声称具有逐 Result 的语义需要分析 |

执行、评估和恢复继续共用已有 `projectEvidenceContext` 的无损编码。新增来源信息不写进模型 Prompt。执行工作集仍使用单个当前版本的编码缓存，动态修订不重复编码同一工作集；版本变化重建缓存。

## 呈现记录的含义

来源注册存放在进程内 WeakMap，绑定到具体 section 对象及其内容摘要。类型化追加保留原有 section；变更旧内容后注册失效。序列化、旧 Host 和代理不会自动继承本地注册，远端只核对自己收到的表示，并报告缺少细粒度声明。此设计不新增代理协议字段，不把客户端声明当作远端授权。

记录位于既有 `promptDiagnostics.attempts[].contextPresentation` 与 `contextTransport`，沿原模型请求事件持久化，不另建 request/attempt/checkpoint 身份。

- `wireVerified` 只证明选定表示与发送前协议字段一致；不证明服务器收到、模型理解或业务正确。
- `contextTransport` 分开记录尝试 HTTP、收到响应和响应完成。正式决策提交保持 `unknown`，不会从响应成功推导提交成功。
- `declaredSourceCount` 是本地生产者的细粒度声明数；`sourceCount` 还包含协议组。它们不是所有正式事实数量，也不是业务依赖覆盖率。
- 样本最多 32 项，持久记录只有摘要、计数与开销；省略项没有持久逐范围凭据。私有 reasoning/continuation 不登记为可释放来源，继续由适配器原契约管理。
- `releaseAuthorized=false`、`durableReleaseReceipt=false`。这些记录不能支持崩溃后释放，也不将旧 Run 的缺失字段补造成已呈现。

本轮没有启用 `lifecycle-v1`，没有改变 `budgetStrategy`、历史投影、默认布局、读回、Result 发布、Action fence 或终态判定。原有容量措施继续按既有规则运行。

## 确定性验证

| 验证集 | 结果 |
| --- | --- |
| 新匹配/来源呈现、阶段预算、prefix/history 实际 SDK 请求 | 83/83 通过 |
| 契约连续性、恢复 Result 交接、Skill 生命周期、压缩持久化 | 46/46 通过 |
| Multi Runtime 新旧 HTTP 代理、Local 配置保存与重开 | 25/25 通过 |
| Tool Result 持久化/审计、评估发布→下游正式输入、原始命令行证据交接 | 4/4 通过 |
| 内核构建 | 通过 |
| Local、Desktop、Multi Runtime 类型检查 | 通过，消费本仓库构建后的内核 |
| Data Agent、Report Agent、HR Agent 类型检查 | 通过，临时 tsconfig 显式将 `@zhujun/agentloop` 指向本次候选 `dist/index.d.ts` |

新增用例已加入标准 kernel 测试入口。覆盖变更/丢失 section、序列化降级、当前 Skill 撤权、版本与 scope、selection 单位、两协议三布局、有/无工具、发送失败、来源样本截断及隐私边界。

扩大回归时发现的失败没有隐藏：3 个 production-shaped repair、1 个 Planner artifact verifier、2 个 Result 发布、1 个 JSON projection 字段比较、5 个 recovery transcript 对象比较，共 12 个失败均在临时提取的当前 HEAD 中复现。另有两个 Planner 包用例因本机缺少其指定 Skill 目录而失败，没有作为通过记录。最初本机 HTTP 测试因沙箱监听 EPERM 失败；允许回环监听后上述代理和连续性测试通过。

这些基线失败仍未修复，因此不能声称整个仓库回归全绿。日志及候选类型检查配置见 [验证目录](../packages/agentloop/verification/unified-context-implementation-20261210/manifest.json)。未修改下游应用的安装包、配置或运行进程，也没有完成 Data/Report/HR 的候选包业务验收。

## Flash 真实调用

模型使用 `deepseek-v4.1-flash`，配置键 `deepseek-v4-flash`。所有任务均为隔离的合成数据；Responses 只完成 SDK/HTTP 拦截回归，未做真实供应商调用。

### current / Shadow 固定对照

新增映射版本执行 12 次调用，包含多来源、版本/范围纠正与 Skill 撤下、冷重建三个场景，两种非 legacy 布局各 current/Shadow 一次。六对最终 HTTP 摘要与字节数一致，12/12 协议映射核对通过，发送前还原选定 Result 的逐字审计全部通过。

答案 9/12 全部字段正确；三个失败都是 A 合计错误，其他字段正确。输入累计 77710 Token、输出 688 Token，原始缓存明细覆盖 12/12。错误不能被视为通过，也不能用 Kernel 算术特例修补。

映射准备开销为 0.146–0.633 ms，p50 0.285 ms；核对及匹配为 0.057–0.177 ms，p50 0.100 ms。只是本机小样本诊断开销，不代表历史增长复杂度、端到端提速、缓存收益或货币成本。

证据：[results.json](../packages/agentloop/verification/unified-context-wire-mapped-flash-20261210/results.json)。此前 16 次样本单独保留于 [早期验证记录](unified-context-live-validation-20261210.md)，不合并成新的通过率。

### 真实 RunService 链路

使用现有 `benchmark-planning-contracts.mjs`，独立 SQLite 和真实 Skill 创建/加载，真实会话解析、Planner、执行和独立 ModelStepAssessor。普通任务要求仅返回 `合计=51；B-A=12`。受控恢复在真实评估之后注入一次拒绝，以检验替换叶修订。

| 批次 | 普通完整 Run | 受控恢复 Run | 实际模型请求 |
| --- | --- | --- | ---: |
| 初次集成 | completed，答案正确 | failed；恢复提案三次被拒绝 | 5 + 9 |
| 修复 Planner 重新装配丢失来源后 | completed，答案正确 | failed；恢复提案三次被拒绝 | 5 + 9 |

最终批次 14/14 请求的协议映射核对通过，resolver、Planner、执行和评估都有来源声明。普通 Run 约 12.65 秒，输入 83492、输出 1926 Token；恢复 Run 约 20.37 秒，输入 176659、输出 3086 Token。两种批次和失败全部保留，没有重复到通过再丢弃失败。

最终恢复失败包括：遗漏已准入条件而未声明 `criterionChanges`、修正请求试图改动未允许路径、替换 Step 缺少有效 `successCriteria`。这些错误位于恢复决策和协议准入边界。当前内容与协议核对成立不等于修订正确，原答案正确也不使 failed Run 成为 completed。

证据：[最终汇总](../packages/agentloop/verification/unified-context-full-run-flash-20261210-final/summary.json)、[普通 Run 事件](../packages/agentloop/verification/unified-context-full-run-flash-20261210-final/0-initial/events.json)、[恢复 Run 事件](../packages/agentloop/verification/unified-context-full-run-flash-20261210-final/0-recovery/events.json)、[首批汇总](../packages/agentloop/verification/unified-context-full-run-flash-20261210/summary.json)。

## 分期状态与后续边界

| 分期 | 当前状态 |
| --- | --- |
| P1 共同约束与 Shadow | 共同纯匹配、本地阶段来源及有界诊断已落地；完整业务语义依赖覆盖不作保证 |
| P2 无损共享与交接 | 沿用并复用现有编码；确定性的执行→评估→发布和恢复交接通过；真实恢复模型质量未通过 |
| P3a 呈现与恢复凭据 | 完成发送前临时映射和请求阶段记录；耐久逐范围凭据、提交关联及完整能力/保留证明尚未完成 |
| P3b 新正文释放 | 按用户要求暂缓，先收集增长、重复、覆盖和使用统计 |
| P4 入口扩展 | 主要本地生产者和通用 SDK 边界已接入；跨代理细粒度来源、旧历史重建保持 unknown |
| P5 业务对照与发布候选 | 尚未完成；真实恢复失败与应用业务验证都是剩余准入条件 |

后续应首先处理恢复修订的真实失败和持续统计，而不是从已经成功的传输核对推导正文可以释放。只有在持久来源、有效权限、当前需要、完整范围凭据和提交边界均可证明之后，才有条件另行评估新增释放策略。

## 2026-12-12：任务前提等待与恢复的消费边界

解析和 v2 Planner 的必要用户输入共用已有 HIL/Action/规划恢复身份；解析恢复从 HIL 正式拥有者提供已接受回答，补传来源经 owner、conversation、版本和当前权限核对后加入 Run。没有另建上下文事实或授权来源，也不创建占位 Plan/Step、释放正文或改变压缩策略。此项是 Plan/任务前提协议调整，不代表本文件尚未完成的呈现、耐久凭据或生命周期工作已完成。实现、真实失败保留及应用验证边界见 [v2 任务前提实现记录](task-prerequisite-planning-v2-results-20261212.md)。

## 2026-12-12：决策输入旁路计数

解析与正式规划已从正式 HIL/来源拥有者派生首批有界计数，关联既有 request/Action，仅观测 prepared 边界。阶段来源目录不等于实际呈现，传输、权限、精确正文与恢复能力仍单独保持未知或未观测。94 项内核定向回归、34 项消费方回归及三类消费方类型检查通过；Desktop 会话测试 45/46，尚有本次未修改的展示快照对齐失败。未安装重启或完成真实模型样本采集，没有切换投影或新增正文释放。完整边界见[实现与验证记录](context-scope-observation-results-20261212.md)。

## 2026-12-12：跨阶段当前事实与单一主要表示

后续已将共享当前事实、开放缺口作用域及正式 Canonical 来源映射接入规划、执行、独立评估与恢复。精确共享优先保留当前必要正文，其他载体使用同请求引用；补充评估的重复缺口共享，并修正局部标准关联目标被误作交付所有权的问题。真实合成跨轮普通 Run 完成；版本/范围纠正与冷重建8次中6次整体正确，2次数值错误；受控恢复仍失败，所有失败保留。最新单一主要表示增量196项内核定向回归和3项Local消费回归通过，三类消费方类型检查与内核构建通过。详细样本、发送量对照及未完成边界见[跨阶段实现记录](context-scope-cross-stage-results-20261212.md)。对齐元数据不代替上下文下降或业务质量验收。

## 2026-12-13：阶段需要与候选载体分离

解析、规划/修正、执行、独立评估、恢复/修订评估及运行中用户纠正开始从正式输入声明独立需要，再与候选内容和SDK最终发送核对。类型化主要表示关系复用共同精确共享；固定权威规则不再重复进入动态区，原生用户输入可作为精确主要载体。326项内核定向回归、34项消费方HTTP回归和三类类型检查通过；模型跨轮及普通auto-approve合成Run完成。同输入5请求净编码字节下降约1.41%，完整Run仍有一次评估协议修正，不能宣称整体token收益。尚未安装重启或运行真实业务验收；完整覆盖和剩余设计见[实施记录](decision-context-stage-assembly-results-20261213.md)。

## 2026-12-13：需要驱动装配与跨载体消费

解析到失败最终说明共八类入口由阶段正式输入直接装配当前区；缺失/未匹配输入明确保留，执行基础区、工作集、Step frame 与 Result 目录在类型化交接有效时共用编码根，旧宿主和不透明内容保留完整输入。恢复视图补齐精确继承条件，不放宽 Plan/Result 契约。最终扩大回归 774 项中 723 通过，51 个失败均在历史源码对照复现；最终 34 项消费测试、Desktop 文件交付及三类类型检查通过。实模正常跨轮与普通 auto-approve 完成，但受控恢复仍因改写继承标准/绑定失败；新旧首次决策对照各 8/8，尚未证明干扰率下降。发布安装、重启和下游业务验收未做。详见[后续结构实施及边界](decision-context-structural-followup-20261213.md)。

## 2026-12-13：Recovery 范式纠正

后续确认上述恢复拒绝不能一概归因于模型：默认 replan 在解析/编译中仍被同目标叶的旧标准/绑定相等规则约束，GoalGap 分支还会注入旧输入。现已使新计划真正围绕当前目标和历史进展重建；旧 Plan 是进展事实，旧局部修订保持独立兼容。相关 162 项回归、34 项重建包消费测试和三类类型检查通过；同一合成任务的受控拒绝→重建→交付走通，试算只执行一次，恢复提案无拒绝。反馈也已按目标/进展范式调整，不能作为同输入 A/B 或性能收益证据。旧失败 Run 保持失败，未部署或做下游业务验收。详见 [Recovery 范式契约与证据](recovery-goal-replan-contract-20261213.md)。
