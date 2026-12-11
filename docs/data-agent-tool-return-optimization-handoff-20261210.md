# 给 Data Agent 的实施指令：工具返回信息优化

日期：2026-12-10。执行仓库：`/Users/zhujun/coding/data-agent`。

请直接分析代码、实施改造并验证，交付可审查的代码和结果。本任务是**全部 Data Agent 工具返回的生产端优化**，不限于失败回执。下面的失败案例只是已确认的入口与回归样本，不能把方案做成该错误、问题、表或指标的特判。

## 1. 目标与范围

在遵守现有 MCP、AgentLoop 内核适配、权限、观察身份和证据协议的前提下，使工具从第一次返回开始就提供**当前用途需要的精确结果、状态、限制和必要续行信息**，减少重复包装、回显、目录及全工作集展开。

覆盖场景概览、语义发现、查询准备、值探查、实体候选及消歧、SQL/结构化查询执行、结果读取、计算、导出及其失败分支。先从实际注册表清点当前启用工具，确认其他 Data Agent 自有工具是否有同类问题，一并纳入清单；不要只检查一个公共 formatter 或只有错误状态的工具。

重点是精确、完整适用和清晰，不是统一裁成某个长度。必要字段、结果值、含义、单位、粒度、范围、版本、授权和未决事项必须保住。当前约束、当前结果和具体修改点直接可见，避免为了省字符而要求每次额外读取或多层查找。

本任务不改变内核历史释放、Plan 准入、repair 决策、默认 Prompt 布局或业务语义；不升级内核、不改内核通用工具协议来迁就应用。完整审计和事实仍由原拥有者保存，不建立第二套事实库。已有历史正文什么时候退出属于后续任务。

## 2. 先确认真实生产与消费链

先读仓库 `AGENTS.md`、相关局部约定并检查 dirty worktree，保护其他任务改动。沿实际调用路径核对：

```text
领域操作原始结果
  → 完整证据/审计保存
  → Python CLI 或服务返回
  → Data Agent MCP 回执构造
  → 内核工具结果存储、toolOutput/toolReceipt、observation/Result 适配
  → 模型实际工具消息或 Runtime 投影
  → 后续工具参数、独立评估、答案与文件交付
```

已确认的入口，行号只用于定位，实施前以当前源码为准：

- `skills/data-analysis/scripts/data_client.py`：`save_result`、通用 receipt、工作集与 read_contract 构造、错误分支。
- `skills/data-analysis/scripts/data_access.py`：操作结果、错误诊断、保存前的完整领域事实。
- `skills/data-analysis/scripts/query_constraints.py`：诊断生产者。完整诊断应保存，不能为了短回执削弱校验。
- `src/mcp/semantic-retrieval/receipts.ts`：`textResult`、`errorResult`、`contextReceipt`、`executionReceipt`、artifact 读取导航。
- `src/mcp/semantic-retrieval/service.ts`：各工具返回、准备身份、结果 handle、调用与状态处理。
- `src/mcp/semantic-retrieval/tool-definitions.ts`：工具目录、输入 schema 和返回用途描述。
- `src/mcp/semantic-retrieval/contracts.ts`、`evidence.ts`：选项、handle、观察适配、领域证据映射与精确 pointer。
- CLI/HTTP、Skill 脚本、MCP、Run 恢复和交付的实际调用方；核对哪些字段由代码消费，哪些直接进入模型。

原始结果、审计文件、内部服务返回与模型回执可以不同，但必须从同一正式来源确定性派生。确定清晰的构造边界，避免 Python 和 TypeScript 各自维护独立事实或同一领域选择规则；MCP 如只转译协议，不能再次把完整原对象展开进精简回执。

## 3. 逐工具产出契约清单

列出每个工具的成功、失败、部分完成、未知结果分支；按字段记录来源、消费方、必要性、精度/范围、是否重复、保留或移出决定，以及详细读取入口。不得仅按字段长度决定去留。

| 工具/阶段 | 默认应直接提供的内容 | 重点排查的重复或过量内容 |
|---|---|---|
| `get_scenario_overview` | 场景、当前授权范围、本页表身份、用于选择的语义、分页与总量边界 | 全部字段、未请求统计、重复说明、全量目录回显 |
| `discover_semantics` | 候选身份、定义与适用范围、歧义/缺口、可选择性、各角色覆盖与分页 | 多层相同定义、包装别名、同问句与来源说明反复复制；不能把候选变成已采用事实 |
| `prepare_query_context` | 可执行身份、已采用定义、精确绑定及约束、必要字段/关系/方言/参数契约、仍需判断事项 | 发现候选全集再拷贝、完整工作集、重复 schema、过程包装；所需约束不能只剩历史引用 |
| `probe_values` | 被查来源/字段/过滤范围、精确值及类型、观察身份与时间/完整性限制、续行 | 无关定义、全上下文、没有新增观察却重复发布的旧正文；样本值不得当成完整枚举 |
| `lookup_entity_candidates` / `resolve_entity` | 真实候选、歧义、局部选择范围、选定实体/绑定身份与版本、必要后续参数 | 全语义目录、重复 query context；不能悄悄自动选择或扩展组织范围 |
| `execute_sql` / `execute_query_spec` 成功 | 当前结果身份与来源范围、精确可用小结果、已执行 scope、完整性、必要口径限制及合法后续动作 | dataset/result_preview/observation 中重复的行、重复 columns、长 SQL 回显、完整 plan/working_set/审计目录 |
| 查询/准备等失败 | 真实操作状态与执行状态、具体错误位置/期望/实际差异、修复方式和限制、继续所需身份 | 整份旧输入、规范化 SQL 和参数再次展开、通用工作集、多个路径和完整读取说明；错误类型不能丢 |
| `inspect_results` | 同一 handle、当前 selection 的精确行/列、offset/returned/total/next、顺序与完整性、复用/导出边界 | 再复制完整数据集、在不同载体重复同一窗口、将完整来源和本页完整混淆 |
| `compute_result` | 操作与输入身份、计算范围/粒度、精确输出、未处理行/缺失值和适用限制、派生 lineage | 输入数据全集回显、重复派生结果、无关查询过程；数值计算不能自动证明业务可加性 |
| `export_result` | 完整行集的导出身份、文件/格式/版本、必要完整性和登记交付状态 | 全部导出内容回显、重复结果预览、历史执行与工作集；生成文件不等于正式交付 |

跨工具重复事实不一律删除。例如后续准备仍需采用定义，就应直接给精确采用内容，不能强迫模型回翻发现结果。减少不必要重复与保障当前工具的最小完整契约同时成立。

## 4. 实施原则

### 4.1 明确构造模型回执，避免透传完整对象

对已确认的操作和返回版本，用类型化函数构造明确字段集合，依据各阶段契约选择结果。尤其检查 `...source`、`...result`、`...receipt` 是否把完整内部对象、通用元数据再次带回模型。

白名单只是构造方式，不能成为静默遗漏新诊断的借口。未知类型、无法解释的诊断或新增关键字段，要保守保留原回执并记录未优化原因，或先支持其正式契约；不能套一个通用短错误隐藏内容。没有可信结果时继续 unknown，不补造成功。

### 4.2 详细事实完整保存，模型收到最小完整结果

- 审计保存必须先于发布精简回执；保存失败不得谎称详细证据已可恢复。
- 精确保留 0、false、NULL、缺失的区别、字段类型、列行对应、排序、单位、粒度和范围。不做字符串截断或推断式摘要。
- 可内联的必要小结果直接给一次；大结果给精确范围及可执行读取/导出入口。不得把“全部内容完整”与“本次必要结果完整”混成同一布尔。
- 长详情缺失时明确未内联的具体范围。引用不等于模型已取得正文，不能让独立评估以引用认定精确证据已满足。
- 全局工作集由正式状态拥有者维护；工具返回本操作身份、必要状态及真实增量，不每次重发全局状态或进度叙述。

### 4.3 诊断要可执行，不能只剩错误码

失败回执精简后仍要回答：哪一步、哪个作用域、什么错误、期望/实际差异、是否开始执行、可以怎样修正、必须保留哪些条件/覆盖、是否允许重试或需要读取。

单表缺过滤例子可把完整 compiler SQL 展开留在审计，但子查询、JOIN、自连接、多源、条件公式等场景必须保留足以区分作用域的精确定位。无法唯一定位就提供必要窗口或详细读取，不可一概只给表名和字段名。未被读取过的新动态约束直接返回，不能假定所有约束已在历史中。

修复时原 SQL/params 已在调用消息中，一般不再整份回显；但详细原调用继续保留在原记录供独立评估及恢复。这里减少的是工具新生产的重复输出，不删除已有 assistant 调用或改变原生配对。

### 4.4 导航简明且可执行

使用少量一致的 artifact/Result 定位表达，避免多个完整路径、全字段目录和每轮相同读取教程。优先复用现有读取工具与契约，不为精简另建工具或引用系统。

必须明确区分原文件 JSON 根与 Runtime Result envelope：例如文件 `/error/diagnostic/...` 和 Runtime `/raw/structuredContent/...` 不可互换。详情移到文件后，不能继续宣称 Result 内旧 pointer 仍有完整值。

任何 next_read 必须包含调用所需的真实参数、版本校验以及 selection，复制后可执行；不假定模型能推导文件路径或哈希。必要时提供最短有效选择，而非只剩“详情见附件”。新路径必须覆盖 Run/conversation/owner 授权、历史重开、retention、版本不匹配与不可读情形。不能通过重放原 SQL 或计算补取旧结果。

## 5. 内核和 MCP 契约是验收约束

- 保持 MCP 返回结构、`isError`、合法 toolOutput、operation status、continuation 与实际可调用动作一致。`isError=false`/调用完成不能代表操作成功，失败也不能附成功证据。
- toolReceipt、ResultRef、事件、原生调用与结果配对、重试/副作用状态由内核拥有；应用不能伪造、移除必需字段或重新解释状态。`execution_state=not_started` 不把内核 unknown 或 unsafe 自动改为安全可重放。
- MCP structuredContent 与 text 兼容表示如由协议或消费方要求，继续一致提供；让已有内核投影处理 transport 别名。不得为了模型字符数使其他 MCP 客户端读到不同事实。
- 检查 observation adapter 的 selectors、scope/version/completeness/caveats、queryEvidenceResult 以及成功结果内核认可条件。字段移动同步修改应用适配器及回归，不能因无法适配就把原 verified 证据静默变成 unknown。
- 相同 selection、来源版本及内容的重复读取应保持观察语义；不同页、不同范围不能被错误合并。工具输出变短不更改底层 dataset 身份、来源版本或业务范围；确因回执格式变化影响 payload hash/recipe 时按现有版本规则处理，不伪装前后完全等同。
- 保持原证据范围与独立评估、结果复用、导出及正式文件登记/交付契约。精简不能造成重查、重复 inspect、漏交付或把预览当完整交付。
- 核对最终供应商请求，不只看构造对象。不得把删掉的正文又塞回 system、Skill、工具 description、摘要、Runtime 或“优化说明”。固定规则/Skill/工具目录没有实际变化时，不把动态回执插到稳定前缀之前；保持 Runtime 高优先级尾部、预算与实际编码一致。

## 6. 兼容与实施顺序

先列出字段的程序消费方及旧数据依赖，再决定删除、迁移或保留。CLI、HTTP 和 MCP 允许拥有不同传输表达，但共享同一事实和投影规则。旧回执/已有 Run 继续可读取；必需的导航字段改名或迁移须有版本识别和真实消费方适配，不能把两个完整版本同时发给模型当兼容方案。

复用现有版本/能力或宿主选项；如需新标识，保持最小且显式，不泄漏为供应商参数。未知旧生产者采用已支持的完整旧路径。新旧输出均保留原操作、授权、审计及读取语义。不得只改测试以取消既有契约：把“完整 error 相等”的旧断言转为“完整审计仍相等、内联诊断覆盖当前必要项、被移出详情可精确读回”的真实合同测试，并保留旧格式覆盖。

建议分批完成：

1. 清点全部工具、公共包装及真实调用方，保存优化前基线。
2. 先消除同结果多重展开、通用导航/工作集透传，落实统一生产边界。
3. 按工具用途优化成功、失败、部分完成和未知分支；成功路径与失败路径都纳入首期交付。对不能安全优化的具体分支保留兼容路径并写清原因。
4. 完成应用适配、读取与正式证据回归；最后做真实模型和应用链路对照。

这些是实施顺序，不要求新建多个事实模型、层层 formatter 或复杂配置平台。

## 7. 回归与实际验证

先阅读实际测试入口；以下为已存在的相关入口，按改动范围补充，不要求无差别运行所有无关测试：

- Python：`test_data_access.py`、`test_decision_path.py`、`test_query_constraints.py`、`test_query_scope.py`、`test_query_simplification.py`、`test_query_execution.py`、实体选择/计算/导出相关测试。
- MCP/消费链：`tests/semantic-retrieval-mcp.test.ts`、`mcp-current-producer.test.ts`、`mcp-result-navigation.test.ts`、`mcp-contract-progress.test.ts`、`mcp-result-lifecycle.test.ts`、`mcp-tool-output-protocol.test.ts`。
- 实际相关入口：`tests/query-observation-integration.test.ts`、`query-result-navigation.test.ts`、`json-file-read.test.ts`、`typed-computation-actions.test.ts`、`artifact-handoff.test.ts` 以及 typecheck。

在 Data Agent 根目录可使用现有命令：

```sh
npm run typecheck
node --env-file-if-exists=.env scripts/run-test-suite.mjs node tests/mcp-current-producer.test.ts tests/mcp-result-navigation.test.ts tests/mcp-result-lifecycle.test.ts tests/mcp-tool-output-protocol.test.ts
npm run test:gateway
```

Python 现有 runner 会跑给定目录下 `test_*.py`；需要限定用例时使用项目同一 Python/依赖环境的 unittest 入口，不改全局环境。消费者测试名字需以当前仓库存在文件为准。

至少覆盖：精确数值/0/false/NULL/缺失、空集、分页与完整结果、多个候选和未解歧义、原已采用约束、复杂 SQL 作用域、条件聚合覆盖、修正后再失败、unknown 不盲重试、保存失败、SHA 不匹配、授权拒绝、旧回执/重开、计算 lineage、全量导出和正式交付。

真实模型使用 **DeepSeek 4.1 Flash**，保存实际请求体、工具回执、usage、Run/events 与结果，不记录凭据。模型与目录、输入问题、数据/定义版本、内核及 Prompt 布局保持对照一致。使用隔离验证环境；不要无提示重启正在服务的应用或覆盖用户 Run。

成功链至少包含发现→准备→执行→直接回答、分页/计算→回答、完整结果导出→正式交付；失败链覆盖拒绝→按诊断修正→成功与仍失败、外部故障/结果未知→受控处理。可用原 Run 的只读证据做最初验证，但必须明确“历史检查点模拟”不等于新应用 Run。

统计每个回执的原始/实际发送大小、必要内容覆盖、全请求输入组成；另统计完整 Run 的模型轮次、工具次数、详情读取/重查、输入/输出 Token、usage 覆盖率、最终业务与交付结果。缓存 Token 完整计入窗口。不能只展示一次成功、单个 formatter 变短或最快延迟。

## 8. 已有案例与材料

AgentLoop 仓库下有可读参考，不是既定 API，也不是直接复制到生产的实现：

- `/Users/zhujun/coding/agentloop/docs/sql-repair-context-anatomy-20261210.md`
- `/Users/zhujun/coding/agentloop/verification/sql-repair-context-anatomy-20261210/analysis.json`
- `/Users/zhujun/coding/agentloop/verification/sql-repair-context-anatomy-20261210/producer-model-receipt-candidate.json`
- `/Users/zhujun/coding/agentloop/docs/context-exact-sharing-attention-validation-20261210.md`
- `/Users/zhujun/coding/agentloop/verification/data-agent-context-trace-20261210/fbeb3491-d201-4083-84d3-38eda4323b48/persisted.json`

该失败回执的候选样例从 4,970→1,619 字符，只证明单个业务回执有结构缩减空间，没有通过新协议、模型质量与消费者迁移验收；它仅是失败分支样例，不可照抄为所有工具的统一 schema，也不可将这 67.42% 报成全请求收益。

此前 30 次同 Run 检查点实验保留全部历史：仅共享输入较少，但首次 SQL 的有界预读在虚构并列/NULL 数据上没有完整落实“最新”；当前关键值直接可见组保住完整证据组行为。由此要求所有优化同时检查实际动作、业务限制和最终回答，而不只看字段仍存在。

## 9. 交付要求

交付代码和一份可独立阅读的验证记录，至少包含：

1. 全部工具及返回分支清单；每项已优化/保留及原因，不能用一项失败样例代表全部完成。
2. 实际改动路径、生产边界、每类回执的前后样例和字段取舍，详细事实的拥有者与读取协议。
3. 内核协议、观察/证据适配、CLI/HTTP/MCP、旧配置/历史 Run 和读取/交付的兼容处理。
4. 实际执行的源码测试、typecheck、适配链路、真实模型及应用 Run 结果；缺少环境的路径明确未验证。
5. 单回执与全请求/完整 Run 的收益、质量问题和额外读取开销；保留失败案例，不制造通过率。
6. 已实现、已测试、已安装、已重启、已发布、用户验收分别说明。保护无关改动；不要自动提交、推送、升级内核或部署。

执行的判断标准是：工具从生产端减少不必要内容，模型仍可依据精确回执完成当前决策，内核和应用契约继续成立，整个流程没有因取回必要内容而显著增加无效轮次。若某分支无法同时满足，保留已确认的兼容表达并明确剩余问题。
