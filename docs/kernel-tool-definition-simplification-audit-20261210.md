# AgentLoop 内核工具定义精简审查

日期：2026-12-10。范围：当前工作树的工具工厂、注册与模型编码，以及本地保存的模型请求。只做分析，没有修改内核定义、授权或默认策略。

## 1. 结论

**可以简化，优先处理长描述中的重复说明、动态预算混入工具定义，以及单个 schema 内的精确重复结构。** 内部执行元数据已经不发送给模型，不是本次减量对象。删除必需参数、弱化结构约束或隐藏工具，属于其他协议/目录改造，不能混入文案精简。

一份已保存的内核执行请求含 16 个工具，定义共 **33,557 字符**，其中工具描述共 **17,703 字符，约 52.8%**。这是历史合成完整 Run 的一个请求，不是 Data Agent 51 工具目录的分项，也不是全部应用的平均值。

## 2. 范围与可复现证据

- [清点与编码审查脚本](../verification/kernel-tool-definition-audit-20261210/audit.mjs)
- [分析数据](../verification/kernel-tool-definition-audit-20261210/analysis.json)

脚本从当前源码构造工具工厂，通过 ToolRegistry 生成模型定义，并用 mock fetch 捕获 Chat Completions 与 Responses 适配器最终 JSON。没有执行工具、数据库访问或外部网络调用。六次 SDK 编码 probe 使用合成输入；不证明供应商实际接受 schema 或模型调用质量。

当前仓库有其他任务的未提交改动。报告保留源码摘要；当前源码清点与历史模型请求分开，不把历史请求认定为已安装当前版本。字符数为 JSON 的 JavaScript 字符数，不是供应商 Token。嵌套 schema 的父项与子项不重复累计收益。

## 3. 模型究竟收到什么

`RuntimeTool` 的 `effect/executionMode/replaySafe/observation/preflight/parse/execute/source/requiresSkillActivation/executionDelegate/timeoutMs` 等，供宿主注册、权限、执行、观察及恢复使用。

`ToolRegistry.materialize()` 只投影 `name/description/inputSchema`，随后可能追加内容预算及 `_agentloopContext` 输入包装。独立规划/评估工具可另带 `strict`。模型适配器再编码成供应商 `tools[].function` 或 Responses function 格式。

因此缩减 RuntimeTool 的内部 TypeScript 类型不会减少模型输入，却可能破坏执行契约。正式工具名、参数、required、enum、类型/范围约束、严格模式及执行逻辑不能因为 schema 较长而随意删除。

## 4. 当前定义量化

按最大可组成选项清点 29 个定义，不代表每个 Run 同时授权全部工具。

| 工具组 | 数量 | 定义字符合计，未加数组分隔 | 描述字符 |
|---|---:|---:|---:|
| Core，含可选执行经验工具 | 15 | 30,287 | 16,819 |
| 可见目录 | 7 | 7,550 | 3,109 |
| Web | 2 | 2,382 | 1,894 |
| 文件登记 | 1 | 1,069 | 689 |
| 上传源 | 3 | 2,572 | 1,663 |
| Skill loader | 1 | 909 | 452 |

基准定义数组共 44,799 字符；追加写入预算说明后 46,145；观察出现后再加统一进度包装为 52,190。共享进度协议另在 Runtime 中出现一次，约 1,556 字符，不能漏算。

历史执行请求中较大项如下，均包含当时的进度包装/预算说明：

| 工具 | 定义字符 | 描述字符 | schema 字符 |
|---|---:|---:|---:|
| computer_run_command | 5,413 | 4,446 | 904 |
| computer_write_file | 4,018 | 3,508 | 448 |
| computer_read_file | 3,781 | 765 | 2,955 |
| computer_patch_file | 3,274 | 2,345 | 865 |
| convert_artifact | 2,250 | 1,500 | 691 |

Command、write、patch 描述较大，里面同时混有参数用法、权限/路径、工作流、结果解释和后续动作。很多说明源于真实回归，不能直接当废话删掉；需要判断必要规则由谁拥有、是否在多个位置重复、精简后模型在哪取得。

## 5. 优先候选一：写入预算和续写说明

`runtime/tool-content-budget.ts:43` 的 `projectBoundedToolDefinition()` 将动态输出预算数值和分块提醒拼进写文件 description。本轮构造的增量约 **1,346 字符**；预算从 4,096 调到 2,048 时，工具定义也变化，尽管工具名、schema、授权未变。

而同文件 `boundedAuthoringContext()` 已单独表达 budget、缩减状态、committedWrites、revision、精确 tail，以及截断/续写/未知效果规则。`agent-loop.ts` 在每轮装配该动态区。静态写工具描述、追加说明和 Runtime 之间存在明显交叉。

适合验证的改法：

- 工具描述保留稳定操作：相对路径、create/overwrite/append、无隐式分隔符、revision-bound patch、目标绑定及安全边界。
- 当前输出预算、已提交位置及恢复状态由现有 Runtime 动态块提供。
- 同一条分块/续写规则只维护一个完整权威来源，直接用法仍在工具附近清楚呈现。

这能减少重复表达并可能使预算变化不再改变工具目录。**不能简单删除 1,346 字符就算全请求节省**：必须核对 Runtime 是否已有必要说明、是否新增相等或更长内容，以及模型分块/精确续写/截断恢复是否仍正确。Schema 稳定也不等于真实 Prefix Cache 命中。

## 6. 优先候选二：长描述按职责收敛

`computer_run_command` 描述 4,446 字符，是单项最大。应逐句区分：

- 工具必要用法：command 与 args 分开、不通过 shell、支持的 cwd 和文件参数路径、timeout、输入声明及返回读取。
- 执行/证据边界：未知效果、不可盲重放、fileChanges、computationInputs 与输出绑定的适用范围。
- 当前 Run 信息：本次可用根、授权和目标，来自 Runtime。
- Skill 方法：领域流程和质量检查，来自实际加载的 Skill。

Command/write/patch 等共同规则可减少重复，但不能把未必加载的 Skill 当作通用工具规则的替代来源。也不能把所有说明挪进 system 就宣称节省。需要保证每条仍有效的关键用法在模型实际请求中可见，且不形成另一份全局重复清单。

本地只改两个描述的审查候选（write、search），工具名与 schema 完全不动。在两种 SDK 的最终编码中各减少 **3,009 字符**；29 工具完整目录约减少 **5.7%**。这仅证明编码可减、参数结构不变，**尚未证明文案保留全部语义或模型选择质量不退化**，候选不作为可直接部署的实现。

## 7. 优先候选三：单个 schema 内精确复用

`computer_read_file` 的 JSON `queries.items` 与 `resume.items` 深度完全相同，每份 828 字符，包含 pointer 与分页单位定义。将它们改为工具内部 `$defs/query` 与两个本地 `$ref` 后，基础 schema **2,800 → 2,039 字符，少 761（27.2%）**。

两种 SDK 的 mock 最终 JSON 都保留本地引用。但供应商接受的 JSON Schema 子集、strict 模式、不同模型的调用生成能力尚未验证。若不支持，应显式沿兼容路径内联，不能跳过校验或省掉 resume 字段。

不同工具间没有通用的跨 function `$ref` 根。源码共用对象/函数只减少代码重复，不保证供应商 JSON 变短；不能把两个工具各自内联的公共 schema 当作已经实现线上共享。

## 8. 后续候选：规划和评估 schema

历史 `submit_assessment` schema 为 11,118 字符，其中相同的 evidenceRefs 结构（631 字符）出现 4 次，另一结构（601 字符）出现 2 次。局部定义复用可能有收益，但其 `strict:true`、正式评估结果、checkpoint 与历史解析契约使验证要求更高，应晚于小范围只读工具。

历史 `resolve_conversation_turn` schema 为 12,484 字符，没发现相同的大对象重复；不是仅删描述可解决。当前 Plan draft v1/v2 schema 分别约 5,593/6,168 字符，也不能把正式必需语义当作多余字段删除。Plan 与 repair 继续独立设计，精简不放宽准入或改变用户要求。

## 9. 已有共享与合理动态变化

`decision-context-transport.ts` 已将完整 `_agentloopContext` 协议放在 Runtime 一次，只在每个工具中提供轻量 native 包装。不能把完整协议又乘工具数量，误报潜在收益。

历史执行请求从首轮 33,557 到后轮 34,405 字符，16 个 schema 各增加 53：首次有观察后加入 `updates` 数组类型。当前 29 工具 census 中对应增量 1,537。它是按观察状态开放的当前能力，不是无理由的随机变化。若研究固定 shape，也要保证更新准入、action 绑定、无证据时不能伪造事实等约束，不只为缓存固定旧目录。

工具隐藏/裁减、顺序改变、改 strict、toolChoice、合并具名 Skill action 或统一为字符串参数，都属于独立目录或协议策略变更。本次不建议顺手实施。

## 10. 实施优先级与兼容范围

1. 先完成长描述的逐条职责矩阵，记录必要规则和重复载体。
2. 先试写入预算的静态定义/动态状态分离及描述收敛，不改输入契约、执行与授权。
3. 小范围试读文件本地 schema 精确复用；通过真实提供商兼容后才考虑使用。
4. 再处理 Command/patch 描述；复杂参数、HIL、Plan、Assessment 必须单独验证。

影响到所有使用核心工具的宿主：Data Agent、Multi Runtime 通用/报告 Agent、Desktop/Local Runtime，以及使用该公共包的其他 App；不包括本次明确排除的独立 ReportAgent 案例分析。源码改动前检查版本与实际消费路径。外部 MCP 的 schema/描述由来源拥有，不能在内核盲目重写。

首期至少验证：

- 工具名/参数/parser、授权及 Skill 激活/撤权、direct/delegated 入口保持。
- 命令参数、路径根、文件写入/追加/补丁、截断和未知效果恢复、登记交付真实流程保持。
- 文件/Result pointer、分页单位、NULL/缺失、schema refs 与严格类型约束保持。
- HIL、独立 Assessment、旧 Run/调用参数、旧 host/代理兼容保持。
- Chat Completions 与 Responses 的最终 tools、messages/instructions/input、尾部权威、reasoning continuation 与估算一致。
- 固定模型、问题、Skill、授权及数据，比较工具选择、参数正确性、质量、轮次、全请求/全 Run 输入和缓存 usage 覆盖。说明移到 Runtime/Skill 的新增量同样计入。

相关回归入口：`prefix-cache-contract.test.ts`、`history-prefix-contract.test.ts`、`tool-registry.test.ts`（以当前实际测试文件为准）、输出截断/文件写入修复/命令与 Skill action 测试、`prompt-prefix-proxy.test.ts`，以及受影响宿主 typecheck 与用户流程。

本节记录的是初始审查阶段。后续实施与真实探针结果见下节，仍需结合其验证边界判断是否可推广。

## 11. 实施与真实探针更新

截至 2026-12-10，当前工作树已实现此前优先候选中的两类改动：`computer_read_file` 在工具内部用 `$defs/jsonReadQuery` 精确复用 `queries.items` 与 `resume.items`；`computer_write_file` 和 `computer_search_text` 描述已收敛，并把动态输出预算留在 Runtime context。`convert_artifact` 描述保留了 generic acceptance 工具入口，避免精简时丢失下一步操作提示。以上是当前源码状态，不代表已发布或已安装到下游应用。

真实供应商探针使用 Data Agent 已配置的 `deepseek-v4.1-flash`，只发送合成路径、合成任务和 `computer_read_file` 定义。最终 HTTP 请求保留局部 `$ref`，供应商成功返回工具调用；返回参数经当前内核 `tool.parse()` 接受。工具没有执行、没有读取文件、没有数据库访问，也未更改应用。证据见 [探针脚本](../verification/kernel-tool-definition-live-probe-20261210/probe.mjs) 与 [parser 核对结果](../verification/kernel-tool-definition-live-probe-20261210/result-parser-checked.json)。

该探针**不证明模型选择质量无退化**：提示要求选择 `/schema`，模型给出语法有效的 JSON Pointer `/`，所以 `requestedSelectionHonored=false`。按 RFC 6901，空字符串 `""` 才表示文档根，`/` 选择名为空字符串的顶层属性；这次是有效但不符合请求的选择。此前一次探针还观察到模型未返回可选的 `resume`；修正探针提示后不再要求生成 `resume`，但 `/schema` 选择偏差仍在。协议接受与参数可解析已经成立，精确选择质量仍待专门对照，不能因 parser 通过而算作业务正确。

本地回归 `computer-tools.test.ts` 直接调用 Chat Completions 与 Responses 两种模型适配器，通过 mock HTTP 捕获最终请求体，断言两协议都完整保留 Runtime schema（含 `$defs` 和两个同根 `$ref`），并验证根指针参数通过 Runtime preparation/parser。`ai-sdk-provider-contract.test.ts` 23/23 通过；`npx tsc --noEmit -p tsconfig.json` 通过。完整 `computer-tools.test.ts` 为 81/84；剩余三项失败是工具授权拒绝码断言、append 缺失路径错误细节断言和 visible-directory 授权行为，未由本次 `$ref`/描述候选覆盖，需在相关内核改动上单独排查，本次不报告该文件全通过。

这项验证不覆盖包发布/安装/重启、Desktop/Local Runtime、Data Agent 或 Multi Runtime 的应用级关键流程，也没有固定模型采样开展精确选择的 A/B。真实调用仅证明当前供应商对该 schema 的基本接受和 parser 边界，不足以批准把更大 schema、strict schema 或 Plan/Assessment schema 一并改成 `$ref`。后续推广仍按宿主兼容、模型质量、旧 Run/代理回退和应用真实消费路径分别验收。
