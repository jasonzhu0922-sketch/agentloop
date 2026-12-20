# search_history：索引定位历史结果与工作区文件

日期：2026-12-16。状态：工具和增量索引已实现，源码及隔离候选验证完成；未安装、重启、部署或发布。真实模型既有成功交付，也有解析修正不收敛的样本，整体业务验收未通过。

接续[历史来源发现记录](history-source-discovery-implementation-results-20261216.md)。目标是让模型先搜索少量候选，再读取相关窗口；不依赖逐页翻阅全部 Run 或逐个打开文件。

## 使用与实际范围

resolver 增加只读控制工具 `search_history`，与既有 `read_conversation_history` 共用请求预算、原生配对和来源核对。典型输入：

```json
{"query":"华东 INV_38","sourceKind":"result","match":"all","limit":8}
```

文件搜索可使用 `sourceKind=file`、`pathPrefix=reports/`、`extension=.json`。还支持 Run 状态、起止 Unix 毫秒和分页。默认要求所有词项匹配，`match=any` 可扩大召回；结果按匹配词项数、记录时间和确定性身份排序，不按最新文件直接决定 source。

每次最多返回 8 个候选、每项至多 320 个 UTF-16 code units 的片段，附来源、时间、固定版本、覆盖情况、合法绑定信息和读取入口。片段明确 `evidence=false`：定位不等于正式证据或完整正文。历史 Result 自动进入当前 Runtime 候选目录，随后仍需模型选择、Runtime 绑定、执行和独立 Assessment；工作区文件只保持当前文件身份，不能提升为历史已发布 Result。

本次是**Unicode 词法全文索引**，支持中文连续字的双字组合、Unicode 兼容归一化、大小写和编号检索；没有向量或语义召回，不保证同义表达、中文时间与数字格式之间自动互换。没有引入外部搜索服务、SQLite FTS、系统 `rg` 或平台专用二进制。

范围为当前所有者、当前会话的已发布 Step/Run Result，以及当前 Runtime 的受管会话工作区。默认最近 8 轮工作集和现有分页入口保留。没有扩大到其他会话、其他所有者、外部可见目录、Skill 私有目录或原始 Tool Result。文件索引按 Runtime 身份和实际工作区根分区；旧宿主缺少 Runtime 身份时加主机维度，避免不同宿主的同名相对路径相互覆盖。

多 Round 场景中，搜索可定位早期 Plan 的已发布 Step。普通工作集只展示最新 Plan 时，会再次从正式仓库取得该结果并生成候选卡，不会因为目录遗漏而丢掉真实命中。生产者定位提示只缩小仓库读取范围，不增加权限；旧 Repository 调用方式继续有效。

## 索引、旧数据与容量

新增两个派生表：`history_search_documents` 保存有界来源元数据和版本指纹；`history_search_postings` 保存词项哈希、来源身份及首次命中位置。正文仍归原仓库或文件拥有，索引不保存完整正文，不成为证据、授权或第二套 Run 状态。命中位置直接存于倒排项，遍历来源目录时不加载全部词项位置。

索引在查询或宿主 `prepare()` 时增量核对。未变化的 Result／文件复用索引；新发布或变化的来源补建，删除和失去权限的来源不再作为有效命中。没有在每次发布或文件写入事务中加入同步全文扫描，也没有新增常驻后台服务。

为了让大量旧历史的预建不消耗模型回合，导出宿主 API：

```ts
const search = new RuntimeHistorySearch(database, ownerId, conversationId, conversationWorkspaceRoot, runtimeId);
const progress = await search.prepare({ sourceKind: "result", maxPasses: 100, timeBudgetMs: 15000 });
// 若 needsContinuation 为 true，由宿主继续预建；不创建虚构 Run，不调用模型。
```

自动查询每轮最多补建 48 个 Run 和 48 个文件。首次没有索引的长历史可能需要继续补建，覆盖未完成不能解释为不存在。大档案应由宿主先调用 `prepare()`；没有接入自动启动预热或周期任务。现有 12 项历史控制预算保持，超大冷档案不能保证在一个意图解析中完成全部补建。

索引明确报告这些边界：每个正文最多处理前 200,000 个 UTF-16 code units，最多保留 1,024 个不同正文词项；超出记为 partial。文本文件上限 1 MB；二进制、超大文件仅检索名称。隐藏项、符号链接、依赖和系统目录不进入正文索引；目录遍历上限 10,000 项，失败和截断保持可见。PDF/DOCX 等本轮没有正文抽取，不能宣称文件内容已全部搜索。

暖查询仍枚举 Run/Plan 元数据和文件目录元数据，不是与历史规模无关的恒定开销；百万级历史、持续索引和长期 CPU/存储容量未验证。查询结果页少不等于索引服务没有维护成本。

## 权限与统一上下文

- 命中返回前重新检查实际消费者、会话和 canonical published Result／当前文件版本；索引陈旧不恢复权限。
- 下一模型请求前也重新核对搜索片段，未请求精确正文仍要复核。已呈现片段的旧版本不会因再次搜索而被新版本覆盖掉守卫。
- 精确 Result 窗口复用 `read_conversation_history`；文本文件增加 `view=file`，只能使用刚签发的文件候选和固定版本。部分窗口、summary 与完整来源分开。
- 文件路径使用受管相对路径与既有 `ComputerExecutor`，拒绝越界、绝对路径和父目录穿越。没有命令执行或原工具重放。
- 工作区命中的路径、版本及覆盖以可选 `workspaceSourceCandidates` 传给 Planner；历史 Results 继续走原有正式输入绑定。没有把搜索命中自动标为已读、已采用或已完成。
- 诊断事件只记录计数、覆盖和既有请求身份，不记录查询正文、片段、凭据或私有推理。没有新增正文释放策略或改变默认 Prompt 布局。

## 跨系统与应用兼容性

索引通过现有 `RuntimeRecords` 与纯记录事务写入，SQLite、PostgreSQL、TiDB 和原生 Redis 复用同一检索实现。关系库只使用普通表、键和索引；TiDB 使用有界标识列及 LONGTEXT 元数据。Redis 不加载 SQLite，词项数受限以保持既有原子事务容量。

嵌入式数据库创建时安装新表；Multi Runtime 追加 `runtime/0018_history_search`，不重写旧迁移 checksum。旧宿主没有索引表时明确返回 `history_search_migration_required`，原分页能力仍存在，不静默把迁移缺口当作无历史。旧数据可重建索引；没有修改原始 Result、配置、事件、输入绑定或授权语义。

本轮工作区还有并发的 goal-execution 改动。独立补丁排除了相应 contracts、RunService 和导出修改；未回滚、提交或安装这些工作。[本轮补丁](../verification/history-search-20261216/source-changes.patch)只读反向检查通过；[源码/候选身份](../verification/history-search-20261216/final-manifest.json)保留筛选边界和原始快照。构建时曾遇到其他改动的短暂类型错误，待其完成后重跑，最终候选构建和消费方检查通过。

| 实际验证 | 结果与边界 |
| --- | --- |
| 新旧历史发现、搜索、实际读取和交付、输入边界 | 99/99，包括中文/编号、旧窗口外命中、深正文片段、文件变化/删除、撤权、旧片段版本、早期 Round、Runtime 文件隔离和旧缺表宿主 |
| 实际 SDK/HTTP | Chat Completions / Responses × 两种前缀布局；新工具 schema、命中片段、原生调用配对、合法候选和高优先级尾部通过 |
| 上下文与前缀基础集合 | 67/67 |
| SQLite / 原生 Redis 完整存储消费及 TiDB 事件分配 | 60/60；含重开、HIL、迁移导入、删除清理和事务边界 |
| Multi Runtime 真实版本迁移入口 | 1/1；旧 Run、旧 checksum 保留，追加索引表，重复运行幂等 |
| v1 Run 在 v2 宿主恢复 | 1/1 |
| Desktop / Local Runtime / Multi Runtime / data-agent | 四项候选类型检查通过；data-agent 上下文消费 32/32 |
| 宿主消费集合 | 80/82；仍有既存的 Desktop/Multi 展示快照差异及 Local Runtime 固定调用次数预期失败，与上一轮相同 |

`storage-postgres.test.ts` 在导入阶段因已有 `TIDB_IDENTITY_SCHEMA_SQL` 缺失而失败，改动前快照也复现；该文件没有形成本轮 SQL 业务验证。PostgreSQL/TiDB 本轮仅验证 DDL 形状、接口与类型，没有连接实际服务器。macOS 本机执行通过；Linux/Windows 未做实机验收。未完成已安装 Desktop、云端部署或真实 data-agent 数据库业务流程。不能宣称整体跨系统业务兼容验收通过。

详见 [checks.json](../verification/history-search-20261216/checks.json)。

## 定位成本与真实模型

500 个合成 SQLite 历史 Result 的测量中，宿主预建读取 500 个 Result；后续暖查询只读取 1 个匹配 Result，返回 130 字符片段并命中最旧记录。最终记录约 365 ms 预建、11 ms 暖查询，仅是一台机器的内存 SQLite 样本，不是生产延迟承诺，也不是模型 Token 或总体成本收益证明。[测量及计数](../verification/history-search-20261216/benchmark.json)。

真实模型使用现有 `deepseek-v4-flash` 配置、隔离 SQLite 和合成历史，新 Run 使用 `planDraft/v2`、`result-context-v1`。11 个历史 Run 中目标位于初始 8 轮之外，两个快照摘要相同、正文主体和期间不同。旧历史由显式测试 Planner/Assessor 发布；跟进解析、规划、执行、模型 Assessment 和最终 JSON 发布使用真实模型。

| 样本 | 结果 |
| --- | --- |
| live-1 | 4 次调用，搜索返回正常；解析关系及修正未收敛，停在重试确认，未完成 |
| live-2 / live-final | 各 9 次调用，completed，无拒绝；正确来源、同版本正文提供、独立 Assessment、唯一 JSON 登记与 0/false/null 读回通过 |
| live-final-2 | 12 次调用后交付成功；有范围解释和 candidate 控制字段修正，首次决策不全正确 |
| live-index-final | 9 次调用，completed，无拒绝；最终倒排位置结构下完整交付通过 |
| live-acceptance | 最后一次完整复验 5 次调用，搜索仍正常，但历史复用关系／范围变化连续修正未收敛，未进入交付；不标为完成 |

成功样本证据：[报告](../verification/history-search-20261216/live-index-final/summary.json)、[登记后读回的 JSON](../verification/history-search-20261216/live-index-final/delivered-snapshot.json)。最后失败证据：[live-acceptance](../verification/history-search-20261216/live-acceptance/summary.json)。这些是不同候选演进与实模波动的样本，不能合并成总体成功率。

搜索工具、来源完整性和实际消费已得到定向验证；resolver 的历史复用关系、范围解释和 repair 收敛仍是独立问题。没有为使实模报告通过而放宽这些契约，最终端到端业务验收仍未通过。本轮不安装、重启或发布。
