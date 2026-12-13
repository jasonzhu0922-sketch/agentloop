# 读取状态、无进展反馈与恢复连续性实施结果

本次修复使已获取但展示省略、当前授权文件版本内指针缺失、可复用的精确窗口和未完成任务条件进入同一套工作集与恢复输入。读取次数减少和触发停滞均不作为验收成功。未引入问数业务规则、固定读取次数上限、自动续读或自动业务执行。

## 源码与运行版本

- 工作区为 `main`，基线 HEAD `272e610141fd58f7bd00b16df3d445e2ac3bc75b`。任务开始已有大量修改，相关文件也有 WIP；全部保留。本次没有 Git 提交或推送。
- [任务增量补丁](verification/read-state-continuity-20261207/task-only.patch) 相对于任务开始时的工作区，而非 HEAD；[修改文件清单](verification/read-state-continuity-20261207/changed-files.json) 用于分离本次工作。其他 WIP 不能被这份补丁替代。
- data-agent 声明包 `zhujun-agentloop-0.1.0-local-d64e00d7e7d8.tgz`，SHA256 为 `d64e00d7e7d8d9006ca7961d7290051c58fe10c3706a95ed32b0293fc9f8b4d1`。逐文件核对其 494 个 dist 文件，与当前安装目录全部一致；这只能证明磁盘安装，不能证明诊断时或当前进程内存加载版本。
- 诊断 Skill 激活事件确认固定包/正文 hash 为 `e0f6b2750df6f85add77fb04081cb2740e6b400001c486280fdb2ddee275cb76`，模型回执为 `DeepSeek-V4-flash-GC`。没有用后来修改的 Skill 替代诊断时正文。
- Report Agent 声明为 `context-budget-61db397cf895` 包，HR Agent 为 `local-3e5fbac6f225` 包；本次仅对当前内核声明做消费方类型验证，没有替换安装或验证其真实业务运行。

## 诊断终态与首次失真

已从消费者配置的 Redis 执行事件索引只读取得 492 条事件，补齐原来 seq 467 之后的记录。seq 471 第三次恢复因改变 requiredFacts 而缺少 contractChanges 被拒，seq 472 continuation_failed，seq 492 run.failed，错误为 PLANNING_ERROR。seq 467 不是终态。原文件仍存在，SHA 与提供证据一致。

| 边界 | 还原结论 |
| --- | --- |
| 准备回执 | 已保存定义数和外部来源总数不同。保存数组没有完整业务定义，内核不判断具体应补哪些字段。 |
| 第 4–7 步 | 展示回执明确给出 valueOmitted、真实数组长度和 source continuation，属于模型没有沿明确入口消费；第 5、6 步含不同时间窗口，不能把混合调用整体判为重复。 |
| 第 8 步 | 四个对象各读取前 16/33 个属性；nextRead 指向同对象 propertyOffset=16。不是数组第 16 项，也不代表完整定义已读。 |
| 第 9–11 步 | 同 SHA、同十个缺失指针；三次 observation signature 完全一致。revisionId 变化没有干扰重复识别。found=false 只证明版本内指针未匹配。 |
| 工具序列化 → 正式事件 | 首次可确认的代码保真缺陷：`serializeToolResult(value, Infinity)` 仍先执行 12k JSON 投影，导致正式 tool.completed 的 result 也只保存展示回执。运行时验证身份可能存在，历史事件却无法恢复被省略值。 |
| 事件 → 工作集 | 旧 jsonReadCoverage 只保留数组窗口，省略值/缺失指针/属性续读没有统一持久的模型可见导航状态。历史消息中有反馈并不等于恢复输入能稳定保留这些区分。 |
| seq 449 继承 | 原计划取证步骤 targetIds=[]，basis 指向其下游交付 target。原 Admission 允许这种“支持下游目标”的语义；Recovery 却要求条件 target 必须由该叶拥有，错误混淆支持关系与交付所有权。不是应将 target 强行迁移给取证步骤。 |
| seq 458 纠正 | successCriteria=[] 是显式覆盖，不是移除字段；旧纠正协议不能明确删除该禁止覆盖字段，且报错缺少准确字段位置。 |

已用当前源码重建第 4–11 步输入，并对磁盘安装包做离线对照。[脱敏回放](verification/read-state-continuity-20261207/offline-replay.json) 保留状态、范围、计数、hash 与体积，不保存用户业务值、指针名或隐藏推理。它是重建输入，无法冒称当时供应商的完整原始 wire。旧事件已经丢失的值不会通过修复追溯“恢复”。

## 修改边界与兼容措施

1. **正式证据和展示分离。** Infinity 序列化保留完整原始回执；仅模型展示投影省略值。Result 内容不重写。历史旧事件保持可读，但无法凭空补回旧值。
2. **沿 json-read-state 扩展现有工作集。** 共用精确值分配器，与直接/历史投影保持一致。遗漏数组不再记为已消费覆盖；属性、数组和字符分别使用范围。保留 complete/sourceComplete/valuesComplete 的独立意义，NULL、空数组、零值和缺失不互换。
3. **紧凑导航事实。** jsonReadState 保留最近选择、版本、授权摘要、正式 Result/调用引用、缺失状态、可复制 nextRead、重复对应调用和具体无新增原因。提示最多保留 32 个选择，旧明细仍在正式历史；这是提示大小边界，不限制工具执行次数。保留最近有效续读，缺失批次不会抹掉它。授权/来源身份通过表引用共享，避免每项重复。
4. **保持权限与版本。** file-read/v3 的 observation sourceScope 增加执行授权指纹，owner/Run 继续由通用包装器绑定；revisionId 不参与读取相等性。变更 SHA/删除使旧缺失事实成为 superseded/missing；未重验明确标记 unrevalidated。新旧观察不强行合并，不授予重放权限。
5. **恢复连续性。** 停滞快照、恢复规划及 revision assessment 接收同一中立读取状态。显式、已授权 Result binding 才能把历史读取状态交接到替换叶；保留原来源作用域和适用版本，不导入模型声明或兄弟叶权限。没有输入历史的正常替换仍合法。已有 Result、依赖授权和 immutable handoff 流程不被 evidenceRefs 替代。
6. **修正条件支持关系。** Recovery 与 Admission 统一按最终依赖图校验 owned/reachable consumer targets，含保留依赖方与替换边。原条件的 description、basis、blocking、verification 和 requiredFacts 保持原样；交付 target 仍恰好一个 owner。无关叶不能继承该支持关系。原 roundScope 随技术替换保留。
7. **局部字段删除。** 禁止覆盖字段拒绝时提供 planDiagnostics 的 path/pointer/allowedPaths/removable。`remove=true` 只可用于诊断明确允许移除的字段；值缺失、同时 value/remove、越权路径和过期 attempt 拒绝。`[]` 仍是空数组；原 null 删除四类可选字段的兼容行为保留。合并候选统一重新解析、准入并独立评审。
8. **布局与控制。** 不变更供应商角色、布局默认值或历史释放条件；状态进入现有动态 Runtime 区块。可设 `RunService.contextPolicy.jsonReadState=false`（或 `AgentLoopOptions.contextPolicy`）关闭新增导航提示用于对照；规范保真、完整性修复和准入修复不关闭。独立调用 RecoveryPlanner 可传 includeJsonReadState=false。

## 验证结果与失败样本

| 验证 | 结果及边界 |
| --- | --- |
| 聚焦内核 11 个测试文件 | **104/104 通过**。真实文件/工具、投影、后续输入、两协议实际 SDK 请求体、事件重建、停滞快照、恢复输入、Result 授权及纠正执行链路。 |
| 前缀/代理/Local 重开 | **78/78 通过**。prefix-cache、history-prefix、proxy、model-settings、contract-continuity；本机 HTTP，覆盖两协议、稳定前缀、当前 Skill/撤权与尾部权威。 |
| 内核构建/类型 | 通过。Local Runtime、Desktop、Multi Runtime 类型检查通过。 |
| data-agent 隔离验证包 | **21/23 通过**。真实安装包接口、JSON 续读、准备调用回执、固定/可选规划、两次替换和仓库重开、Result 复用与 HTTP 设置路径。 |
| data-agent 两项失败 | `real DataAgent analysis acquires once...`、`declared SQL producer...` 均在 SharedPython 报 worker stopped，未重放。原安装包在同一隔离环境也复现这两项。不能据此宣称完整业务查询通过。 |
| 消费者类型兼容 | data-agent 隔离副本类型检查通过；data/report/hr 三仓库以 paths 映射当前 dist 声明类型检查均通过，未改 node_modules。 |
| 扩展已有内核测试 | execution-lifecycle 5 项、source-evidence-recovery 10 项、computer-tools/file-read-protocol/decision-working-set 7 项失败，均在任务开始快照复现；没有把它们隐藏为通过。具体失败样本见摘要日志。 |

新增中立用例覆盖：少量保存定义与更大来源计数；数组省略；属性续读与嵌套数组；长字符串、最后一页与原始值保真；complete/sourceComplete 各组合；NULL/空数组/缺失；混合调用部分重复；SHA/授权变化；有界状态与有效续读保留；显式交接后二次重建；真实停滞恢复；inherit_replacement→非法字段→局部删除→准入→独立评审→执行；跨 owner/Run 拒绝、指针命名空间及未知效果不重放由相关链路回归覆盖。

## 提示体积与收益边界

固定同一事件档案、旧 Skill 正文、模型容量及评估输入，分别对磁盘安装包、当前内核关闭状态、当前内核开启状态做离线重建。原生消息体积基本不变；开启导航状态增加的动态 Runtime 字符如下：

| 下一模型步 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 增量字符 | 5,719 | 9,259 | 9,871 | 10,504 | 10,504 | 13,748 | 18,188 | 19,478 |

这些是字符计数，不是供应商 token 或缓存收益。当前增加紧凑、可判定事实会增加输入量，保留开关是必要的。没有将更少工具读取、停止更早或 synthetic model 回答当成真实效果。

完整旧 Run：492 事件，16 次已完成模型请求，usage 明细覆盖 16/16；输入 1,249,072、输出 15,186、缓存读取 477,184、非缓存输入 771,888 token，总历时约 407.9 秒；最终失败。没有新真实模型的完整业务 Run，没有消费者回执改动×内核改动的 2×2 实验，也没有恢复成功率或正确率的真实样本比较，故**不宣称端到端收益或缓存提升**。后续实验需固定模型、内核包、Skill 包、目录/数据快照、评估和布局配置，逐项统计正确性、重复/新增证据、轮次、时延、usage 报告覆盖及恢复结果。

## 验证包与接入

验证包位于本目录的 [package identity](verification/read-state-continuity-20261207/package-identity.json)，SHA256：

`f058597e91f4f328754f3f665f249542bfd49302449c2c356a32c148d207a861`

该包包含构建时整个工作区内核状态，也包含任务前的内核 WIP，不能称为单独提交的正式发布。包与本次源码均未提交。推荐先用 task-only.patch 审阅增量，再将上述包复制到消费者 vendor 并通过其既有 update-agentloop 流程持久化依赖、锁文件和包身份；先在隔离环境跑应用验收，再重启指定进程并记录启动包 SHA。不要编辑 node_modules 代替安装。

**已实现、已测试、已构建、已打包；仅临时副本接入验证。真实消费者未安装、未重启、未发布，未推送，未完成用户业务验收。** Report/HR 真实业务流与 Desktop 交互运行未验证。
