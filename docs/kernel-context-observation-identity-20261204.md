# 内核交付：统一的请求与观察治理（2026-12-04 修订）

本说明取代本轮先前的 opt-in 方案。内核统一治理所有调用，生产者只提供自身掌握的语义。没有 Data Agent 分支，也没有 Agent 宿主专用适配器。

## 首个错误边界与修复

压缩的首个错误发生在已保存工具结果转换为压缩模型输入时：只有 evidenceKinds、没有 facts 的回执使完整小结果变成零事实 ledger。现在完整有限结果直接保留精确值；ledger 只作导航，不能替代实际观察。大值通过带 Result 引用、范围和完整性说明的视图呈现；压缩失败保留上一完整状态，同输入同预算的失败不机械重试。

重复识别的首个错误是把发布位置、全工作区版本和结果回执当成请求/观察语义。现在从生产者声明捕获实际输入，统一签发并消费身份；输出发布和原采集各自保留 lineage。原坏路径的失败记录见 `packages/agentloop/verification/context-observation-20261204/before-tests.txt`，当前对应回归已通过。

## 删除的路径

- 删除 `actionKey` 及其全工作区 `workProductVersions` 哈希。
- 删除 `semanticObservationFact` / `decisionResultContent` 对普通结果 envelope 求哈希的事实定义。
- 删除 current-evidence 中“工具是 read 就按正文哈希归并”的第二套规则，以及库存中的重复身份哈希字段。
- 删除“回执存在、evidence kind 存在或任意新增文件就是进展”的分支。
- 删除 `RunService.skillObservationAdapters`、`SkillObservationAdapterRegistration`、宿主领域规范化回调及其专用读取接口。
- 删除 new_observation 拒绝基础回退为旧 decision basis 的运行分支。旧字段仍可作为历史审计读取，不再参与新治理。

旧 Result、历史 Run 和 manifest v2 仍可读取/执行。这是数据与调用协议兼容，不是运行旧身份算法；不重写记录，不补造旧依赖和来源版本。

## 内核与生产者的边界

| 内核统一负责 | Tool / Skill 生产者负责 | Agent 负责 |
| --- | --- | --- |
| 当前权限、执行与效果审计、真实依赖捕获和前后核对、Result 唯一性、身份签发、归并、证据基础、进展及事件重建 | 有效参数与发布参数的角色、实际使用的数据范围、真实来源/授权限制、返回值、完整性/caveat、缓存采集关系和 freshness | 任务理解、业务规划、解释事实、处理冲突、判断当前业务缺口及提出下一步 |

内核不解析 SQL，不理解采购字段，不按 `output/path/query_id` 等名字猜业务语义。Agent 不维护身份 key、证据哈希、复用计数或 Runtime 注册回调。

## 唯一的数据流

```text
ToolRegistry / 既有执行器
  → 生产者契约（有则捕获；无则明确未知）
  → 当前来源/权限、有效参数、真实文件/选择范围与内容身份
  → 执行前捕获 / 原执行 / 执行后核对
  → createRuntimeObservation
  → 原 Action + 独立 Runtime Result + 提交事件
  → successfulObservation / observationFact / observationBasis
  → 工作集、当前决策、评估拒绝基础、进展、综合状态与重建
```

每次尝试仍有独立调用及 Result。请求、观察、采集和发布分别表达。缺少语义的调用没有猜出的 requestKey/signature；原文和效果审计保留，但新增 receipt、日志或支持文件不会自动变成来源事实。

普通生产者 payload 保持原样。身份未知状态位于 Runtime 提交/证据元数据；生产者自行返回身份形状的字段不会成为可信 Runtime 证据。模型投影使用提交身份，不从普通 payload 自我认证。

文件读取是内核已知的通用协议，`computer_read_file` 在工具自身自动声明并捕获真实文件、选择参数和版本，无须应用注册。有限值直接可用，大值显示具体缺口；读取协议中的 revisionId / nextRead 等导航信息仍保留。没有完整性或 caveat 声明时明确 `unspecified`，不会假定完整或无 caveat。

外部 Tool 可在已有工具注册点提供通用 `RuntimeTool.observation` 契约。具名 Skill 使用包内声明，内核只负责解析与核验。普通生产者无须构造五类虚拟业务字段或计算 envelope。

## 生产者声明

`agentloop.skillExecutors/v3` 的 action.observation 说明参数角色和保存输出的选择；所有 input 恰好分配给 semanticInputs、dependencyInputs 或 publicationInputs。已有 v2 工具无需迁移才能执行，缺少声明时进入同一条“身份未知”的治理路径。

可选 `argumentSelections`、`dependencySelections` 为中立 JSON 选择，不执行领域代码。例如：

```json
{
  "argumentSelections": [
    { "input": "request", "selectors": [{ "pointer": "/selection" }, { "pointer": "/columns" }] }
  ],
  "dependencySelections": [
    { "input": "source", "selectors": [{ "pointer": "/consumed_section" }] }
  ]
}
```

JSON 字符串流通过显式 `encoding: json-string` 解码，再应用 `select`。值保留为词法 JSON，避免大整数、NULL、空数组及原文被重写。SQL 等价判断仍由原生产者管理；内核没有 SQL 规范化器。

`captureFence` 检查执行期间的文件替换，包含 inode、size、mtime/ctime；不进入内容等价身份。同字节在两次调用之间重写不会制造新请求；执行期间改写后恢复原字节仍拒绝完整身份。

来源信息及声明无法核对时保留原执行，不跳过、伪造或重放效果。缓存仍由生产者管理；Runtime 不另建缓存或 TTL。同值刷新保留采集记录，必要时点证明通过 freshness 选择明确表达。

## 所有消费点

- 工作集只按已核验请求定位 priorMatchingSuccess；未知调用没有旧匹配回退。
- current-evidence 只按同一观察签名归并，保留调用、采集和发布 lineage；未知正文分别保留。
- 当前决策与 new_observation 拒绝基础共用 observationFact / observationBasis；不将原始回执和全工作区文件哈希当新证据。
- 进展分为来源观察和真实正式产品变化。文件编辑按内容/路径，命令正式输出按目标/内容，产物登记按不可变版本；支持文件、回执及重复登记不增加进展。
- 执行、压缩、评估和恢复使用同一份身份及选择。root 选择排除内核自己的 Result/身份元数据，避免自引用；原 Result payload 不被压缩视图改写。
- 相同观察重复取证进入综合，继续忽略综合要求则进入现有复核/恢复流程；不另建特定查询次数限制。
- 失败熔断、未知效果、取消/超时、写操作重放和 Result 读取授权仍使用原契约，观察去重不替代它们。

## 验证与边界

最新日志、计量、基线比较、构建与消费者结果保存在 `packages/agentloop/verification/identity-unification-20261204/`。上一目录 `context-observation-20261204/` 是修订前的历史验证，不代表本次最终状态。

| 最终检查 | 结果 |
| --- | --- |
| 跨边界契约回归 | 221/221 通过，含 20 项请求/观察专项回归 |
| unit 全量 | 554/579 通过，25 项任务开始时已有失败；新增失败 0 |
| kernel 全量 | 891/939 通过，48 项任务开始时已有失败；新增失败 0 |
| Desktop | 228/228 通过 |
| Local Runtime | 126/127 通过；剩余 1 项在任务开始的内核上也失败 |
| Multi Runtime 正式契约入口 | 18/18 通过，含 shared、cloud boundary、local deployment |
| 真实 Skill / OS 沙箱契约 | 25 通过、2 跳过、0 失败 |
| Data Agent 关键消费路径 | 38/40 通过；2 项 Python worker fixture 失败在任务开始的内核上复现 |
| 类型检查/构建 | 内核、Local Runtime、Desktop、Multi Runtime 通过；Data/HR/Report Agent 使用新内核声明类型检查通过 |

完整失败名称及比较见该目录的 `baseline-comparison.json`；当前可审阅补丁、文件校验和及检查边界见 `report.json` 和 `source-inventory.json`。补丁相对任务开始时的完整工作区生成，不包含其他已有改动。基线的环境失败与当前在允许本机测试端口后的消费测试结果分别记录，不宣称完整套件全绿。

离线确定性计量：10→16 次重复发布始终对应 1 份观察；原始输入字符 125140→203488，模型输入 17966→17971，估算 token 4550→4551，所选评估正文均为 9053 字符，压缩调用/失败缩减调用均为 0。另一个实际提交 fixture 使用 4 次业务模型调用、2 次观察调用、1 次源采集，评估只收到 1 份观察，独立强制压缩 1 次，无额外维护模型调用。这些是离线 fixture 的开销，未测真实模型/生产时延。

新增/更新回归覆盖默认文件读取、未声明生产者的保守治理、原始 payload 不变、伪造身份不可认证、root 选择、真实依赖变化、重复发布、正式产品进展、综合/复核以及实际事件存储重建。旧哈希假设的测试改为显式中性生产者契约或明确验证未知状态；真实执行回归继续经过 Registry、执行器、Action、Result、上下文和恢复。

完整套件的既有失败仍需单独报告，不能以本轮聚焦通过宣称全部兼容或业务验收。没有安装、重启、真实模型/业务数据库 Run、推送或发布。

HR Agent、Report Agent 的关键运行流程未执行；Data Agent 尚未补充外部查询生产者声明或重放原业务 Run。未知语义仍明确未知，不能据此宣称 SQL 请求已精确归并或原 Run 已验收。

Data Agent 的说明见 [升级与生产者边界](data-agent-context-observation-integration-20261204.md)。
