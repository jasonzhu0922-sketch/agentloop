# Assessment 证据引用契约修复

2026-11-27。本任务只交付内核源码、回归和独立包；未提交、推送、切换消费端依赖或重启服务。

## 根因与证据边界

需要恢复的是同一组 Runtime 来源绑定贯穿模型输入、提交协议、校验、修正和持久化，而不是使历史失败 Run 变成成功。

原始证据：

- `report-agent/outputs/run-11807590/original-events.json`：Run `11807590-fdf8-4c10-a561-0612cfcfa6cb`。
- `report-agent/data/kernel-integration-20261127-final/186ba939-dd18-4cc2-8258-050d4c655605.json`：别名拒绝案例。
- `report-agent/data/runtime.sqlite`：仅以 `mode=ro` 核对表结构及相应 Action 元数据，未读取业务凭据。

已证实：主 Run seq 143 有正式 Result `rr_b021d847-921e-4382-b2d1-0cd62b811bb9`，对应调用 `01a21bf032d4a6c2611f5e42c68b0d57`，操作失败且退出码为 2；seq 185 成功读取其 `/stdout`。seq 220 保留了全部 3 条工具证据。seq 229、238、247 拒绝 `#/evidence/toolCalls/1/result/stdout`，seq 281 以 `ASSESSMENT_ERROR` 结束。评估请求摘要表明上下文位于 system；首轮 `runtimeContext` 为 47,497 字符，不能由 canonicalMessageCount=0 推断没有证据。

另一个 Run 的 seq 442、451、460 均拒绝 `@e10`。以修改前源码对其已提交事件进行隔离投影，可以重建出绑定：

| 引用 | call ID | Result ID |
| --- | --- | --- |
| `@e10` | `call_670330fb116341e1987dc924` | `rr_8efb579d-52eb-4c16-aada-6dd6c4f09a91` |

这说明短别名存在可复现的 Runtime 来源，不能仅凭拒绝日志认定其为模型编造。已提供的事件记录包含请求摘要和拒绝信息，未包含上述每次评估的完整 Provider 请求正文及完整提交参数。因此，上表是事件重建，不声称是捕获的原始评估请求；不能据此完全证明旧请求中的每一个具体引用都合法。

修改前的源码可以确定三处契约缺口：

1. `decision-working-set.ts` 生成受信 `evidenceReferences`；assessor 的独立白名单未解释这些别名。首次可确定的不一致发生在工作集投影与评估提交校验的接口边界。
2. `evidence-context-projection.ts` 的 `assessmentEvidenceReference/v1.ref` 定位重复值；提交 schema 对证据引用仅声明 string，未明确区分编码定位和可提交身份。拒绝 JSON Pointer 本身可以合理，但修正反馈没有指出对应来源或取得合法引用的方法。
3. 评估 `contextReads.execute` 原先只返回文本；来源身份未作为受信数据加入校验。已有执行期读取也缺少向 Assessment 传递来源绑定的统一路径。只从正文解析 `sourceResultRef` 会让工具正文自行建立权限，不能采用。

此外，旧 `normalizeEvidenceRef` 会折叠空白并把长引用截断加 hash，可能在存在性校验前改变身份。本次移除这类身份改写；它不是已证实的两个原 Run 的直接触发原因。

## 实现与生命周期

`planning/assessment-evidence-references.ts` 是请求级、可丢弃的来源解析器，不另建事实库。输入来自 Runtime 已提供的证据、受信工作集、用户授权、已确认记忆及成功授权读取的来源；不扫描业务正文中的 ID 或别名自述。

- 投影中的 `evidenceReferenceContract`、schema 说明、解析、修正反馈和审计使用同一份绑定。
- 原始 call ID 与 Result ID 保留原值。当前绑定的 `@e` 优先解析为其正式 Result ID，没有 Result 的已观察调用保留 call ID。别名自身不能建立来源。
- 工作集提供 `evidenceReferenceScope`，绑定到 Run/Plan/Step。错误作用域的工作集不能新增来源；没有作用域的旧工作集不授权短别名，可继续使用已提供的正式 ID。
- JSON Pointer 仅用于编码定位，不可直接提交。只有在当前编码块中确有该位置且存在受信来源绑定时，反馈才列出相应正式 ID；越界、非法转义或无来源位置只给合法引用的查找方式和标明为示例的 ID。
- 重复值仍可以共享编码；内容相同不合并生产调用或 Result 身份。
- `bindingDigest` 包含请求作用域、候选正文身份、canonical state 版本和来源/别名绑定。模型看到的目录只列最多 32 个上下文引用示例和最近 8 个读取绑定，完整解析集合不受该展示上限影响。

`RunService` 在授权读取成功后，通过 `RuntimeResultRepository` 的正式生产记录建立来源。执行期的 `context.history.read` 持久化选择器，Assessment 根据成功读取回执重新核对当前授权。评估期读取也加入同一来源集合。

`step_history` 是导航，不把索引中的未执行调用变成事实来源。`producer_exchange` 必须定位到唯一、有正式 Result 的已提交调用；锚点 Result 不冒充被选择调用的 Result。读取包装调用的身份与原业务 Result 身份分别保留。多次读取同一来源的窗口选择器在审计中保留，不重新执行业务工具。

## 字段策略

所有下列字段使用同一解析机制，但来源类型要求保留差异：

| 字段 | 允许来源 |
| --- | --- |
| `criteria[].evidenceRefs` | 已提供的上下文、工具/Result、用户授权、已确认记忆 |
| `claimDependencies[].evidenceRefs`、`scope.evidenceRefs` | 同上；不能仅凭引用存在证明 claim 充分 |
| `skills[].evidenceRefs` | 同上，加该条 Skill 的 `skill:<id>:<contentHash>` |
| `failedBoundary.reusableEvidenceRefs`、派生 unmetCriteria | 正式可复用来源；不放行未知字符串 |
| `evidenceConcerns[].evidenceRefs`、`affectedEvidenceRefs`、`concernResolutions[].evidenceRefs` | 工具观察、已接受的用户授权，以及当前作用域开放 canonical gap 继承的准确引用 |

继承的 gap 引用明确标为 gap 来源，证明旧评估观察存在，不能升级为新 supported claim 的业务事实，也不能为旧短别名或未知 call/Result 配对重新授权。

引用错误包含精确字段、被拒绝引用、类别、绑定摘要，以及合法来源或取得方式。未知别名、作用域错误、来源歧义、错误配对、字段来源类型不符和编码指针分别报告。重试次数未增加。

## 持久化与兼容

评估实际字段只保存正式身份。`evidenceReferenceAudit` 保存原提交引用、正式身份、字段位置、call/Result 关系、请求作用域和可用的读取生产来源及选择器。Admission 再次验证正式字段，并保留经当前绑定核实的原始别名审计。

使用已有 `inspection_json` 保存版本化 `agentloop.assessmentInspection/v1` 扩展，包括审计和 concernResolutions；无需新增数据库列或迁移。保存时拒绝未解析的短别名/编码指针及错属作用域的审计。

重开直接读取已保存的正式身份和审计，不使用新工作集重新解释。旧 canonical 记录仍可读取；旧记录若只存未绑定的 `@e` 或 `#/`，明确报 `legacy_unbound_reference`，要求找回原绑定，不猜测或改写历史记录。其他旧 inspection 格式不被当成本版本的身份授权。

## 评估边界

文件 claim 的 path/version 仍须符合当前交付身份；历史版本可以出现在历史来源中，不能冒充当前交付，SHA-256 不默认等同于 versionId。失败、空结果、部分成功和缺失结果不因解析引用而变成成功。supported claim 仍需要证据；material unverified/conflict 仍须对应未满足的 criterion；纯创作等仍可返回空 claim 列表。

评估模型负责证据与主张的实质关系；解析器只确定来源、字段策略及已有版本约束。本次不增加独立事实审计，不以来源存在自动批准。

## 回归、包身份和消费端接入

`tests/fixtures/assessment-evidence/` 从两个真实事件导出提取调用顺序、正式 ID 和操作状态，业务正文替换为中性回执；文件记录原导出 SHA-256。它们是脱敏结构回放，不是原始 Provider 请求。

新增回归先在修改前快照失败，保留 red 日志；覆盖正式 ID/别名、指针修正、全部相关字段、读取、裁剪与去重、作用域、伪造/歧义配对、精确长身份、当前文件版本、原事实语义和 SQLite 重开。原生 RunService 流程覆盖 result、producer_exchange 和索引后 exchange。

少数旧测试适配器曾把 Tool 名称或占位字符串当作证据身份。本次将这些 fixture 改为真实调用 ID 或准确 Skill 身份；其中“90 条证据”案例实际执行 90 次中性本地 fixture 读取，保留原来的大量证据仍不构成批准的断言。

最终命令、计数、修改前基线、日志、源码快照和 tgz 身份见 `outputs/assessment-evidence-contract-20261127/` 的交付记录。当前工作区已有其他未提交修改，并有并行修改进入；包由冻结快照构建，包含范围以 source manifest 为准，不能称为纯净单修复包。

report-agent 后续接入：

1. 先核对 tgz SHA-256、源码/构建 manifest 和已知基线失败，再在消费端独立接入分支锁定该本地包。
2. 在新的隔离数据库、工作目录和会话中，采用原模型、原账套和期间开展产品 Run；不改写或继续原失败 Run。
3. 分别验证真实空结果、业务失败和有效结果；核对模型实际可见引用、提交、修正及持久化审计，确认没有为修正引用重跑业务工具。
4. 验证失败回执仍判未完成、真实 empty 由应用语义正确解释，确认包路径和 hash 是实际加载版本。

本任务未调用真实 Provider，也未进行消费端产品验收。确定性回放、模拟模型和内核原生流程不替代后续产品验收。
