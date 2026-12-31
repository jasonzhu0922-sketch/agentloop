# 8eee53b0 · 谁决定历史工具正文退出，以及如何留出正式交付空间

2026-12-30，AgentLoop 本地源码与离线验证。基于 a816fb9c 工作树，包含 [a2ced0f4 的既有改动](context-lifecycle-a2ced0f4.md)。本轮改前取的是当时七个内核文件的工作树快照。Desktop 并行变更、旧归档和上次验证记录均保留。

## 结论与证据边界

**每轮由 Runtime 决定每个调用是否能从请求退出。** 已提交的生产者声明限定可替代范围，当前宿主投影提出本轮需要，内核查正式记录、授权、依赖、精确值和供应商协议后再作决定。没有证据时保留或报告容量缺口。所有变化仅影响派生请求，不改历史、原始 Result、任务义务或验收。

[宿主生产诊断](../../data-agent/docs/verification/agentloop-delivery-8eee53b0.md) 记录了镜像 ee56f977 和锁包 908146777c48。未获得生产 Run 原始归档或进程二进制摘要。本次据该文核算时间点、usage 与容量，独立检查当前源代码、宿主接入和合成反例。无法逐条核实生产交换的退出资格，不能把本地快照等同于生产包。

- 8eee53b0-b41e-4ea9-835b-26729449940f 问今年三项金额。seq 64、92 为 partial/ready，准备成功回执 129、190、228 为 unknown/blocked，业务覆盖未建立。中间一次缺少实际修改的准备被拒，后续修正。152、220、261 为三份独立的 complete 单行结果。每个准备版本的 b1 独立。
- seq 241 尚只有两份结果。原生工具正文 164160 字符，物化 23512 字符，5 个 partial_without_coverage，1 个 ineligible，domainTransferred 为 0。五个与两个过程发现及三个准备在数量上相符，不能从计数反推逐调用身份。第七次执行实际输入 104977。
- 第八次执行组装未发出。基础 8137、工具 16608、Skill 和动态 30724 合计固定 55469，加证据 54291 得 109760。128000 − 输出 16384 − 安全余量 4096 = 107520，超 2240。该步没有供应商 usage，也没有可据以重建成员清单的 context.assembled。
- 真实输入依次为 10269、20326、26155、53799、67833、80017、88119、104977、64024，末项是无工具失败说明。总输入 515519，未缓存 292287，输出 2198，总量 517717。报告中出现数值、空缺失清单、三次查询成功都不能替代候选与正式发布。对照 984f2ea5 以合并查询完成，总量 313025。历史条件未冻结，不能据此强制查询合并或计算本方案收益。

### 上次为何没有覆盖

上次解决了部分页首次提供、精确值映射、纯读拆批、失败隔离、估值校准和终止报告。宿主只为已接续且移出比较区的历史候选页提交精确 ID。这次没有满足条件的旧页。生产诊断记录 domainResultHandoff 关闭，现有开启路径也只给行值。准备和概览没有可验证的替代关系。旧装配器还把逐项一致汇总成整条调用已覆盖，未检查同一来源漏掉的第二项。最后即使已有答案依据，普通执行仍带较大的目录，失败报告能装下也无法交付。

## 两条独立依据

|问题|正式依据和责任方|本轮处理|
|---|---|---|
|身份、作用域和权限是否仍有效|RunService 按当次 owner、conversation、Run、Plan、Step、intent 及 revision 读回已成功 Action 的 Result。工作集核对 Plan 版本、stateId、当前 intent、检查点和实际调用。|旧修订、歧义提交、摘要不符、无读入口、无原生释放能力均不能提供新移交证明。|
|精确值是否已换载体|生产者的 result.selections 与宿主当前 sources 和 needs。Runtime 对原文和最终投影 JSON 逐项作词法等值检查。|同一 Result 的每个非 provenance 项都要被覆盖。存在第二项、未决 need、错误 selection、错误位置、摘要冒充精确值或遗漏生产者所需项就保留。部分页要求显式目标指针。|
|纯过程用途是否已结束|生产者在原件上穷举 decisionUses。后继正式结果以 replaces 逐项绑定旧 Result ID、版本和用途。投影只提议本轮退出。|每个用途都要唯一对应后续独立决策提交的完整结果，而且该结果所需精确项本轮已直接提供。旧记录可以是 partial 或 unknown。原始完整性、限制与继续状态不变。|
|目前是否仍需原始交换|工作集里的有效依赖、当前决定、问题、诊断、绑定、Gap、未决控制状态和供应商续接。|这些约束有否决权。拒绝的声明不能再经 carry、较弱 Observation、MCP 文本别名或预算裁剪丢掉原始值。|
|是否可以拆批|已提交 assistant 检查点、顺序、参数、工具效果、Result 对应、原生 continuation。|只允许既有完整纯读批次按配对移除。带调用正文、混合写入、歧义配对、必须保留的推理均不作这种拆分。保留其他调用与结果原顺序。|
|是否可交付|Execution 提交候选，Runtime 独立核验授权、当前目标、来源、验收、文件版本及发布。|替代关系不增加完成事实。Review 仍从正式 Result 选证。Recovery 用既有授权读回及重新准入，原操作不因退出而重放。|

**示例**　同一发现页同时用于 X、Y。仅 X 的后继完整时，即使 X 已精确承接，这张页仍在。Y 也完整后，且两个用途都能追溯到该页的同一版本，才能从本轮退出。另一个仍在比较的同批成员保持原生。下一轮改选时，宿主撤回替代提议或将该页作为 need，原件重新进入本轮视图。两个成功结果竞争同一用途时拒绝替代，即使投影隐藏其中一个。当前实现不自动选择较新的绑定。应由生产者形成无歧义的新决定，旧版未能消歧的用途继续保留。读权限失效不能继续引用上轮移交证明，也不会获得新的读取权。

**信任边界**　投影器不能自行增加生产者绑定、删除正式输出、改变版本、赋予权限或批准交付。Observation 的选择用于观测身份、复用和已提供内容，可能只有哈希，无法推导本轮所有业务需要。注册的生产者和宿主仍须对业务定义、用途是否穷举、实际选择、当前来源授权和领域冲突负责。若它们共同漏报业务需要或给出虚假语义，通用内核无法从字节判明真伪。生产者声明是受信代码提交的元数据，没有新增密码学签名。普通 context 没有用途声明时沿用既有精确投影契约，内核只能核对可见声明。不要把不可信模型参数或任意工具返回 JSON 直接当成生产者声明。

## 最小接入

复用已导出的 RuntimeTool.assessmentResult、ResultAssessmentDefinition、DomainContextProvider.project 和 DomainContextProjection。无第二套进度表。新增字段均可选。

```ts
import type { ResultAssessmentDefinition, DomainContextProjection } from "@zhujun/agentloop"

const discovery: ResultAssessmentDefinition = {
  kind: "context",
  decisionUses: [{ id: "x", targetId: "answer" }, { id: "y", targetId: "answer" }]
}

// 由受信工具适配器根据正式采用的输入生成。只传入实际绑定的原件。
function adopted(page: { resultId: string, version: string }, useId: string): ResultAssessmentDefinition {
  return {
    kind: "result",
    selections: [
      { role: "value", pointer: "/value" },
      { role: "scope", pointer: "/period" },
      { role: "scope", pointer: "/unit" }
    ],
    replaces: [{ ...page, useId }]
  }
}

const mapping: Pick<DomainContextProjection,
  "coveredResultSourceIds" | "coveredResultPointers" | "replacedContextSourceIds"> = {
  coveredResultSourceIds: ["x.value", "x.period", "x.unit", "y.value", "y.period", "y.unit"],
  coveredResultPointers: {
    "x.value": "/x/value", "x.period": "/x/period", "x.unit": "/x/unit",
    "y.value": "/y/value", "y.period": "/y/period", "y.unit": "/y/unit"
  },
  replacedContextSourceIds: ["page"]
}
```

1. 原件的用途 ID 在该 Result 内唯一，targetId 属于当前已准入 Step。多项输出可以属于一个会话目标。用途和替代数组各 1 至 128 项。版本是原件 payload.sha256 的 64 位小写十六进制。替代只认直接引用。不能只按分支名或工具名关联。
2. 投影从 committedToolEvidence 与受信领域记录重建。上例 page 是 sources 中的局部 id，kind 为 result_body，precision 为 provenance，selection 指向原件真实字段。六项输出各为 exact，selection 分别为 /value、/period、/unit。sourceId 是各自正式 Result ID，version 是各自摘要，scope 为 JSON.stringify({runId,intentId})。外层 scope 带当前 canonicalRevision、planId、planVersion、stepId。content 包含最终的 x、y 原值。缺项放入 needs，不提议移交。完整可运行示例见 [测试](../packages/agentloop/tests/context-decision-uses.test.ts)。
3. 在所有裁剪、包装之后核对指针。可以用 project 的第二参数提供当前领域版本的 isCurrent 检查，即使未设置 modelToolFilter。装配重试、checkpoint 和支持请求保护的适配器发送前会复核。宿主需要负责外部版本信号。无信号时只能依据当前正式版本与当轮投影验证。
4. 无声明沿用已有物化、受控读回和容量策略。错误声明、失效引用或不可核验的作用域不启用新替代。当前精确路径要求非根 JSON Pointer，不能覆盖整根选择或跨 JSON 字符串的编码选择，相关原件保守保留。旧的仅部分行声明可能因此增加输入。无可行边界仍明确失败。
5. 使用 RunService 时内核提供正式读回。直接使用 runAgentLoop 时 verifyDomainResultRead 接受 resultId、version、toolCallId、可选 actionId 和 selections，返回 Promise<boolean | ResultAssessmentDefinition>。空 selections 用于核查潜在竞争绑定。只有可信仓库返回的生产者声明能证明用途替代，布尔值只能支持原精确读取校验。缺少正式声明的旧记录不会补造关系。旧版严格校验器可能拒读带新元数据的记录，需先同步升级所有读写方，不能假定旧包能回滚续跑新记录。

### data-agent 仍需做的工作

- [生产者](../../data-agent/src/mcp/semantic-retrieval/service.ts#L1596) 为查询选择 dataset、result_scope、dataset_complete 和 domain_outcome。现有 [投影](../../data-agent/src/domain-context-view.ts#L653) 的 rows 子路径不能覆盖这些父级和并列项。按真实用途提供完整选值、已采用口径、期间、单位、限定和来源。无法装下就保留并支持精确读取。
- 概览目前也是 result，选择 tables、scenario_id、coverage。不能为缩短请求擅改为 context。发现和准备仅在可穷举用途时登记 decisionUses。由真实执行绑定回指各版本原件。保留准备的 unknown/blocked，未决错误和未选候选仍可检查。
- [应用包装](../../data-agent/src/application-context.ts#L46) 当前只转发精确 ID 和指针。需在当前 owner、场景、版本和活跃 Step 验证后转发 replacedContextSourceIds，并保证 hostPolicy 合并后映射仍成立。仅打开旧开关无法获得过程替代。宿主仍可独立改善分支续用。

## 预算与定稿

[agent-loop](../packages/agentloop/src/runtime/agent-loop.ts#L2016) 复用 canRequestConversationCandidate。要求普通 Execution 已提供候选入口、当前会话目标可评估、所有目标都有可核验用途见证，且全部已声明用途、后继值和实际退出均核对通过。未解决失败预算、待恢复或澄清、当前冲突、缺失输入、文件交付或显式全目录需求会阻止精简。预算不足没有决定正文可否退出或业务是否完成的权力。

正常组装超过容量时，[装配器](../packages/agentloop/src/runtime/context-assembler.ts#L314) 至多尝试一次收敛当前可见工具。保留已用方法含失败调用、明确要求、证据生产者、必要读回、澄清、时间、Skill 和交付控制。按新目录重建策略和绑定，再核验投影、权限及预算。没有新增固定模型轮次，没有缩小输出预留和安全余量。若重装时证据改变，拒绝使用过期的精简请求。下一轮从当时准入集合重建。此路径不代替补证、重新选证、原有恢复或正式候选评审。

context.assembled 的 decisionWorkingSet.transport 分开统计 domainTransferred、contextReplaced、splitMembers、retainedMembers 和原生/物化字符数。domainDecisions 最多 32 项，按调用 ID 的 SHA-256 对照，提供原因与适用的用途数，超出部分计数。常见原因有 unbound_use、conflicting_replacements、successor_not_covered、uncovered_selection、producer_selection_missing、unreadable_result。context.candidate_reassembled 记录重装前估算、可用上限和工具数，最终成本看实际完成请求。

## 离线复验

### 改前快照与当前装配器

同一组合成文献比较事件，包含一个双用途页、一个仍需比较的同批成员、两次 unknown 准备和两份完整结果。用相同的受信读取桩和投影做组件对照。漏单位组从投影正文和覆盖列表删除第一份结果的单位，保留来源声明。字节数按 JSON.stringify(messages) 与 Runtime content 分别计量。这里只测装配器，不代表生产宿主已支持新字段。

|投影|版本|历史 B|Runtime B|精确移交|原生保留|
|---|---|---:|---:|---|---|
|完整|改前|46825|13066|两份|页、同批成员、两次准备|
|完整|当前|12158|14508|两份|同批成员|
|缺单位|改前|46825|12921|两份，第一份误判|页、同批成员、两次准备|
|缺单位|当前|46725|12653|仅第二份|页、同批成员、第一次准备、第一份完整原文|

当前源码的 Chat 和 Responses 适配器用 mock fetch 截获最终请求。对照为同事件无移交声明，Chat 66061 → 31571 B，Responses 66024 → 31615 B。工具定义相同，剩余原生调用与结果按序匹配，含全部精确事实和定位，事件未修改。一次发送体 SHA-256 分别为 `fcab9733ddb57cc019fb4fc110b10292c1ab85f76e0b477ef2ed2dcdb821612d` 与 `164ef01640e0970277103e57fb62be7f438039e5da0fbace55a6574b77307872`。重跑时 Result UUID 会改变指纹。另测需要 reasoning 续接、错序、读回失效、MCP 仅原文含第二项、改选、冲突、错误版本、撤权和重装中失效。

### RunService 合成压力测试

本地 SQLite 文献目录，纯读混合批次，三次独立聚合各返回一行，四次准备含一次 after_correction 失败和修正。模拟执行器从本轮精确投影读出三项提交候选。独立应用检查读正式 Result 集，核对三份值、期间、单位及答案。用新数据库连接核对原始页、历史读回、错误 owner 拒绝、Step 发布、Run 发布及输入链，目标 accepted，run.completed 一次，失败报告零次。

|执行轮|已取得输出|工具数|Schema B|Runtime B|消息 B|原生正文字符|精确移交 / 用途退出|压力估算|
|---|---:|---:|---:|---:|---:|---:|---:|---:|
|1|0|16|21911|24060|136|0|0 / 0|55469|
|2|0|16|21911|27671|23634|18711|0 / 0|55469|
|3|0|16|21911|28139|36251|28395|0 / 0|55469|
|4|1|16|21911|30474|23634|18711|1 / 1|69469|
|5|1|16|21911|36370|23634|18711|1 / 1|69469|
|6|1|16|21911|36319|36251|28395|1 / 1|69469|
|7|2|16|21911|38638|23634|18711|2 / 2|83469|
|8|2|16|21911|39541|36251|28395|2 / 2|83469|
|9|3|7|7980|41048|12851|9758|3 / 4|101352|

固定系统 11716 B。第 5 轮起还保留 887 字符物化失败回执。末轮一个仍有用途的兄弟未退出。工具目录保留三种已用工具和 read_result、request_human_loop、request_work_transition、submit_step_candidate。

**压力数值是人为注入的容量边界。** 离线适配器按基础 8137、动态 30724、完整/缩小目录 16608/8200、第三份结果后证据 54291 计费。相同的 107520 上限内，109760 触发重装，101352 可发送。未声明、没有可确认修复进展、领域版本失效三组均已执行三次查询，仍因容量被拒，目标 open，无正式候选。测试验证决策路径，不能用差额预测真实 token、缓存或业务成功率。

### 范围与剩余风险

- [新增用例](../packages/agentloop/tests/context-decision-uses.test.ts) 12 项。与工作集、压缩、重开、跨 Run 读回、工具过滤、协议、前缀、候选、文件缺失、恢复和结果发布等共 657 项通过，0 失败，0 跳过。源码类型检查通过。含全部测试的 tsconfig.typecheck.json 仍有 567 条既有错误，改前改后完整日志逐字节一致。未跑整个仓库全量测试。
- [真实 a2ced0f4 回放脚本](../packages/agentloop/scripts/replay-context-lifecycle.mjs) 重新核对 405 个事件、16 份 Result、742748 历史 token。replay 数组与上次 after.json 深相等。末轮未接入 310007 B，反事实精确移交 12 页 83180 B。seq 387 相同操作在派发前被阻止，失败报告历史对照 327457 → 73183 B。反事实宿主使用受信布尔读回桩，与 data-agent 实际接入的两张历史页是不同实验。
- 替代请求要检查同 Step 成功记录中的竞争绑定，增加仓库读取。未测生产数据库延迟、并发负载或模型采纳质量。缺少用途声明、过多必需输入、必须原生续接、没有可缩减目录时仍可能容量失败。范围不包含自动决定业务用途、解决互相矛盾的业务绑定或替代必须文件交付。
- 仅本地源码和离线验证。data-agent 只读，未接入、未替换依赖、未安装、未调用外部模型、未提交、未发布、未操作生产。Desktop 和其他下游未构建或实跑。生产交付改善仍待宿主接入并独立验收。

复验命令在仓库根目录运行，A 指向授权的 a2ced0f4 归档目录。

```sh
K=packages/agentloop
T=$K/tests
node_modules/.bin/tsc --noEmit -p "$K/tsconfig.json"
node --test "$T/context-decision-uses.test.ts"
node --test "$T"/{context-*,current-evidence,cross-run-runtime-result,decision-working-set,work-product-replay,assessment-context-projection,execution-context-policy,phase-input-budget,runtime-context-order,work-transition-wire,history-prefix-contract,prefix-cache-contract,model-tool-filter*,recovery-context-budget,recovery-read-*,recovery-result-handoff,recovery-transcript,result-context-assessment,execution-failure-guard,execution-history-projection,execution-tool-scope,decision-context-lifecycle,domain-context,tool-protocol-chain,tool-output-protocol,assessment-result-set,bound-result-preparation,candidate-*,conversation-candidate-deliveries,runtime-result-contract,stage-context-*,result-read-recovery}.test.ts
node "$K/scripts/replay-context-lifecycle.mjs" "$A"
```
