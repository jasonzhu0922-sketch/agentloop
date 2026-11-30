# 文件身份、恢复证据与宿主能力接口

日期：2026-11-29，Asia/Shanghai。针对 Run `9f15bb4f-f7fe-4f67-b4ce-c237a2296658`。本次交付为内核源码、受控测试与本地包，未修改 data-agent、运行配置、已安装服务或 Desktop，未推送、发布。

## 文件读取契约

`computer_read_file({path, expectedSha256?, select?})` 的根 `sha256` 始终为完整文件原始字节 SHA-256，`bytes` 为该物理版本的总字节数。文本窗口不会改变这两个字段的含义。

- `select:{kind:"metadata"}`：仅观察物理文件，无文本解码，适合 PNG 等二进制文件。
- `select:{kind:"characters",characterOffset:0,characterCount:12000}`：UTF-8 字符窗口。`contentLocation.sha256/bytes` 指完整物理文件；`windowSha256` 只摘要返回的 UTF-8 窗口。`revisionId` 与其他文本读取相同，可用于后续 patch。
- `select:{kind:"lines",startLine:1,lineCount:200}`：按行读取；根物理摘要不包含行号、窗口或续读提示。
- `select:{kind:"json",queries:[{pointer:"/rows",itemOffset:0,itemCount:50}]}`：JSON 结构化窗口；根摘要仍指完整原始文件。
- 不传 select：兼容文本读取。旧窗口参数仍可执行，广告 schema 使用 select。
- `expectedSha256` 在所有模式中固定物理版本。读取前、实际读取流、读取后摘要必须一致；变化时重试一次，再返回冲突，不返回混合身份。
- 非法 UTF-8 输入返回 `contentEncoding:"binary"`、空 `content`、准确 `diagnostic` 和真实根身份；不生成伪文本或下一字符窗口。可用 metadata 观察，按能力调用 `verify_artifact_acceptance`。这证明文件被观察，**不证明图片内容/语义合格**。
- `readContentReference()` 根身份与 `contentLocation` 一致；文本窗口单独使用 `windowSha256`。批量文件读取亦将物理 `sha256` 和返回文本 `contentSha256` 分开。

旧缺陷包的 `contentReferenceRead/v1` 若没有根 `bytes`，其根摘要不能作为物理身份。reducer 保留原始操作及 contentRef 作为审计，但不据此建立或替换文件版本；只有旧字符读取且无其他观察时，必须重新 metadata 观察。不能把嵌套 bytes 搬到旧错误摘要旁边放行。

## 恢复与正式 Result

新恢复 leaf 从同 Run、同 workspace、已准入的恢复来源步骤中选择：与其 artifact target 对应的生产观察、同路径历史检查/后续变化、显式输入 Result 对应的操作，以及 computationReceipt 中的来源文件观察。不承接全部 retired 状态，不继承模型的用途/完成结论。

`workProductOrigin` 记录原 producing step、持久事件 seq 和原观察序列；原始事件不修改。`recovery.work_products_carried` 记录所选事件、必要调用交换和证据；`recovery.work_product_observed` 记录恢复启动时重新检查磁盘的身份或删除。重开后从相同事件重建，再检查当前磁盘；不另建状态数据库。工具证据重建保留 `runtime.evidence_facts_committed` 的 `admittedEvidenceKinds`。

同哈希/大小且未观察到新 incarnation 时，旧物理检查仍可适用；修改、删除或重新生成版本会使旧检查/绑定失效。恢复前先核对当前身份并同步 canonical 绑定，不等下一次工具调用才撤销陈旧绑定。`bind_delivery_target` 执行前也核对实际文件，防止 stale observed handle 绑定新字节。

恢复修订会把同恢复范围、同目标的已存在 producing Result 加入 `inputResultRefs`，再交 admission 与 Plan revision Assessment；模型仍需通过现有 `read_result({resultId})` 正式消费。可访问 Result、文件存在、检查通过与当前目标已接受是四件不同的事。恢复本身不自动接受目标，仍须当前步骤 Assessment 与 Terminal Committer。

## 正式宿主能力目录

公开接口：

```ts
import type { RuntimeToolCapability } from '@zhujun/agentloop';
const catalog: RuntimeToolCapability[] = runService.toolCatalog();
// {name, dangerous, description, scope, availability}
```

`toolCatalog()` 现在包含注册工具及 Kernel 动态绑定工具。动态项固定为：

```json
{
  "name": "bind_delivery_target",
  "dangerous": false,
  "scope": "step",
  "availability": "admitted_artifact_targets"
}
```

还导出只读 `DELIVERY_BINDING_CAPABILITY` 描述符。目录用于发现、展示和配置，不提供可执行实例或授权。Kernel 只为有准入 artifact target 的 leaf 创建实例；actor/run/plan/step、目标准入、当前观察版本、格式、完整文件集以及实际磁盘身份检查仍执行。宿主 `ToolExecutionPlugin` 原样执行，动态注入通过 `ToolRegistry.withTools()` 保留插件。未知工具仍由注册表/宿主 fail closed。

宿主应每次升级重新读取目录，并用目录驱动管理界面和持久化开关，不维护内核动态工具硬编码列表。执行插件应精确匹配已知且启用的能力名；不要因 `dangerous:false` 或目录存在而放行。

### 旧配置迁移与显式禁用

旧 `enabledTools` 白名单中缺项有两种含义，必须分开：

1. 旧目录从未出现这个工具：无法证明用户曾禁用它。迁移为“新发现、待配置”的能力，按宿主升级策略展示并等待启用，或按已有明确升级授权迁移；**内核不替宿主默认启用**。
2. 用户显式禁用：持久保存禁用状态，升级或目录刷新不能覆盖。

建议宿主持久化 `catalogSeenNames`/配置 schema 版本和显式 enabled/disabled 状态。执行逻辑可以是 `known && state === enabled`，新发现缺项继续拒绝。旧数组无法可靠反推禁用意图时，不擅自放行。本轮未改变任何 data-agent 设置，现有宿主在适配并启用前仍可能拒绝绑定工具。

## 收敛边界

- 历史操作失败继续保留；计算已恢复、文件已生成、物理检查通过和剩余来源缺口分别表达。
- 已检查产物仍缺其他必需证据时，在同一证据前提下第 3 轮提示、第 5 轮交 Assessment；不通过重复图片检查填补 source_summary。其他证据要求仍阻塞，不增加领域规则。
- 无进展候选根据当前状态列出已生成/检查状态、pending computation、缺失证据与未绑定目标，不再固定声称“产物未完成”。Assessment 仍决定语义是否满足。
- 同一 prepare 拒绝比较剥离 `_agentloopContext` 后的实际工具参数，键序无关。模型改写进度文字不能制造新调用。连续三轮同参数同诊断沿既有本地纠错耗尽/Recovery 路径处理，并保留具体缺少的前提。Runtime 自动验收也有独立三次 prepare 拒绝上限。

## 消费端后续工作

data-agent 需要接入新目录、区分新发现与显式禁用，并完成绑定工具开关迁移；修正固定 Planner 无条件 source_summary 的应用策略；复用前轮时通过正式 Result 绑定和 read_result 消费来源。内核没有删除这些要求、硬编码 data-analysis/饼图、绕过插件/身份检查或强制成功。

本轮已有 dirty source 的通用验收实现采用 `kernel.file` 物理检查；新测试的 accepted 不等于视觉质量审查。真实 Run #549 原始图片检查继续保留其原声明的具体范围。包内当前能力应以 verifierCapabilities/evaluation contract 为准。

验证、基线差异、包哈希与来源见 `packages/agentloop/verification/run-9f15bb4f-fix/REPORT.md` 和 `provenance.json`。不以受控回放或测试通过声称真实模型 Run/消费端服务已恢复。
