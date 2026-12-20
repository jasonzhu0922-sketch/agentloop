# 工具扩展顺序修复（2026-12-18）

## 改动前结构与目标

913c8ebb 的执行工具数为 13→17→17→3。13→17 时原工具定义未变，四个后续可用的工作区工具按注册位置插入，SDK tools 共同前缀下界仅 4,096 字节。17→17 的整个 26,620 字节 tools 完全一致。目标是在当前授权/当前工作目录内，扩展时保持上次已提供且仍可用的工具次序，新增项只追加；撤权立即删除，schema/Skill 更新立即采用新定义。

| 阶段/项 | 正式来源及生产者 | 当前发送/重复项 | 目标与消费方 |
| --- | --- | --- | --- |
| Execution 工具候选 | ToolRegistry、当前 grant、Step admission、Skill 与输入绑定 | 每轮按注册顺序重新筛选；方法、工作变更和候选控制在其后拼接 | 继续用这些拥有者确定候选及定义，不缓存权限、schema 或另一套目录 |
| Execution 调用 schema | runAgentLoop 最终工具拼接 | 新工具在注册位置插入，可能打断原工具前缀 | 拼接完成后按上次模型请求的工具名称次序呈现当前候选，新增项按当前候选顺序追加；估算、准入名字集、发送使用同一排列 |
| 有序观测 | PromptCacheDiagnostics，从 SDK HTTP 前的 tools 派生 | entries 先按名称排序，无法直接核对原有工具相对位置 | entries 保留有界 wire 顺序并显式标明；集合/定义摘要继续按名称规范化；不存正文或凭据 |
| Resolver/Planner/Assessment/Recovery | 各自已有工具范围与正式拥有者 | 本次不改选择与阶段接口 | 保持现有行为，验证通用诊断及模型适配器消费 |

模型继续选择合法工具与业务参数；顺序由 Runtime 确定，不增加模型声明。上次名称数组是本次 runAgentLoop 调用中的短暂呈现元数据，来自上一模型 invocation，结束时失效，不持久化、不恢复旧权限，也不声称供应商收到。初次请求沿用当前候选顺序；移除后重新准入的工具当作新增项追加。历史 Run、宿主重开及跨 Step 不新增顺序状态协议。

## 兼容性与验证计划

公共 API、工具名、业务 schema、grant/admission、Action/Result、消息角色、布局配置与默认值均不变。Local Runtime、Desktop、Multi Runtime、data-agent 通过内核执行器消费；data-agent 的独立 vendor 包必须与候选消费分开记录。entries 顺序属于诊断视图，增加 entryOrder=provider_wire 区分旧记录；不按旧记录补造顺序证据。

先复现 13→17 的 SDK HTTP 前缀断裂，再验证 Chat/Responses、默认/规范历史投影、schema 更新、立即撤权与重新准入、17→17 稳定、偏好/awaited 重装配及有序指纹。随后构建隔离候选，验证代理、配置重开与应用消费。真实模型功能和缓存 usage 单独记录；未完成实际对照前不宣布缓存收益。

## 实施结果

- runAgentLoop 在控制工具拼接完成后排列本轮候选：上一 invocation 中仍存在的名称按原次序排列，其余当前候选按注册筛选结果追加。只有名称次序留在当前调用内，定义与权限仍来自本轮 materialize；schema 更新、授权撤销、Skill 变化和阶段裁剪立即生效。
- 未在初始化/awaited 装配时提前提交次序；只有构造实际模型 invocation 时更新上一名称数组。未收到、未完成及未正式提交的事实边界保持独立。移除后重新出现的工具追加，不恢复旧定义。
- PromptCacheDiagnostics 的 entries 改为实际 SDK tools 顺序，增加 entryOrder=provider_wire；集合与定义摘要仍按名称规范化，因此 order_only、membership_changed 与 definitions_changed 的判断保留，256 项上限与 unknown 覆盖继续生效。
- 未修改模型参数、供应商角色/布局、工具选择权限、当前阶段范围、实际工具语义、完成判定、未知效果保护、历史释放或默认布局。此实现不保证跨宿主重开/新 runAgentLoop 调用的顺序延续，也不为缓存保留被阶段裁剪的工具。

## 实际验证

| 边界 | 检查 | 结果 |
| --- | --- | --- |
| 新失败回归 | 首版 4 个 SDK/projection 扩展用例和 1 个有序诊断用例 | 修复前 5/5 失败，均复现工具插入/缺少有序观测 |
| 新结构回归 | Chat/Responses × canonical/current 历史投影 × 有/无 Runtime 工作控制，加有序指纹 | 9 通过；真实 SDK HTTP tools 为 13→17→16→17→17；原 13 定义及前缀保留，schema 更新生效，撤权删除，重新准入追加，后续 17 完全一致 |
| 已有顺序回归 | 偏好变化、awaited 重装配、awaited 撤权 | 3 通过 |
| 内核相关消费 | Prefix Cache/history、来源呈现、前次 Runtime 顺序、执行器、工作切换、decision context、Skill 目录和阶段工具范围 | 272 通过 |
| 应用候选消费 | Multi Runtime 真实 HTTP 代理、Local Runtime model-settings（含重开）、Desktop conversation | 71 通过 |
| data-agent 候选消费 | runtime-prompt-layout、phase-context、run-settings-integration | 7 通过，未替换 vendor 包 |
| 类型与构建 | 当前内核 noEmit、冻结基线/候选构建、新回归 noEmit、Local/Desktop/Multi/data-agent 对候选声明的类型检查 | 全部通过；Multi 包括当前 src/tests/report-agent；隔离消费图统一直接 dist 与包导入的类型身份 |
| 真实模型 | 当前 Router revision 8，deepseek-v4-flash / deepseek-v4.1-flash；隔离基线和候选各一例 | 两例首次选择均为 prepare_records→sum_records→save_report，汇总 total=48、unit=CNY 正确，均 4 次模型请求，未出现修正 |

本次共 **362 项相关回归通过**（284 内核、78 消费方），不是完整测试套件。新回归已接入 kernel 标准入口。新增/修改行无尾随空格；独立补丁已做 reverse --check，保留主树其他改动。

SDK 夹具中原 13 个工具保留的精确 tools 数组正文为 17,864～20,505 字节（协议/控制/历史投影不同）；末尾数组闭合符随追加变化，工具元素和已有定义保持一致。此项证明 HTTP 编码结构，不证明供应商内部 Token 排列或缓存命中。

## 真实模型 usage 与边界

| 隔离版本 | 请求数及工具数 | 输入 Token | 缓存读取 | 未缓存输入 | 13→17 原工具前缀 |
| --- | --- | ---: | ---: | ---: | --- |
| baseline | 4 次，13→17→17→17 | 21,311 | 5,120 | 16,191 | 未保留 |
| candidate | 4 次，13→17→17→17 | 20,591 | 10,624 | 9,967 | 完整保留 |

原始 usage、逐请求有序哈希、选择与检查见 [live-results.json](../verification/tool-order-append-20261218/live-results.json)。两个正式工具交付为 [baseline-report.json](../verification/tool-order-append-20261218/baseline-report.json) 和 [candidate-report.json](../verification/tool-order-append-20261218/candidate-report.json)。两份冻结源码只在 agent-loop.ts 和 prompt-cache-diagnostics.ts 不同，清单见 [source-manifest.json](../verification/tool-order-append-20261218/source-manifest.json)。

这只是一个合成计算任务的真实模型选择/交付探针，先 baseline 后 candidate，缓存热度、服务调度、模型输出和动态 Runtime 内容未受控，不构成缓存收益的因果 A/B。不能将 usage 差额外推到 PDF 任务、费用或业务验收；未重放 913c8ebb 或未知效果。后续仍需对正确业务交付做足量交错对照，报告未缓存输入、修正、总耗时和质量。工具顺序的结构保证与真实缓存收益分别验收。

## 交付状态

- 本次独立补丁：[implementation.patch](../verification/tool-order-append-20261218/implementation.patch)。
- 测试/类型检查摘要：[checks.json](../verification/tool-order-append-20261218/checks.json)；应用及内核日志保存在同目录。
- 仅完成源码及隔离候选。未安装、未重启、未发布；data-agent 已安装的 vendor 包未更新。当前运行服务不会自动采用本次顺序修复。
