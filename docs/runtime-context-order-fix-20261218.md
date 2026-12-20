# Runtime 装配顺序修复（2026-12-18）

## 目标与改动前边界

Run 7075c233 的七次请求共输入 233,586 Token，供应商报告缓存读取 72,192（30.9%）。本次只修复装配中不必要的前缀变化，不修改默认布局、工具授权、历史释放或正文生命周期，也不重放原 Run。

| 阶段/发送项 | 正式来源与生产者 | 当前顺序的问题 | 目标及消费者 |
| --- | --- | --- | --- |
| 所有阶段 Runtime 包装 | RuntimeContextSnapshot；prompt-protocol.ts | snapshot_id 与 snapshotId、supersedes 身份重复且出现在正文之前 | 保留 JSON 的 schema/phase/content/snapshotId/supersedesId；身份只在正文之后出现。Chat 与 Responses 共用编码、预算和来源核对 |
| Execution 工作与输入 | Plan/Step、Result 绑定；execution-context-policy.ts | 目录、用户权威等当前决定字段在工作契约前；ContextAssembler 重建时仍沿用同一顺序 | 从已选类型化值装配工作契约及输入，再放本轮结果、决定、当前权威和目录；同一 renderer 用于初次装配和 typed 重建 |
| Execution 本轮增量 | Action/Result、当前决定、grant/HIL；ContextAssembler | 已有 typed 合并及动态追加 | 保留正式拥有者、精确内容、引用根、权限与未知效果；不另建状态 |
| Resolver/Planner/Assessment/Recovery/Compaction 正文 | 各阶段原生产者 | 本次未测量其内部顺序的收益 | 本次只迁移共用包装器，阶段正文及真选择不变 |

Runtime 可唯一确定身份、版本、范围与当前权限；模型无需为缓存复述这些事实。模型仍决定当前范围内的方法、冲突处理和交付是否满足要求。较早呈现不等于永久稳定：更正、撤权、来源版本变化在下一请求重新生成，不冻结旧值。

## 兼容范围

公共类型、字段语义、布局标识、原生消息角色、工具 schema 与持久化事实不变。内部 XML 包装不再重复 snapshot_id/supersedes 属性；唯一身份在 JSON 正文中保留。已检查的消费方中，内核实际编码由 Chat/Responses 共用；统一上下文验证脚本读取 JSON content，不依赖这些属性。Multi Runtime/Local/Desktop 传递类型化 RuntimeContext；data-agent 使用独立 vendor 包，必须单独区分源码消费验证与已安装版本。

## 验证与剩余边界

验证记录如下。合成 HTTP 检查只能证明发送顺序及精确内容，不证明供应商缓存收益或业务验收。

## 实施结果

- 共用包装器改为 schema → phase → content → snapshotId → supersedesId；删除 XML 中重复的 snapshot_id/supersedes，身份与正文继续精确保留且只编码一次。特殊字符仍经 JSON 与 XML 封口转义。
- Execution 在既有精确共享编码后，仅改变顶层键的呈现顺序：工作契约/输入/其余阶段支持项 → runtimeResultContext → decisionWorkingSet → loopStepFrame → contextOrganization → userAuthority → decisionLedger → resolvedOperationBindings。字段值、正式来源和 JSON Pointer 根不变；同一 renderer 供初次装配与 ContextAssembler typed 重装配复用。所有字段仍属动态内容，未将授权或当前状态标为稳定。
- 不修改历史投影/释放规则、工具排序、缓存默认配置或完成判定；不新增模型协议、兼容桥或状态账本。第 4 轮历史重建与 8 万字符动态块的内容增长仍是后续独立排查项。

## 已执行验证

| 边界 | 实际执行 | 结果 |
| --- | --- | --- |
| 新失败回归 | 两种模型 × 三种布局的身份后置 HTTP 回归，及两种模型的 typed 重装配、更正/撤权回归 | 修改前 8/8 失败；修改后 8/8 通过，静态类型检查通过 |
| 缓存/来源/阶段结构 | history-prefix、prefix-cache、context-presentation/projection、stage-context-assembly、selected-context-encoding、goal-execution-wire | 87 通过；覆盖 Skill 更新/撤权、历史重建、精确来源、零/false/null、继续推理与 SDK 最终 HTTP 发送体 |
| 执行/恢复/评估 | models、execution-context-policy、minimal-stage-views、work-transition-wire、planner-v2-prefix、recovery-context-budget、assessment-result-set | 145 通过；旧 XML 精确断言已迁移，封口注入防护保留 |
| 应用候选消费 | Multi Runtime 真实 HTTP 代理、Local Runtime model-settings（含持久化重开）、Desktop conversation；统一加载隔离候选 | 71 通过 |
| data-agent 候选消费 | runtime-prompt-layout、phase-context、run-settings-integration；通过加载钩子消费隔离候选 | 7 通过；其 vendor 包未替换 |
| 源码/声明 | 内核编译、内核 noEmit、新回归 noEmit，以及 Local Runtime/Desktop/Multi Runtime/data-agent 的候选声明类型检查 | 全部通过；Multi Runtime 含 src/tests/report-agent；隔离消费图用于统一其直接 dist 导入和包导入的类型身份 |
| 实际模型功能探针 | 当前 Router revision 8 的 deepseek-v4-flash（provider model deepseek-v4.1-flash），候选内核的真实 typed 装配及 history-prefix-v1 | 修正探针后 2/2 通过，生成测试 HTML，并在历史报告存在时采用更正后的乙公司/2026-11/46及样本覆盖限制；未使用原 Run 工作区 |

本次共 318 项相关回归通过（240 内核、78 消费方），不是完整测试套件。新用例已接入既有 kernel 套件。

新 HTTP 结构回归中的两次 Runtime 尾部分别为 18,037/18,066 字符，共同前缀 16,506 字符；这是合成发送体检查，不是供应商缓存 Token 或收益。原 Run 的实际请求未重放，不推算其修复后命中率。

首次真实模型探针保留在 [live-results-initial-probe.json](../verification/runtime-context-order-20261218/live-results-initial-probe.json)：HTML 的数据及限制检查通过，但探针要求模型重复提交唯一输出路径，path 检查失败，未执行写入。随后由探针 Runtime 绑定唯一目标，模型只生成 HTML；两个新请求均通过。修正后的结果见 [live-results.json](../verification/runtime-context-order-20261218/live-results.json)，产物为 [initial.html](../verification/runtime-context-order-20261218/initial.html) 与 [corrected.html](../verification/runtime-context-order-20261218/corrected.html)。探针是独立装配及工具交付检查，未走 RunService 的 Admission/Assessment/发布，不代表原门户网站业务验收；未执行缓存 A/B 对照。

测试与类型检查摘要见 [checks.json](../verification/runtime-context-order-20261218/checks.json)。隔离候选及加载钩子保存在 verification/runtime-context-order-20261218，未覆盖已运行包；工作区原有改动保留。整体 git diff --check 在 models.test.ts 既有能力迁移行有两处尾随空格，本次新增/修改行无尾随空格。

未安装、未重启、未发布；当前服务和 data-agent 的已安装 vendor 包不会因本次源码修改自动采用候选。
