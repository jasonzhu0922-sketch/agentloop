# 上下文压缩与前缀缓存优化实施方案

日期：2026-12-04。状态：原始实施设计。
2026-12-05 进展：稳定指令前缀与观测已有首期实现，并完成真实供应商配对试验；默认仍为 legacy，未安装或发布。详见 [首期实现与试验结果](prefix-cache-implementation-results-20261205.md)。本文后续阶段仍是设计，不代表全部已完成。
2026-12-05 后续进展：新增 opt-in `history-prefix-v1`，将当前 Runtime 高优先级状态移到保留历史之后，并完成 Qwen / DeepSeek 真实合成长历史配对试验。详见 [长历史布局实现与验证](history-prefix-implementation-results-20261205.md)。本轮未改变历史释放／压缩语义，也未完成其他阶段的预算治理。


## 1. 目标与交付范围

在保留用户约束、当前权限、精确 Skill 指令、证据身份和恢复语义的前提下，减少重复输入计算及不必要的摘要调用，并使收益能够通过实际供应商请求验证。

采用一条连续实施路线：**观测基线 → 稳定指令前缀 → 供应商能力适配 → 压缩预算优化 → 跨 Run 历史治理**。前两步构成首期交付。后续步骤分别提交、验证，不将多种语义变化混入一次修改。

首期交付必须包含：

- 缓存用量的已报告／未报告区分，以及模型请求的布局诊断。
- 固定规则、精确 Skill 正文与动态身份／状态的结构化分离。
- Chat Completions、Responses 的真实发送体契约测试。
- 旧适配器、旧配置和 Local／Cloud 模型代理链的兼容处理。
- 下游应用验证记录和真实供应商基准报告。

首期不改变聊天历史保留范围、默认压缩阈值、业务工具输入输出、Result 身份算法、权限判定、执行历史释放条件或完成判定。

前缀缓存复用的是供应商侧相同输入前缀的计算状态，不是答案缓存、业务查询缓存、持久记忆或 reasoning continuation。命中内容仍计入上下文窗口。

## 2. 当前实现及首先需要修复的边界

本方案基于当前工作区源码。HEAD 为 `5ec7c21f24b2064514967f1313d118c0a23dcccd`，但存在大量未提交改动，因此该提交号不能单独重现当前分析基线。实施开始时须另存相关源文件清单、校验和和已有测试结果，并保留无关工作。

| 当前行为 | 所属源码 | 对实施的影响 |
| --- | --- | --- |
| 跨 Run 历史保留最近 16 条消息；每条超长正文只保留前 1,500 字符再附截断标记 | `run-service.ts` 的 `conversationHistory`、`capConversationHistory` | 这是独立的内容丢失边界，前缀优化不能修复它；第五阶段单独处理 |
| 跨 Run working set 取最近 8 个 Run，结果／产物等另有限额 | `runtime-conversation-working-set-query-service.ts` | 有限发现视图不能冒充完整历史或完整 Result |
| 执行上下文先投影工具结果，再裁剪旧结果，必要时生成摘要 | `context-assembler.ts` 的 `prepareProjection`、`assemble` | 保持当前保护与准入契约，不重新实现一套证据压缩器 |
| 默认可用输入为窗口减输出预留和安全余量；主动摘要阈值默认等于可用输入 | `context-assembler.ts` 的 `resolvePolicy` | 不应对外描述成默认达到 80% 就摘要 |
| 默认 Runtime 上下文拼入 system；带 Run／epoch／revision 的 snapshot 身份先于 Skill 正文 | `prompt-protocol.ts`、`currentRuntimeContext` | 第一个缓存布局问题：易变身份使后续固定内容失去共同前缀 |
| 工具目录按当前执行偏好重排 | `agent-loop.ts` 的 `orderDefinitionsByPreference` | 同一工具集合也可能产生不同顺序；须检测与验证稳定排序影响 |
| 已有缓存 Token 映射，但 `sdkUsage` 按正值判断缓存明细是否有效 | `models.ts` 的 `sdkUsage` | 明确的零命中与未返回明细可能混在一起；且 SDK 可能自行补零，须核对原始 usage 是否存在 |
| 已有 `model.request.*`、上下文组成统计和 timing | `model-streaming.ts` | 在现有请求事件上扩展，避免另建重复的统计事件流 |
| `providerOptions` 和供应商扩展参数可透传 | `models.ts`、`provider-registry.ts`、`model-provider-transport.ts` | 先复用现有能力，不建立第二套缓存参数透传链 |
| 规划、评估、对话解析并非统一经过执行 ContextAssembler | `planner.ts`、`assessor.ts`、`run-service.ts` | 第四阶段复用预算检查，不把所有阶段硬塞进执行压缩器 |

本次前序分析已运行 162 项相关测试通过，并用模拟 HTTP 验证两种协议下 snapshot ID 的前缀影响。这些仅是当前源码和模拟契约证据，不是未来实现的验收，也不是线上命中率或下游新版本验收。

源码入口：

- [上下文组装与预算](../packages/agentloop/src/runtime/context-assembler.ts)
- [模型契约](../packages/agentloop/src/runtime/contracts.ts)
- [最终提示编码](../packages/agentloop/src/runtime/prompt-protocol.ts)
- [模型与 SDK usage](../packages/agentloop/src/runtime/models.ts)
- [最终发送体](../packages/agentloop/src/runtime/model-provider-transport.ts)
- [模型配置注册](../packages/agentloop/src/runtime/provider-registry.ts)
- [请求事件与组成统计](../packages/agentloop/src/runtime/model-streaming.ts)
- [跨 Run 历史](../packages/agentloop/src/runtime/run-service.ts)
- [跨 Run 工作集](../packages/agentloop/src/runtime/runtime-conversation-working-set-query-service.ts)

## 3. 必须保持的契约

1. Canonical transcript、用户原始输入、提交事件和 Result payload 仍是事实来源；提示投影不写回原始记录。
2. 用户授权、HIL、decision ledger、当前 grant 和 Skill 激活仍由现有 Runtime 判定。摘要、缓存 key、静态指令块均不能产生授权。
3. 当前明确读取的窗口、未消费的真实执行效果、完整工具调用／结果配对、精确标识和原有读取入口不能为了缓存被丢弃或替换成空回执。
4. 当前 Skill 正文必须与本轮实际可调用目录使用同一激活快照。撤权、包更新和版本变化立即反映到下一次发送，不为命中缓存保留旧正文。
5. 加密 reasoning continuation、未知效果、取消和恢复保持原语义；优化不得将适配器从 `retain` 偷换成 `releasable`。
6. `runtimeContext.id`、`supersedesId`、epoch、revision 和审计关联仍保留。只改变其模型展示位置，不删除、重定义或回写成内容哈希。
7. 缓存状态不参与执行授权、证据完整性、进展或完成判定。真实来源缓存仍归 Tool／Skill 生产者管理。
8. 未知供应商与旧 ModelAdapter 必须继续可用；不伪造命中率，不假定兼容 OpenAI 协议就具有相同缓存能力。

## 4. 第一阶段：建立可信基线

### 4.1 在现有事件上扩展

优先扩展 `ModelResponse.usage`、`ModelRequestLogContext` 与 `model.request.completed/failed` 的可选字段，不修改已有字段含义。拟定字段如下，实施时统一声明类型并经过代理序列化：

| 字段 | 语义 |
| --- | --- |
| `cacheUsageReporting` | `reported` 或 `unreported`；只有供应商原始 usage 明确给出缓存明细才算 reported |
| 既有 `cacheReadInputTokens` 等 | 保留供应商明确返回的零值；未返回不填零 |
| `promptLayout` | 实际采用的编码布局版本，不是期望配置 |
| `instructionDigest`、`toolCatalogDigest` | 最终发送层对应部分的摘要；不得带 API Key、端点凭据或原文 |
| `prefixComparison` | 比较范围、共同前缀下界、是否达到采样上限、首个变化区段 |
| `requestAttempt`／现有请求关联 | 区分实际 HTTP 尝试和逻辑模型调用；重试的成本不能漏计或重复计 |

注意：SDK 归一化后的 `cacheRead: 0` 可能是缺省值，不能直接作为供应商报告零命中的证据。适配器需要从本次真实响应的 usage 字段存在性提取状态；同步 JSON 和流式终态都要覆盖。状态缺失的历史事件按 unknown 展示。

### 4.2 度量定义

- 缓存 Token 比例：仅对有可靠明细且输入总量可比的请求，计算 `ΣcacheReadInputTokens / ΣinputTokens`。总量定义不同的供应商先适配，不能直接混加。
- 明细覆盖率：有可靠缓存明细的成功请求数／成功请求总数。必须与缓存比例一起展示。
- 时延：分别记录请求开始至首个可见输出、最终完成时延、端到端任务时延。reasoning 首事件与可见回答首 Token 分开。
- 开销：分别统计规划、执行、评估、摘要、修复的请求数与输入／输出；模型轮数、工具调用次数和外部源采集次数另列。
- 成本：由供应商定价版本解释 usage；区分缓存读取、写入和普通输入。不能把已包含在总输入中的写缓存 Token 再重复收费，也不能缺价格时输出虚假金额。

统计以 Run 为核对单位，并保留请求明细用于解释分布。首 Token 更快不代表 SQL 或工具执行更快。

### 4.3 前缀诊断的边界

诊断必须观察 SDK 和 transport 最终实际发送的结构，不能只比较 `RuntimeContextSnapshot.content`。分别记录 tools、instructions／system、messages／input 的变化，不按自行排序后的 JSON 宣称供应商模型看到的共同前缀。

正常模式只留有界分块哈希和变化区段；例如首 256 KiB 按 1 KiB 分块比较，所得结果标记为字节共同前缀下界。达到上限须显式标记，不能当作完整长度。没有 tokenizer 时不称其为精确 Token 长度。

比较状态按宿主内部的 actor／Run／模型配置／协议／布局隔离，采用有界数量及过期清理；公共事件只使用不透明关联标识。内容摘要不充当授权标识。在线事件不写完整 Prompt、用户原文、工具结果或缓存凭据。

该诊断只解释输入稳定性；供应商可能因路由、TTL、模型版本、最小长度等原因未命中，不能用摘要相同推断已命中。

## 5. 第二阶段：稳定指令前缀，作为首期核心修改

### 5.1 采用保守布局 `stable-prefix-v1`

保留默认 system 的消息角色语义，目标发送内容为：

```text
System / Responses instructions
  固定系统规则
  精确且当前有效的 Skill 指令正文（保持稳定顺序）
  Runtime 动态块
    snapshot 身份、Skill 激活身份／作用域
    当前用户授权和目标、决策工作集、摘要
    结果目录、当前状态、修复与提示增补
User / Assistant / Tool
  本次有效历史投影
```

第一步只承诺扩大固定指令的共同前缀。**动态块仍在历史前，不能宣称完整聊天历史因此获得缓存复用。** 这也是首期选择保持角色语义的明确取舍。

固定系统规则中如已包含请求相关字段，必须在其原始构造点分类；不靠正则扫描最终字符串移除 ID、日期或业务字段。未知内容保守归入动态部分。

### 5.2 在结构化来源处分段

在 `RuntimeContextSnapshot` 增加可选分段表示，以下是建议的契约形状：

```ts
interface RuntimePromptSections {
  readonly schema: "agentloop.runtimePromptSections/v1";
  readonly legacyContentSha256: string;
  readonly sections: readonly {
    readonly key: string;
    readonly stability: "stable" | "dynamic";
    readonly content: string;
  }[];
}

// 现有 RuntimeContextSnapshot 增加：
// readonly promptSections?: RuntimePromptSections;
// id/content/supersedesId 等已有字段保持原样。
```

具体实施规则：

- 将 `currentRuntimeContext` 的原始区段构造抽成唯一的类型化来源；legacy renderer 和新 renderer 从同一来源同时产出 content 与 promptSections。不能分别维护两份事实或两套摘要状态。
- legacy renderer 的输出必须与当前 content 一致。新 sections 的序列化允许不同：例如旧 Skill JSON 中正文与 activation 位于同一对象，新布局将其分开呈现；不能把旧 JSON 按字符切开后直接重排成无效 JSON。新 renderer 按稳定／动态分区，且各区内部保留确定顺序。
- `legacyContentSha256` 绑定这次分段与原 content，拒绝过期／错配投影；它不证明授权或语义等价。语义完整性通过唯一来源及字段级覆盖测试保证，不能假定新 sections 简单拼接就应等于旧 content。
- 新 encoder 采用 sections 时，不再额外发送完整 `content`，防止 Skill、证据和预算重复计算。旧适配器忽略新字段，继续读 content。
- 将精确 Skill body 和必要的稳定说明移入 stable 区；sourceToolCallId、activation、Run 作用域、时间、snapshot 身份移入 dynamic 区。正文与身份通过本轮构建快照关联，不从正文重新推导身份。
- 多 Skill 的相对顺序取自确定的激活快照并在同一版本下保持稳定；若原顺序表达组合规则，保留其语义，不能为排序改变优先级。
- 运行时撤权或 Skill 更新后，从当前快照重建；不靠旧缓存体继续提供已失效指令。
- 摘要、用户内容、外部证据和动态提示增补在首期均属于 dynamic；不可把其内容升级为固定系统规则。
- 分段丢失或旧格式时明确采用 legacy 布局；分段存在但无效时报告契约错误，不能静默遗漏区段。需要验证大小、重复 key、合法 stability、legacy 摘要配对和必需区段；测试核对当前正文、身份、授权及全部动态状态在两种表示中的覆盖。

字段是服务端生成的表示，不是新授权入口。跨代理入口须验证调用者及现有模型调用权限；不能只因为 JSON 内写着 `source=server` 就信任它。

### 5.3 编码、Token 估算与日志一致

`prompt-protocol.ts`、`AiSdkModel.callOptions`、估算和请求日志应共用选定布局的编码结果或同一个纯编码器。

Responses 当前将 system 转为 `instructions`；必须检查最终发送的 `instructions + input`，防止 SDK 重组后又把动态身份放回固定正文前面。保留现有 opaque tool schema 修复和无工具收敛视图。

`modelInvocationComposition` 当前按 legacy content 统计并从其中提取 Skill 诊断。legacy content 保持完整可继续支持历史读法；新增 wire 统计必须使用实际布局，且标明其计数口径，不能把 legacy 与 sections 相加。协议开销与预算取最终实际编码结果。

### 5.4 配置与旧版本协商

建议仅增加一个布局选项：`promptLayout: "legacy" | "stable-prefix-v1"`，在模型配置／注册处解析，配置缺省在灰度期保持 legacy。

- 新配置字段必须加入 registry 的已知字段列表，防止被当成供应商扩展参数发往外部 API。
- 同步 Local Model 配置的读、写、编辑、持久化、导入导出及模型级覆盖规则；未知新增字段不得在保存时丢失。
- 首期 `stable-prefix-v1` 只配合现有 system placement；显式配置 `user-envelope` 保持原行为。二者冲突在配置校验时明确报错，不能暗中改变消息角色。
- CloudModelProfile 可增加可选布局支持列表；缺失即视为 legacy-only。代理发送 sections 前检查对端能力，不依赖“旧服务也许透传未知字段”。
- 新客户端到旧服务使用 legacy content；旧客户端到新服务无 sections 仍可调用；双方新版本才能启用新布局。实际采用值进入请求诊断。
- `content + sections` 可能增加代理请求体大小。按实际序列化长度检查现有 16 MiB 上限；若新增表示才使原本可发送的合法请求超限，在发送前有记录地选用完整 legacy 表示，不截短内容或绕过上限。已进入新格式的非法 sections 不适用此兼容降级。
- 不要求业务应用实现自定义缓存适配器。布局选择只在统一 Runtime／模型适配层生效。

灰度通过后才为已验证配置提升默认值；短期保留回滚选项，但证据投影、身份和恢复始终只有一套实现。

### 5.5 工具目录的稳定性

工具定义是否稳定排序作为第二阶段的独立提交处理：同一授权集合、同一 schema 版本采用确定顺序，本轮 preferred tool 提示移到动态 guidance 中。工具可调用集合、schema、strict、具名 toolChoice 保持原契约。

初次出现观察后增加的上下文参数、Skill 激活或授权变化引起的 schema／目录改变是真实变化，应使相应前缀失效。不能为提高命中率继续发送已撤权工具或伪装相同目录。

只有真实模型证明策略选择和任务结果无退化后，才启用稳定排序；若偏好排序显著影响正确率，保留原行为并记录其缓存代价，不通过锁死目录掩盖问题。

## 6. 第三阶段：供应商缓存能力适配

优先复用已有 `providerOptions` 和扩展参数通道。仅当需要按本次请求计算 key 或控制策略时，再在模型适配器内部增加映射，不修改 Tool／Skill 业务协议。

按供应商、模型与协议维护经过验证的能力信息：自动前缀缓存、显式缓存创建／引用、可用 key、保留策略、最小前缀限制、usage 口径。不支持或未知的项不发送。

实施要求：

- 先对当前目标供应商做实际发送体契约测试和一次真实调用，不能照搬另一个供应商的 `cache_control` 或 TTL。
- 初版可复用已有部署配置的 key；动态 key 若引入，使用不透明、稳定的作用域标识，不含每轮变化的 snapshot/revision。模型版本、布局、稳定内容版本和租户边界均须纳入其作用域；key 不是授权凭证，也不能使不同 Prompt 自动命中。
- 不伪造未声明的组织共享缓存范围。显式缓存对象和引用须经过服务端作用域校验，过期／撤权后不可继续引用。
- SDK 若按模型能力删改参数，测试和日志必须反映最终实际发送值；不能只验证输入配置。
- 自动缓存未命中不触发相同请求重试。显式缓存引用过期只允许在已确认没有产生模型输出／副作用且可安全重试时重新构建一次；流式已有输出继续遵守原重试边界。
- 缓存失败不能切换到旧 Skill、旧授权、旧模型答案或其他租户的内容。

不自行在内核实现 KV Cache 服务；供应商支持的上下文缓存对象只存其必要元数据，正文、凭据和业务查询缓存继续遵守原存储边界。

## 7. 第四阶段：压缩预算和触发优化

### 7.1 保持现有容量准入，先校准估算

缓存命中 Token 仍完整计入窗口，不能从 `estimatedInputTokens` 中扣掉。最终 SDK 请求中的 instructions、input、tools、reasoning continuation 和协议包裹都应在适配器估算中得到解释；不可只把 sections 长度相加。

没有模型 tokenizer 时明确标记估算器版本；比较真实 usage 的偏差分布，不承诺启发式估算是严格上界。预算不足时不能暗中缩短受保护正文。

默认保留当前 `resolvePolicy`。待有基线再评估是否需要更早摘要；不直接换成统一的 70%／80% 阈值。

### 7.2 一个 epoch 内摘要保持稳定

复用当前“有容量需要才生成摘要”的基本机制，不新增每轮摘要调用。缓存优化不得冻结当前状态，或为了保持前缀重放已不适用的旧摘要。

可在测量后引入压缩后的目标余量，使一次摘要腾出足够近期增长空间，减少连续几轮重复摘要。选择依据包含摘要费用、重建前缀费用、后续轮数和质量；未来轮数未知时不宣称有确定成本收益。

继续要求：先做无模型的中性投影；摘要按完整 exchange 选择边界；只提交能缩小且装入窗口的结果；失败不推进 epoch；相同失败输入／预算不机械重试。空完成修复路径仍须可用。

### 7.3 各调用阶段共用预算检查，保持不同内容职责

抽取通用的输入估算、输出预留和容量准入函数，覆盖 planning、execution、assessment、compaction 和对话意图解析。它不负责业务摘要，不成为新的事实状态仓库。

各阶段保留原有内容选择责任：评估使用已选择的精确证据；规划保留当前用户目标和约束；执行使用 ContextAssembler；历史摘要只辅助导航。超预算时由所属阶段选择可读取的分块／引用、调用有依据的摘要或显式报错，不统一裁掉尾部来“通过准入”。

这一步独立验证小窗口、巨大工具 schema、多 Skill、长用户输入、实际 Responses continuation 等情形。不能只测执行阶段估算。

## 8. 第五阶段：跨 Run 历史治理

固定截断是另一处真实的语义损失，应单独修改 `conversationHistory/capConversationHistory` 及其消费者，不能仅增加固定条数。

目标视图由四部分构成：当前用户输入原文、近期原文 exchange、当前适用且有来源的约束／HIL／decision ledger、历史摘要与可授权读取的原始历史和 Result 导航。

实施要求：

1. 所有历史原文保持原存储身份和顺序；投影显式标明包含范围、遗漏范围和版本，不把最近 8 个 Run 称为全部历史。
2. 当前适用用户约束从 canonical intent、amendments、HIL 和 decision ledger 的既有来源构造，保留原文出处、范围和被替代关系；不靠领域关键词或摘要猜出授权。
3. 超长旧消息不能只保留开头并将其冒充完整指令。对缺失内容提供有界历史读取；对话解析目前并无任意历史读取循环，须同步设计其检索／重建步骤和预算，不能只给一个模型实际无法访问的引用。
4. 已发布 Result 通过原 Result 读取授权取回；Result 卡片的截断摘要不能替代精确值。
5. 摘要使用“conversation + 已覆盖的有序 Run／事件边界 + 来源版本 + 摘要器版本”定位，增量覆盖；新的纠正、删除、权限变化使受影响投影失效。旧记录无摘要时可从原文重建，不要求重写旧事件。
6. 摘要如需持久化，走现有数据库 schema／迁移机制，覆盖 SQLite、PostgreSQL、TiDB；作为可重建派生数据保存，不能创建第二份授权状态。并发更新检查来源版本，旧摘要不能覆盖新边界。
7. 不要求每个用户回合都新增模型调用。首先复用已有意图／授权结构，仅在预算与历史增长实际需要时生成或更新摘要，并计入总成本。
8. 回归必须包含：约束位于第 1,500 字符之后、目标早于第 8 个 Run／第 16 条消息、随后纠正约束、旧结果被质疑或替代、重启后继续、多用户隔离及并发消息。

历史读取范围仍受当前用户和会话授权限制；缺乏足够历史时显式说明范围或请求业务澄清，不让模型猜测被裁掉的要求。

## 9. 完整历史前缀复用的后续条件

只有固定指令前缀的实测收益仍不足时，再研究将动态 Runtime 状态放到历史之后。这不是首期交付，也不把现有 `user-envelope` 改为全局默认。

准入条件为：目标供应商能保留服务端指令的权威和当前位置；Chat 与 Responses 均有最终发送体证据；当前状态始终在下一步推理前生效；不干扰最后用户消息定位和 encrypted reasoning continuation 插入逻辑。

若供应商将所有高优先级消息统一折叠到 instructions 前部，则不能宣称通过尾部 developer/system 消息获得完整历史缓存。没有可信的尾部表达能力时保留 `stable-prefix-v1`，接受其收益边界。

如果未来采用新布局，须独立版本化、协商和验收。权限撤销、用户纠正、陈旧状态冲突、工具撤回和注入式历史必须逐项覆盖；不为缓存命中降低 Runtime 指令权威。

## 10. 文件改动与消费链清单

| 实施点 | 预计涉及文件 | 必查消费路径 |
| --- | --- | --- |
| 新分段／usage／日志可选契约 | `packages/agentloop/src/runtime/contracts.ts`、`src/index.ts` | 自定义 ModelAdapter、导出的类型、Local／Cloud 代理、新旧版本 |
| 唯一分段构建与容量预算 | `context-assembler.ts`、`agent-loop.ts`、`dynamic-prompt.ts` | Skill 生命周期、工作集、读取窗口、完成修复、恢复 |
| 编码、估算、usage 和供应商参数 | `prompt-protocol.ts`、`models.ts`、`model-provider-options.ts`、`model-provider-policy.ts`、`model-provider-transport.ts` | 两种协议、流式／非流式、opaque schema、reasoning continuation |
| 配置与能力 | `provider-registry.ts`、`model-configuration-schema.ts` | 模型级覆盖、配置导入导出、已知键列表、旧配置 |
| 请求诊断和呈现 | `model-streaming.ts`、`run-service.ts` 的模型事件呈现 | 无缓存字段的旧事件、Run 列表／详情、Desktop／Web 可读性 |
| Local Runtime | `packages/agentloop-local-runtime/src/configuration/local-model-configuration-store.ts`、`src/service/local-runtime-factory.ts` | 配置编辑持久化、本地模型、云端复用、内部摘要模型 |
| Multi Runtime | `apps/agentloop-multi-runtime/src/shared/model-proxy.ts` 及 profile 生产／消费位置 | profile 协商、请求校验、NDJSON usage、Router／Host／Local 链路 |
| 跨 Run 历史 | `run-service.ts`、`runtime-conversation-working-set-query-service.ts`、`conversation-intent-reconstruction.ts` | 意图解析、规划、执行、旧 Run、Result 绑定 |
| 下游安装包 | Data／HR／Report Agent 的依赖包与现有升级入口 | 编译后的 dist 与声明，而非仅仓库源码 |

现有 Multi Runtime `invocationFrom` 只做较浅的必填字段校验。新 sections 的校验和能力处理必须真正接入此边界；NDJSON response 的 usage 可选字段也需往返测试。HTTP `cache-control: no-store` 属于代理响应控制，与模型 Prefix Cache 是不同层，不能因此删除。

首期不需要数据库迁移；第五阶段若新增持久派生记录才单独迁移。所有新增配置、事件字段、类型必须可选，旧记录不补造缓存信息。

Data／HR／Report 当前使用 vendor tgz，仓库源码修改不会自动生效。验证时记录所装包、源校验和、锁文件和安装方式；只有经过授权的安装／重启和真实流程完成后，才能分别报告相应状态。

## 11. 测试、基准与验收

### 11.1 必须新增的契约回归

| 场景 | 必须断言 |
| --- | --- |
| 仅 snapshot/revision 改变，正文与目录不变 | 两协议真实发送体中固定规则／Skill 前缀完全不变，动态身份正确更新，Skill 不重复发送 |
| 撤权／Skill 内容更新 | 下一请求立即使用当前授权与正文；旧稳定段不能继续生效 |
| 只有工具偏好改变 | 可调用集合与 schema 不变；启用稳定目录后只改变动态偏好；具名调用与 strict 不变 |
| JSON／SSE usage | 缓存正数、明确零值、完全未报告、SDK 补零均正确区分；总量不被缓存量覆盖 |
| 新旧客户端／服务交叉 | 无字段继续用 legacy；支持声明决定布局；非法 sections 被拒绝；代理往返不丢 usage |
| 自定义适配器 | 不支持 sections 的旧适配器仍能从 content 得到完整上下文，无新增必需方法 |
| 预算与组成统计 | 同一实际布局参与估算、发送和诊断；不重复统计 legacy、sections、summary、Skill |
| 容量、摘要和恢复 | 当前窗口、原始 Result、精确标识、工具配对、失败回滚与空完成修复保持原契约 |
| reasoning／收敛 | encrypted continuation、不释放 native exchange、无工具收敛编码均不变 |
| 代理信任边界 | 非法调用者不能靠构造 sections／缓存引用改变服务端权限或读取其他用户内容 |

可扩展的现有测试入口：

```sh
node --test packages/agentloop/tests/context-assembler.test.ts packages/agentloop/tests/context-compaction-persistence.test.ts packages/agentloop/tests/models.test.ts packages/agentloop/tests/ai-sdk-provider-contract.test.ts packages/agentloop/tests/model-request-logging.test.ts
node --test packages/agentloop/tests/decision-context-lifecycle.test.ts packages/agentloop/tests/context-observation-identity.test.ts packages/agentloop/tests/execution-history-projection.test.ts
node --test packages/agentloop/tests/runtime-conversation-working-set-query-service.test.ts packages/agentloop/tests/conversation-reconstruction.test.ts packages/agentloop/tests/conversation-read-tools.test.ts
npm run build:kernel
npm run build:local-runtime
npm run build:desktop
npm run typecheck --workspace agentloop-multi-runtime
npm run test:local-runtime
npm run test:desktop
npm run test:multi-runtime:contracts
```

按阶段选择相关命令；第一、二阶段不需要为了写文档或布局修改运行外部业务数据库。正式实现还要运行 kernel/unit 相关完整入口，先记录已有失败，新增失败单列，不以旧基线全绿为前提，也不能用“已有失败”掩盖新增失败。

下游需在装入本次候选包的隔离验证环境执行类型检查与关键流程：

- Data Agent：语义查询参数／时间绑定、多轮修复、精确小值与大结果读取、原 Result 复用、图表／文件交付。不得为提高缓存率引入业务 SQL 规范化或重复取数。
- HR Agent：多轮条件、受权资料读取、Skill 更新、DOCX 交付与继续修改；没有真实连接器权限的流程标为未验证。
- Report Agent：长来源材料、历史约束、文稿／演示产物、旧 Run 续作与修订，核对目标和产物验收。
- Local／Desktop／Multi Runtime：本地模型和 Cloud 代理各至少一条流式关键流程，覆盖取消、重启恢复和旧配置。

### 11.2 真实供应商基准

比较 legacy 与 stable-prefix-v1，固定模型版本、配置、Skill、输入样本和工具结果版本，记录路由与供应商 request ID。采用多组独立、不透明的样本前缀，组内多轮真实复用；交错执行两种布局，分别记录首轮未知缓存状态和后续轮次。

不得声称能强制清空供应商全局缓存；所谓冷启动必须有可解释的实验隔离。模拟 HTTP 只证明发送契约，回放只证明输入与语义差异，两者均不能证明真实命中或价格收益。

建议至少 20 组配对样本，每组含 3 次以上后续请求；以完整样本组为统计单位给出分布。若 p95 或小幅差异不稳定，增加样本，不用单次最快结果做结论。

样本包括长 Skill／短历史、长工具历史、多 Skill 更新、工具 schema 改变、小窗口摘要、无缓存明细供应商。端到端业务样本与固定输入缓存实验分开报告，避免把模型决策差异误算成缓存效果。

### 11.3 验收条件与灰度门槛

正确性为硬条件：契约回归无新增失败、当前指令与授权无陈旧使用、精确读取与 Result 身份无退化、下游必验流程通过；访问不到的应用明确未验证。

首期工程完成条件：

1. 在稳定正文／目录不变的输入对中，固定段实际发送内容 100% 保持一致，snapshot 变化只影响动态区。
2. usage 的正数／零／未知区分及代理、旧事件兼容通过；真实未知值不展示为零命中。
3. 能生成按模型／阶段分组的缓存、时延和总成本报告，说明明细覆盖率与实验边界。
4. 对未知／不支持能力的供应商维持可用，并明确实际采用布局。

提升某模型配置默认布局还须满足：有真实缓存证据，且配对样本中端到端成本或首可见 Token 时延得到可重复改善，无质量退化。可先采用“成本或 p50 首 Token 改善至少 10%，p95 无超过 5% 的可信退化”作为工程决策目标；它是候选灰度阈值，不是实现承诺。样本误差覆盖这些差异时继续取证，不据此切换默认值。没有缓存明细且无法归因的配置暂不宣称缓存收益。

## 12. 分阶段提交与回滚

| 提交阶段 | 独立可审阅结果 | 进入下一阶段的条件 |
| --- | --- | --- |
| M0：基线与观测 | usage 存在性、请求诊断、离线统计脚本和真实基线 | 不改变 Prompt；统计可对账 |
| M1：分段与编码 | 可选 sections、唯一构建器、stable-prefix-v1、配置与代理协商 | 两协议发送体、旧适配器和代理兼容通过 |
| M2：消费与首期验收 | 工具顺序独立验证、下游包验证、真实供应商配对报告 | 硬契约和相关应用流程通过；按模型决定是否启用 |
| M3：供应商特性 | 目标供应商支持的 key／TTL／显式缓存映射 | 参数与真实 usage 验证、过期及租户边界通过 |
| M4：预算与压缩 | 全阶段预算检查、估算校准、必要的压缩余量策略 | 未新增语义丢失；总成本和质量有证据 |
| M5：跨 Run 历史 | 原文／约束／摘要／读取导航，必要的派生存储迁移 | 长历史纠正、原文读取、并发和历史兼容通过 |

布局回滚通过将模型配置切回 legacy，并恢复先前工具排序策略；不回滚或删除已提交的事实、Result、授权或 Run 事件。新增可选字段可保留，新旧服务按协商继续调用。若 M5 已持久化摘要，禁用派生摘要读取即可回到原始数据路径，不能为回滚删除用户历史。

每阶段交付记录必须写明：变更契约、实际发送布局、源码／包版本、执行的检查、既有与新增失败、真实供应商及下游结果，以及尚未执行的安装、重启、发布和用户验收。

## 13. 实现者执行顺序

1. 保存当前相关源文件和测试基线，确认现有 dirty 改动归属。
2. 完成 M0，优先修正零值／未知区分，并对照最终 wire 建立布局基线。
3. 按 M1 建立唯一分段来源；先让 legacy 内容保持一致，再实现稳定前缀编码。
4. 同步配置和代理，跑新旧交叉矩阵；不先修改用户默认配置。
5. 独立验证工具排序，完成 M2 的真实供应商及下游验收。
6. 先按已验证模型逐项启用，再依据测量推进 M3／M4；M5 单独评审与验证历史语义。

任何阶段发现正确值被变成空回执、当前指令被缓存旧版、旧输入被静默截断或证据来源丢失，都应在其来源到提示的第一个错误边界修复。不得用新增特殊回退、领域字段硬编码或更宽松的完成判定掩盖问题。
