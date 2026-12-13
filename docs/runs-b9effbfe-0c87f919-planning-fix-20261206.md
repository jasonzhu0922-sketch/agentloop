# 两个 Run 的规划与恢复错误

2026-12-06。源码修复与本地构建完成；未替换 Data Agent 安装包，未重启服务，未重放业务 Run。证据及源码摘要在 [verification/runs-b9effbfe-0c87f919-20261206](verification/runs-b9effbfe-0c87f919-20261206)。

## b9effbfe：事实的证据声明在草案编译时丢失

读取原 Run 的 460 条归档事件、canonical state 和首轮草案后确认：

- seq 19 已识别 PPTX 交付及 `lookup_lite`，这次没有把输入 Markdown 格式当成输出格式。
- seq 64 的首轮候选已绑定 `uploaded_source_read`、上传文件身份，并在 `requiredFacts[].evidenceKinds` 声明 `source_summary` 与 `explicit_caveats`；`receipts` 另列文件路径及非空证据。
- 草案展开只将 `receipts` 转成 `evidenceContract`，忽略事实声明中的 evidenceKinds。Admission 在已编译合同中看不到来源证据，于 seq 68 报“必须绑定来源证据能力”。错误在编译边界，不能据此推断缺少读取能力或 Skill。
- 能力恢复连续推荐已经存在的 reader；两轮规划各 8 次都失败，最终 seq 459 终止。增加能力或扩大规划预算无法补回编译时漏掉的语义。

修改 `expandPlanDraft`：同一叶的执行证据需求由已声明事实的 evidenceKinds 与额外 receipts 去重合并。未声明的证据不自动添加；空 receipts 不再清空事实需求。不删除来源校验，也不修改用户目标、Skill、能力或输入权限。

合并后继续走原规范化、依赖证据复用、生产者绑定和 Admission。上游获取事实、下游制作文件时，原有依赖复用会移除下游重复的本地来源回执要求，同时保留所需事实与验收条件；不会因此给下游增加 reader。

原 seq 64 候选、canonical state、上传源及原 Skill 包元数据已用于对照：修改前复现同一错误，修改后一次候选即通过并绑定 `read_source`。归档没有完整的原内存工具目录，回放重建了适用的当前内置工具目录；这不是原供应商 HTTP 请求的完整重放，也没有执行或验收该游戏 PPT。

## 0c87f919：批量只读被串行限制拒绝，再被误当成整案错误

读取 Data Agent 已导出的 342 条事件与实际安装包：初始计划已通过，执行停滞后进入恢复。seq 299、311、323 的响应各有两次工具调用；旧安装实现只有在所有调用都是 `read_recovery_evidence` 时才会进入该拒绝分支。因此这三次不是读取与决策混发，而是合法的批量读取被 `toolCalls.length !== 1` 拒绝。seq 301、313、325 都被标记为 parse/planRevision 错误，最后 seq 342 失败。

本轮开始时工作区已有批量读取修复，实际 Data Agent 安装包仍保留串行 guard。本轮保留并验证已有修复：逐项校验窗口及指针，每个调用都有原生结果配对，独立批量共享总计 8 次预算；预算溢出时只缩小尚未送达的批次窗口，已消费交换、reasoning 和未知效果不丢失。

另补错误归属：超出总读取预算、同批调用身份重复、读取与决策混发携带 `recoveryStage=evidence_read` 及有界原因。RunService 记录 `recovery.evidence_read_rejected` 并结束该失败尝试，不生成 planRevision 字段纠正，不重新发起整次恢复规划。错误码仍为 `PLANNING_ERROR`；读取失败不会冒充成功决策。非法单个指针继续作为该调用的错误结果返回，其他合法窗口保留。

单独恢复修改前的 RunService、保留当前读取错误类型做对照，三个错误场景均实际发起 3 次提案；修复后真实 RunService 只发起 1 次，没有 `recovery.proposal_rejected` 的结构纠错事件。

原 Data Agent Run 在恢复前已经出现重复读取同一上下文 JSON、没有取得业务查询结果的停滞。修复恢复协议不等于确认了业务表缺字段，更不等于该招标问题已有正确答案；其完整问数质量需要加载修复后另行验收。

## 兼容与验证边界

影响路径：模型/固定 Planner 的 PlanDraft 编译 → Admission → 执行证据与依赖传递；恢复 Planner/修订评审的只读证据协议 → RunService 协调。消费方包括 Multi Runtime、Local Runtime、Desktop、Data/Report/HR Agent。

公开类型、工具名称及 schema、既有配置、默认布局、Run 状态、持久化 schema、Result 与产物身份保持。旧 OutcomePlan v2/v3 和直接 PlanProposal 不经过草案展开，本次没有批量改写旧 Plan。已有的草案候选按当前编译器重校验。新增错误详情和事件仅记录有界原因及计数，不含证据正文或凭据。

未修改 Prompt 布局、角色、工具排序、strict、Skill 正文或供应商参数。最终 HTTP 测试覆盖 Chat Completions/Responses、两种非 legacy 布局、批量调用配对及动态尾部；实际 cache hit 与业务性能未做新的供应商验证。

| 验证 | 实际结果 |
| --- | --- |
| 内核构建；Multi Runtime、Local Runtime、Desktop 构建/类型检查 | 通过 |
| 新增事实编译、草案连续性、恢复边界、旧计划保留与前缀等专项 | 129/129 通过 |
| 代理、Local 设置持久化/重开、真实 PPTX 原生工具构建及 inspect | 26/26 通过 |
| Data Agent 当前内核类型检查；规划、宿主上下文、场景、复用等 | 类型检查通过；26 项通过 |
| Data Agent Python/SQL 观察与 Skill action 集成 | 4 项在 Python worker 停止处失败；修改前源码对照同样失败，未作为验收通过 |
| Report/HR 当前内核类型检查与消费测试 | 类型检查通过；10/10 通过 |
| 来源/能力/前缀扩展组 | 75 项中 73 通过；2 项依赖缺失的 custom-skills 目录，修改前同样失败 |
| 其他规划/产物组 | 67 项中 63 通过；4 项可选观察断言在修改前同样失败 |
| 新增回归的修改前对照 | 7 项中 6 项失败、1 项权限反例通过；修复后全通过 |

各组有重叠，不相加当作独立覆盖率。受限环境的本机端口、Python worker 和测试目录曾被 EPERM 阻断；本机隔离测试获准重跑后，26 项代理/Local/PPTX 验证通过，Data Agent 仍有上述 4 项 worker 失败。Data Agent 消费测试使用其项目 cwd，避免把调用目录错误计为产品失败。

本轮没有运行完整内核全套测试，没有修改或重启正在运行的应用。Data Agent 测试通过只读模块映射引用当前构建，类型检查使用临时 paths；其 vendor/package.json 没有替换。当前安装包仍有串行读取限制。要让运行服务生效，需要后续更新准确内核构建并重启；真实业务查询、供应商与游戏 PPT 视觉/内容验收仍未完成。
