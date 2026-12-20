# 历史 source 自主发现：实现与验证记录

日期：2026-12-16。状态：已实施并生成隔离候选，已完成定向回归和合成历史上的真实模型交付验证；未安装、重启、部署或发布。整体应用业务兼容性尚未验收。

接续[上下文精简后续记录](kernel-prompt-tool-followup-results-20261215.md)。本项修复的契约是：模型应从有权限的历史结果中自主识别适用 source，必要时继续查目录和读正文，再由 Runtime 正式绑定输入；不能因为最近窗口不全或缺少内部候选 ID 就要求用户提供 source。

## 首次信息缺口与实现

既有初始工作集只含最近 8 个 Run 和至多 8 张 Result 卡。resolver 没有目录续查和精确正文入口，因此“当前窗口找不到”无法与“历史确实没有”区分。卡片摘要也不能可靠区分主体、期间不同但摘要相同的结果。

新增 resolver 控制工具 `read_conversation_history`，仅在有会话历史的入口提供：

- `runs`：按页读取历史目标元数据，每页 8 个；返回显式覆盖与续查位置。
- `results`：读取某个 Runtime 已签发目标候选的已发布 Step / Run Result 目录，每页 8 个。成功 Run 的中间已发布 Step 结果也可发现；默认最近工作集仍保持原来的边界。
- `result`：以 Result 卡固定的 SHA-256 版本读取正文窗口，使用 UTF-16 code units；默认 8,000，最多 12,000。每个窗口明确 offset/end/total 与 sourceComplete，部分窗口不充当整个来源。

目录内容只装配到下一请求的 Runtime 视图；原生工具结果返回读取状态与覆盖，避免两处重复放目录。精确正文保留供应商原生 assistant/tool 配对和 reasoning continuation；来源登记使用实际消费者 Run、会话和 intent 作用域，不制造 Plan/Step。允许一次请求中的多项只读历史查询，按稳定候选顺序处理；不能与最终 intent 提交混合。

候选编号在追加旧 Plan 元数据时保持不变。目录派生视图通过现有 planning-recovery context 持久化，重开时保留编号。旧 activeGoal 和当前推荐能力不因发现更老的目标被覆盖，发现不等于采用。

## 权限、绑定和预算

只查询实际消费者所属、同所有者同会话的顶层历史 Run；精确读取只允许正式仓库中的已发布 Step/Run Result，不开放 Tool Result、其他会话、其他所有者或任意 ID。每次重新核对会话、消费者和来源，下一模型请求前重新核对所有已检视正文的权限与版本。取消、撤权或版本不可用会阻止旧正文再次发送。

新增可选 `RuntimeResultCard.payloadSha256` 和 `ConversationWorkingSet.goalCandidateRunIds`；旧卡可继续读取和解析，但没有固定版本时必须刷新目录才能精确读正文，不回退到猜测的当前版本。Repository 新入口复用既有 canonical published lookup，原 `readAuthorized` 继续用于执行与独立评估。发现不会产生 grant、输入绑定或完成凭据，不重放原工具。

每次解析最多 12 项历史读取，语义解析仍最多 3 次；请求总额度进入已有持久化 intent budget，重开不会重置预算。重复查询耗尽预算、非法内部绑定耗尽修正、或目录仍不完整且无法绑定时返回技术失败。显式真实用户歧义仍通过现有 `request_planning_input` 暂停；没有用关键词强制全历史扫描，也没有假定所有澄清都应拒绝。

后续仍按既有路径完成：正式 turn-resolution → Plan/Admission → Runtime 重新授权和提供 Result → Assessment → 发布。小结果可以由 `prepareBoundResults` 完整提供，不要求模型重复调用 `read_result`；缺失窗口继续受现有精确读取约束。

## 定向验证与兼容

本轮涉及 6 个源码文件和 5 个测试文件。保留原工作区的其他修改；[本轮独立补丁](../verification/history-source-discovery-20261216/source-changes.patch)已通过只读反向检查。[源码与候选身份](../verification/history-source-discovery-20261216/final-manifest.json)记录快照边界，`cross-run-runtime-result` 的改动前测试由删除本轮追加用例重建，并非事前捕获。

| 验证 | 结果与边界 |
| --- | --- |
| 历史发现、真实 RunService 消费、澄清/前置条件 | 72/72。含窗口外来源、同摘要正文区分、全部 Step/Run 结果分页、0/false/null/空白保留、版本/撤权、稳定编号与重开、重复预算、非法绑定不转用户前置条件 |
| 两种供应商协议 | Chat Completions / Responses，stable-prefix / history-prefix。实际 HTTP 捕获验证批量原生配对、scalar 根诊断、源窗口、动态尾部权威和稳定前缀；不是供应商接收证明 |
| 核心候选构建 | 通过；未覆盖已安装 dist |
| Desktop / Local Runtime / Multi Runtime / data-agent | 四项候选类型检查通过 |
| data-agent 上下文消费 | 32/32，使用候选导入；不是 data-agent 真实数据库业务 Run |
| 旧协议重开 | v1 Run 在 v2 宿主上恢复规划的现有集成回归 1/1，通过固定协议和权限检查 |

更广的回归仍有既存失败，不能据此宣称整体兼容通过：Result 23/30、上下文与前缀 69/73、规划/证据连续性 56/81、宿主消费 80/82。失败名称分别与改动前对照一致；Result 对照中新增的测试在旧代码没有新方法而失败，比较时明确排除该新增测试。宿主两项既存失败是 Desktop/Multi 展示快照不一致，以及 Local Runtime 测试固定要求至少三次模型调用。详情和逐项对照见 [checks.json](../verification/history-source-discovery-20261216/checks.json)。

上述检查不替代安装重启、真实应用会话、生产连接权限撤销或长期容量测试；Linux/Windows、云端部署与真实 data-agent 业务流程未验收。没有改默认 Prompt 布局、strict、工具排序、供应商参数、存储 schema 或旧 Run 固定协议。

## 真实模型交付

使用现有 `deepseek-v4-flash` 配置，新 Run 固定 `planDraft/v2`、`result-context-v1`，隔离 SQLite 和工作区。11 个历史 Run 中，两个旧快照位于初始 8 轮之外，摘要相同，正文末尾的主体和期间不同。历史用显式测试 Planner/Assessor 发布合成结果；新跟进的解析、Planner、执行、独立模型 Assessment 和最终发布均使用真实模型。目标是找到华东、2026 年 11 月的快照，交付只含 amount/flag/empty 的 `snapshot.json`，不得重新查询。

| 样本 | 事实与质量 |
| --- | --- |
| 中间候选 live-1 | 正确来源、完整正文提供、JSON 登记与读回成功；15 次调用，2 次 resolver 修正、1 次 Plan 修正。初版脚本误把显式 `read_result` 调用设为必要条件而报告 false；保留原始报告，实际存在 `runtime.bound_results.prepared` 的完整 verified 窗口，不应要求重复读工具 |
| live-final | 未完成，停在规划重试确认；6 次调用。首次边界是模型批量发起历史读取，而入口只接受单个调用；其后修正未收敛。失败原样保留，促成本轮批量读取修复 |
| live-final-2 | completed；13 次调用，9 项历史读取，无 resolver 拒绝；Plan 有 1 次 unavailable Runtime Result 修正。正确 source 与正式绑定，执行和 Assessment 均收到同版本完整结果，唯一 JSON 登记且原值准确 |
| 最终编译 live-final-3 | completed；12 次调用，9 项历史读取；resolver 有 1 次 recurringTime 表达修正，Plan 无拒绝。正确 source、完整提供、独立 Assessment 和唯一 JSON 交付成功，0 / false / null 精确保留 |

[最终样本报告](../verification/history-source-discovery-20261216/live-final-3/summary.json)与[交付文件](../verification/history-source-discovery-20261216/live-final-3/delivered-snapshot.json)。两次修复后样本功能链路成功，均无用户补充 source、原工具重放或外部数据重查，但并非整条链路首次决策全部正确。Plan Result 选择和时间字段的修正仍是独立质量问题，未在本项放宽契约或改为自动通过。

此次验证证明按需续查与实际消费可行，不支持总体成功率、延迟或 Token 节省结论。必要正文通过受控读取进入当前决策视图，未新增正文释放、自动生命周期淘汰或物理删除策略；长期增长、CPU/存储开销及生产统计仍未验证。
