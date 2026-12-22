# 单 Run 多轮前缀布局优化

本地实现完成，范围为 AgentLoop 的 `history-prefix-v2` 执行布局。没有增加模型调用、改变阶段决定权、工具执行顺序、业务方法或交付标准；不涉及 data-agent 或跨 Run 复用。未重启 Runtime、未部署、未发起真实供应商调用。真实模型质量与缓存收益由用户手动验证。

证据目录：`verification/run-prefix-layout-20261222/`。工作树原有的其他修改未纳入本次改造。

## 已有实现与本次边界

已核对以下已有路径，没有重复建设：

- `prompt-protocol.ts`：history-prefix-v2 已将当前 `currentPlanStep` 的工作、验收标准和 evaluationContract 放在历史前，将当前执行绑定及实时状态留在高优先级尾部。
- `execution-context-policy.ts`：已有通用 `runtime.execution-guidance` 和选定 profile 的稳定段。
- `context-assembler.ts`：已有当前决策说明、工作集说明、决策协议和精确 Skill 正文的前置；Skill 身份、加载状态、最新工作集与 Result 继续更新。
- `conversation-resolution.ts`：已有 Resolver 目录描述前置；本次未修改。

本次只把 execution_context 中仍和状态一起编码的生产者固定规则分成 `execution_guidance` 根，复用现有 `runtime.base.historyPrefixV2.stableContent`，再接已有的当前工作根。没有新增布局版本、配置或代理字段。legacy、stable-prefix-v1、history-prefix-v1 的原表示和默认布局保持不变。

## 样本的正式记录

实际在本地 Redis `agentloop-runtime-state:native-v2` 找到用户指定 Run。仅使用 SCAN、ZRANGE、HGET，只读获取指定样本的正式事件。未访问文件正文、重放工具或重跑业务。`samples.json` 仅保存有界发送诊断、计数、哈希和 usage，没有保存 Prompt、私有正文或凭据。

两条 Run 均采用 history-prefix-v2，所有执行请求的最终发送核对均为 wireVerified=true，工具与稳定指令的指纹在各自 Run 内保持一致。

| 执行请求 | feb3e7ca 拆分 | 10530f08 合并 |
| --- | --- | --- |
| 执行轮数 | 5 | 3 |
| 稳定 instructions 字节 | 每轮 45,387 | 每轮 43,814 |
| 工具定义字节 | 每轮 26,126 | 每轮 24,367 |
| 动态尾部消息字节 | 40,063 / 46,734 / 47,491 / 52,607 / 56,152 | 35,584 / 40,748 / 45,781 |
| 原生历史字节 | 1,295 / 13,330 / 15,890 / 20,031 / 25,740 | 1,139 / 1,139 / 6,747 |
| 历史条目数 | 3 / 6 / 8 / 10 / 14 | 3 / 3 / 7 |

以上是实际 SDK HTTP 编码组件的 JSON 字节，不能作为 Token 数。工具、instructions、历史、尾部是不同组件；runtimeWork/runtimeDynamic 等类型化分项是子组件，不能与上述组件重复相加。

### 每轮最早变化的证据边界

- 拆分：后续四轮历史均为 append，保留的旧历史条目全部相同。因此按模型消息顺序，最早变化在旧尾部原来所在的位置，那里先插入新的历史交换，之后才是最新尾部。orderedPrefix 的共同前缀下界依次为 46,080 / 58,368 / 60,416 / 64,512 字节。单独比较尾部，共同前缀下界为 13,312 / 14,336 / 15,360 / 15,360 字节。
- 合并：第 1→2 轮历史完全相同，orderedPrefix 的 44,965 字节完整保持，最早变化落在尾部；尾部共同前缀下界为 11,264 字节。第 2→3 轮为历史追加，orderedPrefix 共同前缀下界为 44,032 字节，尾部共同前缀下界为 10,240 字节。
- 历史诊断采用 1,024 字节分块，只保留共同前缀下界和指纹，没有完整请求正文。不能把这些下界称为精确首变字符，也不能据此断言某一历史字段占用了多少字节。本次没有伪造历史发送体。
- 本地离线最终发送体能精确比较：同一夹具的首变尾部来源为生产者 `workspace.root`。Chat 基线/候选的消息 JSON 字节位置为 3,132 / 1,982，Responses 为 3,178 / 2,028。首变位置变早是前面的固定规则被移走，不表示可复用前缀缩短。

## 目标结构、拥有者与继承

| 内容 | 正式/类型化来源 | 当前消费者与布局 | 本次处理 |
| --- | --- | --- | --- |
| 系统规则、profile、精确 Skill | 原 system/profile/Skill 装配 | 编码器稳定头部 | 复用既有路径 |
| 工作、验收标准、evaluationContract | 正式 Plan 的 currentPlanStep | v2 当前工作根，历史前 | 原路径保留 |
| 文件生产、来源读取、交接、阶段规则 | execution-context-policy 的 supporting 字段及 stage assembly 的目录说明 | 新 execution_guidance 根，历史前 | 只移动既有选定文本，不重新决定方法 |
| 当前执行绑定、目录/Skill 根、用户权威、已确认选择 | 正式绑定、当前 grant/authority、stage assembly | execution_state 尾部 | 每次更新，不前置为固定规则 |
| 依赖状态、Result 身份/版本/范围、精确内容、当前进度、纠正 | 原 Plan/Action/Result 与 ContextAssembler 当前视图 | 动态尾部及保留的原生历史 | 不冻结、压缩或删减 |
| Resolver、Planner、Assessment、Recovery | 各阶段原正式输入 | 原生产者与消费者 | 不修改职责、调用及选择 |

固定规则路径仅指向本生产者及可信阶段装配中已知的规则字段。没有按字段名称递归搜集所有 instruction，没有分析最终 Prompt 来推断来源；来源正文、用户输入、Result 内的 instruction 和宿主追加继续作为原始事实处理。当前工作、来源绑定与权限无需模型重复声明。

规则每次由当前选定视图重新生成。适用条件或正文改变时允许前缀重建；撤销 Skill 根或切换到不需要文件产出的工作时，对应规则立即移除。Skill 命令根及命令使用权限仍留在实时状态中。

### 引用、来源和旧代理

三个 JSON 根分别编码：execution_guidance、既有 execution_context 工作根、execution_state。局部共享引用只能在本根解析；验收条目与其 criterionRef 锚点仍同处工作根。规则拆分不建立新事实源，不改变原 source identity/version/scope/selection，原阶段 needs 及瞬态来源映射继续使用既有载体。

可信 `bindStageContextSection` 交接后的 ContextAssembler 重装配也调用同一个 renderWorkSplit，避免首轮分段、后续又恢复混装。完整 legacy 来自同一份完整类型化视图；离线 A/B 在实际重装配后核对为逐字节相同。新代理继续传递既有 sections，旧代理收到完整 legacy 并报告 peer_legacy_only；JSON 代理丢失进程内来源证明时仍报告 unknown，不补造细粒度覆盖凭据。

## 布局收益、实际 usage 和动态增长分别报告

### 可复用前缀：离线相同输入 A/B

基线为 Git blob `7b2263804d9be8941f953a4b60aa498941753c95`，只替换执行视图生产者；其余源码、输入、模型适配器及工具定义一致。通过实际 Chat/Responses 适配器捕获最终 HTTP body，fetch 返回无 usage 的合成响应，没有访问供应商。

| 最终发送指标 | Chat 基线→候选 | Responses 基线→候选 |
| --- | --- | --- |
| instructions 原文字节 | 7,273 → 10,039 | 7,273 → 10,039 |
| 第一轮尾部消息 JSON 字节 | 7,185 → 4,499 | 7,233 → 4,547 |
| 第一轮最终 HTTP body 字节 | 14,861 → 14,996 | 14,949 → 15,084 |
| 工具定义 | 相同 | 相同 |
| 完整 legacy | 逐字节相同 | 逐字节相同 |

每轮尾部减少 2,686 字节；前置指令增加 2,766 字节。封装和转义使总发送体增加 135 字节。这是把规则从动态尾部移入可复用区域的布局优化，不是压缩或 Token 节省，也不是对原始 PDF Run 的重放测量。前缀规则/工作/Skill 正文相同才具备复用条件；供应商内部工具和 Token 排列、缓存寿命等不由布局证明。

### 实际 usage：仅历史样本，均 reported

| 样本 | 执行输入 Token | 缓存读 Token | 执行加权命中率 | 排除首轮后的加权命中率 |
| --- | ---: | ---: | ---: | ---: |
| feb3e7ca | 167,250 | 88,064 | 52.65% | 57.08% |
| 10530f08 | 83,612 | 38,400 | 45.93% | 62.71% |

这些是原 Run 的供应商 usage，不是新布局收益。候选尚无真实 usage，离线响应为 unreported，不能按零命中处理。没有设置或承诺某个命中率。

### 必要动态信息与增长

样本尾部总增长分别为 16,089 和 10,197 字节；原生历史增长分别为 24,445 和 5,608 字节。新增正式 Action/Result、精确结果、当前工作集、覆盖范围、来源版本、权限与纠正仍须在下一请求生效。它们不能因影响前缀而被移入冻结内容或从请求删除。

源码链路已确认这些信息由当前视图和真实回执生成。本次只迁出明确的固定规则，没有把全部样本增长都认定为必要，也没有足够历史正文将每个增长字节归因到具体字段。新增正文释放、结果压缩、历史裁剪和调用次数优化均不在本次范围。

## 回归及消费方兼容

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| 内核构建 | 通过 | kernel-build.log |
| Resolver / Planner / Local Runtime 构建 | 通过 | resolver-build.log / planner-build.log / local-build.log |
| 内核布局、上下文、引用、缓存观测 | 179/179 | kernel-regressions.log |
| 执行循环、模块边界、Skill 准入及输入测量 | 178/178 | execution-regressions.log |
| 加强后的布局专项 | 18/18（包含在上述布局集合内） | layout-regressions.log |
| Multi Runtime 新旧代理、两协议、设置和产物投影 | 35/35 | multi-regressions.log |
| Local Runtime 执行、配置重开、能力目录 | 30/31 | local-regressions.log |
| Desktop 会话和模型设置 | 61/61 | desktop-regressions.log |
| Multi Runtime / Local Runtime / Desktop 类型检查 | 均通过 | multi-types.log / local-types.log / desktop-types.log |
| 同输入离线最终发送体 A/B | 通过 | layout-measurements.json |

相关自动回归合计 483 项通过、1 项失败。Local Runtime 的 `shared Factory carries configured MCP knowledge into a reply without invoking services` 以 INTERNAL_ERROR 失败。独立测试进程用原布局 Git blob 替换唯一改动模块后，同项同样失败；加载器明确记录了基线重定向，见 local-inventory-baseline.log。未修改该能力目录逻辑，其根因未在本次任务中确定；不能宣称 Local Runtime 整体业务验收通过。

新增回归覆盖规则仅发送一次、稳定头部不含动态权限、精确来源及宿主纠正保留、真实重复来源触发本根引用且身份独立、Skill/工具撤权即时生效、换工作时规则移除、Chat/Responses 尾部权威与最终 HTTP、完整 legacy、新旧代理协商及代理来源覆盖 unknown。既有执行回归检查工具顺序、正式提交、交付和重开消费，没有新增模型维护轮次。

公共 API、类型导出、业务工具名称/schema、配置默认值、事件/持久化和产物交付协议没有变更；无需应用字段迁移。影响集中在使用既有 v2 分段的内核及模型代理消费者，已按上述路径验证。data-agent 不在本次验证范围。

## 手动验证入口

用户重启待验证的 Runtime Host，使其加载本地已构建的候选内核后，正常新建 PDF 拆分/合并任务。逐轮比较实际 instructions/tools 指纹、历史追加或重建、动态尾部和原始 reported usage，同时检查任务结果、工具顺序及正式交付。不要重放历史写动作或据合成字节测量推断真实命中率。当前运行服务尚未由本次任务重启。

只读样本摘要可用 `node verification/run-prefix-layout-20261222/inspect-samples.mjs` 重新生成；离线布局 A/B 可用 `node verification/run-prefix-layout-20261222/measure-layout.mjs` 复验。
