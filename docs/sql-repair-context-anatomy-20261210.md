# SQL 修正轮上下文构成细查

日期：2026-12-10。对象：Data Agent Run `fbeb3491` 的首次 SQL 拒绝与下一轮修正，同时检查第二轮真实模型实验的修正请求。

## 1. 先明确是哪一轮、哪一种失败

真实历史链是：seq140 提交 execute_sql 调用 → seq153 查询计划校验拒绝 → seq160 模型请求 → seq175 直接产出修正后的 execute_sql 调用 → seq188 成功。

不是已执行 SQL 在数据库里报语法错误，而是**执行前计划检查发现漏了采用指标的项目条件**：`query_plan_rejected / metric_sql_mismatch`，`execution_state=not_started`。模型修正后直接输出执行调用，没有另外一个“SQL 已构建成功，再发给模型生成执行指令”的独立请求。

原 seq160 的完整 HTTP 请求未保存，只能凭组件诊断和正式结果重建局部工具正文；第二轮实验的 HTTP 请求已经保存，但它把证据放在 Runtime JSON 中，不是原生历史工具消息的逐字重放。两者必须分别计量。

## 2. 原历史请求：失败内容并不等于完整输入

seq160 顶层组成：

| 组件 | 字符数 |
|---|---:|
| 固定 system | 13,308 |
| 工具 schema，51 个 | 109,848 |
| Runtime | 65,130 |
| 用户原文 | 14 |
| 所有历史 assistant 调用参数，4 份 | 1,758 |
| Skill 加载回执 | 722 |
| 其他历史工具回执，3 份 | 56,254 |
| 合计 | 247,034 |

实际供应商输入为 78,600 Token。字符与 Token 不互换，组件估算不是逐字段真实 Token。

这份失败工具正文为 **6,929 字符**，对应原调用参数 **661 字符**，合计 7,590，约占该请求顶层字符 3.07%。Runtime 中可能还有失败状态表达，但原 Runtime 正文没有完整留存，本次不能证明它们的逐字段位置与重复量，不能把重建的 7,590 宣称为全部失败相关成本。

诊断中 `assistantText=0`、`assistantReasoning=0`。持久记录没有可拆分的供应商隐藏思考正文，不能把事件流里多次 streaming/tool/result 提交记录都算成模型重复收到的“思考历史”。

## 3. 失败数据有三层，不能混算

| 层 | 字符数 | 含义 |
|---|---:|---|
| 原始 canonical Result | 21,978 | 持久化的完整 MCP 包装 |
| 内部 structuredContent | 4,970 | 业务失败回执，含导航和协议元数据 |
| 原生历史中的投影正文 | 6,929 | 去除 MCP 别名重复后，附带 Runtime receipt 的模型表示 |

原始 Result 将相同业务内容放在 `text`、`content[0].text`、`raw.content[0].text` 与 `raw.structuredContent`，文本的三处精确相等，且等于 structuredContent 的规范 JSON 序列化。**这类包装重复已被既有模型投影消除，不能再把 21,978→6,929 全算成尚待实现的收益。**

实际模型投影保留一份 text，移除 content/raw 别名，并把内部 toolOutput 提到外层。外层继续带 ResultRef、evidenceReceipt、runtimeObservation 和 toolReceipt。text 在外层是 JSON 字符串，会有转义开销；不要将内部对象大小直接当成线上正文大小。

## 4. 原调用参数：661 字符里有什么

下表含字段名、分隔符的分摊字符；最后加对象大括号 2 字符后合计 661。

| 字段 | 字符 | 作用 |
|---|---:|---|
| `_agentloopContext` | 231 | 目标、进展、剩余事项、目的、证据、保留决定 |
| `execution_context_id` | 62 | 继续使用同一准备上下文 |
| `sql` | 287 | 原 SQL 字符串与字段包装 |
| `params` | 41 | 原参数数组与字段包装 |
| `execution_reason` | 38 | 查询目的 |

原 SQL 的关键部分：

```sql
WHERE account = %s
  AND index_id = %s
  AND unit = %s
  AND time_type = %s
  AND index_act_value IS NOT NULL
ORDER BY date_time DESC LIMIT 1
```

```json
["1001", "CB00JD0001", "元/吨", "D"]
```

没有 `index_name`。原 SQL、参数不是一份很大的正文；最大部分也不全是 SQL。修正时它们用于确定保留哪些已生效条件、SQL 结构与参数顺序。不能把上下文中的“进展已准备好”误当作实际执行或校验成功。

## 5. 业务失败回执：4,970 字符的互斥拆分

这里分解的是内部 structuredContent，不是 6,929 字符的线上正文。字段名与分隔符分配一次，下面六行加大括号 2 字符恰好等于 4,970。

| 部分 | 字符 | 内容与判断 |
|---|---:|---|
| 失败状态与诊断 | 1,480 | status、error、execution_state、plan_verification；当前修正依据 |
| 文件定位和读取导航 | **2,012** | 三处文件路径、workspace_ref、SHA/bytes、read_contract；占 40.48% |
| 工作集 | 522 | prepared_queries、目标、来源、证据文件，results/observations 为空 |
| 来源及执行身份 | 383 | scenario、query、catalog revision、context、execution_context 等 |
| 协议 toolOutput | 310 | operation failed、error、retry、continuation blocked |
| 覆盖与完整性说明 | 261 | rejected、content_complete=false、结果范围限制 |

路径同一文件出现于 `error_ref.path`、`path`、`plan_verification_ref.path`；另外还有 workspace_ref。它们承担不同入口语义，但完整路径可以考虑共用地址表示，不能仅因字符串相同就删除某个入口。`read_contract` 本身占 934 个分摊字符，列出了大量完整审计字段的读取导航。

这说明“失败上下文”不是单一错误信息。最先值得处理的是**定位导航和工作集的重复生产及展开**，同时保留可用 reader 契约；不是先删除能解释修复边界的条件。

## 6. 具体诊断：不只是“缺一个条件”

`error` 整体 1,349 字符，内含：

- 外层错误码 `query_plan_rejected` 与解释：采用指标项目必须出现在来源过滤或精确返回的条件公式中。
- `diagnostic.code=metric_sql_mismatch`、`phase=query.plan`。
- `field=index_name`、`expected_values=[["str","铁水成本"]]`、`actual_values=null`。这里 null 表示诊断未发现项目过滤值，不是 SQL 返回了 NULL。
- `human_loop_allowed=false`、`recovery=repair_plan_once`。
- `accepted_forms`：参数化 WHERE 的 =/IN，或返回的精确 SUM(CASE...) 公式。
- `instruction`：保留采用公式及输出覆盖，不得为了消除错误而增加会删掉所需分组的 WHERE。
- `source_scan`：707 字符，含规范化 SQL、WHERE 和绑定参数。

source_scan 又包含：

| 子项 | 值序列化字符，不含父字段包装 |
|---|---:|
| query_scope_sql | 336 |
| where_sql | 153 |
| parameters | 103 |
| scope_id | 9 |
| table_alias | 32 |

规范化 SQL 将 `%s` 换成 `:__bound_param_N`，将 `IS NOT NULL` 表达为 `NOT ... IS NULL`。其参数值与原数组一致，但表示不相同，而且 WHERE 又是规范化 SQL 的局部重复。

**原始 SQL＋params 与 source_scan 不是可直接共享的相同字节。** 前者保留准确调用，后者说明校验器在哪个作用域看到什么。简单删除任一方可能丢失参数顺序或定位语义；如果要进一步减量，应由生产者用一个带原调用来源的结构表达诊断范围，而不是内核猜测两段 SQL 等价。

## 7. 最新 focused 实验：哪些共享已经发生、哪些仍重复

第二轮修正请求的 `currentDecision.currentFailure` 为 2,189 字符，包含事件身份、ResultRef、not_started、完整 error、原参数。

历史 evidence 继续保留完整结果的可还原表示，但两处大重复已变成局部引用：

```text
evidence[失败].result.error
  → #/currentDecision/currentFailure/error

evidence[失败].arguments
  → #/currentDecision/currentFailure/originalArguments
```

检查实际对象确认：原 SQL 在精确原参数中出现一次；规范化 SQL 在 source_scan 中出现一次。它们不是被重复复制到当前视图和历史各一整份。全部历史结果与参数仍可精确恢复。

但还存在短重复：

- 同一失败文件路径的 249 字符原值出现三次。
- 同一错误 message 在完整 error 与 toolOutput.error 中各一次。
- 若干较短组织/指标解释、read_contract 指令跨发现与准备重复。
- 原生历史工具投影的 toolOutput 与 toolReceipt.output 精确相等；属于协议拥有者可继续审视的共享机会。

当前 `projectEvidenceContext` 仅对序列化长度至少 512 的完整值共享；短值未处理，SQL 与 WHERE 的子串重复也不处理。不能只降低阈值：局部引用自身占空间，还可能增加查找层级，必须核算净收益和模型可用性。

全 focused 修正块长 57,806 字符，仅共享组 53,328，完整组 59,335。当前视图新增信息与共享同时发生，不能用“历史失败条目变短了”单独宣称失败正文减少：

| 局部对象 | 序列化字符 |
|---|---:|
| full 的失败 evidence 条目 | 7,137 |
| shared 的失败 evidence 条目 | 6,942 |
| focused 的失败 evidence 条目 | 5,144 |
| focused 新增 currentFailure 子对象 | 2,189 |

最后两行处于不同位置，应共同审视，且不是整个输入的独立总量。新视图主要改变可见性，尚未完成失败过程的阶段减量。

focused 实际 HTTP 是静态 system → user → Runtime system 尾部，失败证据在 Runtime JSON 内，没有另一条原生失败 tool 消息；Runtime 包装又将 content 作为 JSON 字符串编码，带来转义。不能同时把 Runtime 内失败 evidence 和历史原生回执再加一遍当成本次线上输入。

## 8. 状态语义还要防止两个误读

1. **熔断状态 closed 不等于 SQL 已修好。** 失败事件 155 的 `state=closed`、`decision=continue` 表示熔断器尚未打开，`materialProgress=false`、失败计数为 1，reason 是保留一次有界修复。真正的修复成功对应后续事件 188 与 190 的成功及 materialProgress。不能只看一个 closed 字段让正文退出。
2. **领域 not_started 与内核 unknown 不是同一判断。** 失败领域回执说明查询执行未开始；toolReceipt 的 effectState 仍是 unknown，replayPolicy=unsafe。两者作用域不同。不能把这次只读 SQL 的诊断概括为所有失败都没有副作用或可以重放。

## 9. 细查后应怎样划分优化对象

当前修正视图可以清晰分开：

1. **要改什么**：来源及 SQL scope、缺失的精确项目条件、可接受形式、允许修复方式。
2. **哪些不能丢**：原有效绑定、公式与输出覆盖限制、执行身份、当前授权及未知效果。
3. **依据从哪来**：原调用、失败 Result 和版本、校验诊断；同一精确内容只保留一份。
4. **按需细节**：文件读取导航、完整编译器 SQL 展开、过程工作集及审计封装，分别审视是否被当前阶段直接使用，不能整包默认归为当前错误。

“修复中保留诊断”不应被解释成“失败回执的每一层包装和导航都必须持续完整发送”。但本次是构成核对，还没有实施字段裁减或证明第 4 类可从所有修复场景安全移出；尤其不能把该案例的单表缺过滤规则写进通用内核。

后续阶段减量实验应以这四类及真实角色／协议为边界，将必需值、限制、身份与详细过程明确分离，验证本轮修正和修正后执行，再检查独立 Assessment 与历史追问。仅改写一份更短的摘要不能算承接完成。

### 9.1 继续追到生产端：应该从工具返回之前精简

当前源码已定位到具体生产链：

1. Data Agent `skills/data-analysis/scripts/query_constraints.py:258` 将规范化 source_scan、完整 query_scope_sql、参数解释加入 EntityBindingError.diagnostic。这些适合完整审计及复杂作用域定位，不等于每次都需要全部给模型。
2. `data_access.py:572` 将诊断加入执行结果。
3. `data_client.py:490` 已先将完整结果写入文件；随后构造通用路径、读取目录、工作集、验证引用。失败分支 `data_client.py:807` 移除 content，却用字典展开继续保留通用 receipt 的其他字段。因此完整审计与模型回执已经具备分离基础，但失败回执仍继承了过多通用字段。
4. MCP `service.ts:604` 将 result 全部展开传入 errorResult；`receipts.ts:101` 又用 `...source` 透传。缺少面向“当前修复”的明确回执契约，已有大量元数据自然进入模型工具返回。

优先改动边界应是**应用生产者的类型化失败回执**。完整审计文件、当前工具结果、运行状态有不同拥有者，不应以同一份对象默认全部展开给模型。

| 内容 | 当前修复模型回执的默认安排 |
|---|---|
| 拒绝/失败状态、执行是否开始、当前执行身份 | 直接返回，保留 unknown 与 not_started 的区别 |
| 精确修改点、作用域、期望/实际差异、允许修复方式、限制 | 直接返回，不只留泛化错误文本 |
| 原始 SQL 与 params | 已在原 assistant 调用中；工具不再完整回显。需要指出具体出错范围，而非再返回整份规范化 SQL |
| source_scan 的完整编译展开 | 保存在完整审计中；复杂作用域不能明确定位时，补充必要的精确定位窗口 |
| 完整 working_set、重复目标与准备目录 | 由当前状态拥有者维护；本次回执只返回必要身份或实际变化，不复制整个工作集 |
| 多处相同路径、全字段 read_contract、重复验证引用 | 用一个可执行且校验版本的详细读取入口承接，通用读取说明放在对应工具协议中 |
| fence、attempt、replay 等 Runtime 控制信息 | 原契约和持久记录继续保留；模型按当前决策需要接收必要约束，不无条件展开全部控制记录 |
| 外层协议状态与领域错误中重复的解释 | 分清协议消费与模型呈现，保留正式字段；模型表示避免多层重复展开同一解释 |

已制作一个**仅供契约审查、未部署**的回执样例：保留全部诊断限制，仅将 source_scan 的 SQL/WHERE/参数展开移到现有完整文件，将完整导航/工作集等换成单一 artifact 引用。按同一 structuredContent 口径为 **4,970 → 1,619 字符，减少 67.42%**。实际读取原审计文件，SHA 与原回执一致，完整 error 仍在文件中。该数字只是单个回执的结构差额，不是供应商输入、整个请求收益或已验证的模型质量。

样例见 [producer-model-receipt-candidate.json](../verification/sql-repair-context-anatomy-20261210/producer-model-receipt-candidate.json)。没有将其发给模型，也未更改 Data Agent。

这需要明确版本及消费方迁移：现有 `test_data_access.py:330`、`test_decision_path.py:326` 断言回执 error 与完整 error 相等并要求原导航存在。字段缩减不能通过修改断言掩盖，须检查 Python/HTTP/MCP 入口、Skill 读取、独立评估、旧回执及恢复路径。外置细节改为原文件根 `/error/diagnostic/source_scan`；缩减后 Runtime Result 内原 `/raw/structuredContent/...` 不再含完整细节，旧 reader pointer 不可冒充仍然可读。完整 artifact 的生命周期和授权必须一起核对。

内核不应该按 Data Agent 的 `index_name` 或具体错误码删除字段。通用内核继续负责 receipt、身份、权限、配对、读取与协议核对，应用负责失败类型及模型需要的最小完整回执。源码确认以上生产链，不代表能在当前源码上推断旧 Run 的全部运行版本。

## 10. 证据与复现

- [可复现拆分脚本](../verification/sql-repair-context-anatomy-20261210/analyze.mjs)
- [逐字段字符、引用及正式事件分析](../verification/sql-repair-context-anatomy-20261210/analysis.json)
- [实际修正阶段模型请求](../verification/context-attention-practice-20261210/artifacts/wire-10-1-focused-0.json)
- [对应当前视图](../verification/context-attention-practice-20261210/artifacts/context-1-focused.json)

```sh
node verification/sql-repair-context-anatomy-20261210/analyze.mjs
```

全部本地只读检查，没有新增模型调用或应用改动。JSON 材料含历史业务与内部身份，权限 0600。原始完整供应商请求不可用的范围保持未核实；不依据模拟 Runtime 推断原历史 Runtime 内的每处内容。
