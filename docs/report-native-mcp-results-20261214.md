# Report 改回 Runtime 原生 MCP：修复与验证

## 问题与修复边界

2026-12-14，`runtime-report-06/07` 在构造 RunService 时因 `AGENTLOOP_MCP_TOKEN` 退出。管理端注册、Agent 绑定、`loadHostIntegrationTools → platformTools → RunService.tools` 的路径已经存在；错误发生在额外的 SkillMcpBridge 将本地令牌塞入仅允许非敏感变量的 `computerCommandEnvironment` 时。

按用户确认的方向移除桥接，不放宽内核敏感变量检查，也不引入凭据文件或新 MCP 注册路径。本次没有修改内核源码。Runtime factory 继续合并原生平台工具，保持现有管理端配置和当前绑定印记校验。

## 当前消费契约

- 四个 Report Skill 的 prepare 动作按领域请求和已有正式 Results 声明精确 MCP 调用参数；模型从当前授权目录选择同一服务的原生工具并原样传参。准备动作不声称数据已经取得。
- v2 报告叶绑定所选 Skill，并使用已有 `authorized_tool_use` 方法调用当前 Run 授权目录中的 MCP、`read_result` 和 `materialize_result_json`；Skill 绑定本身不额外授予外部工具权限。领域参数及业务计算不进入内核。
- Runtime 原样物化正式 MCP Results。生成动作新增必填 `input-file`，声明为 `immutable_workspace_artifact`，具名调用使用 `@workspace/...json`。Python 不读取 MCP URL/token、不创建连接、不重新获取业务数据。
- 单个物化 bundle 最多 32 个 Result。更大集合使用现有物化动作的正式回执 Results 组成索引 bundle；脚本在工作区内按回执的路径及 SHA-256 精确读取子 bundle。修改过的子文件、跨工作区路径和超出索引容量均明确失败。
- 来源按原始操作、业务参数和原生工具身份匹配；组织 selectionToken 遵守服务现有脱敏契约，组织代码、月份、指标及业务范围继续精确匹配。同请求的冲突结果不按文件顺序选择。零、false、null 和中文保持原值。
- 大结果只消费同一服务、同一 dataset 身份和范围的正式读回 Results，核验完整长度与 SHA-256；缺块只返回具体 `report_data_read` 需求，不重新取数。回执保留实际消费的原生 Result refs。
- 原生失败不能退化成 missing 并自动重取。需要保留原有领域部分失败处理时，用 `read_result(view=producer_exchange, pointer="")` 取得完整、无 gaps 的正式调用配对，并与失败 Result 一起物化。`ready_with_source_failures` 只说明输入失败可归因，不是成功证据；生成器仍按原有 failed/partial 语义处理，保留 requestId 和 Result refs。参数映射缺失或旧宿主只能提供投影时，明确报告数据源失败。

## 已执行验证

证据目录：[`verification/report-native-mcp-20261214`](../verification/report-native-mcp-20261214/summary.json)。

| 验证 | 结果与覆盖 |
| --- | --- |
| 应用回归 | 26/26：管理端 MCP 集成、原生工具 Host 启动、绑定撤销、模块打包与真实装配、源码发布包刷新、SQLite v1/v2 宿主重开、两个供应商协议的 v2 规划和发送体 |
| 内核既有契约 | 39/39：Result 物化与伪造 bundle 拒绝、stable/history prefix 契约；没有修改或重建内核 |
| Python Result 读取 | 13/13：精确值、作用域与类型、同源完整读回、缺块、hash 错误、冲突结果、旧凭据不恢复联网、可归因／不可归因失败、企业财务 partial HTML、索引文件版本 |
| HR 数据回执 | 5/5：固定指标、范围、正式原生来源身份、无来源失败与既有数据回执 |
| multi-runtime 类型检查 | 通过 |
| 打包后实际消费验证 | fixture MCP → 原生工具 → Runtime Action/Result → 真实物化工具 → OS 沙箱 Python → 报告产物；预付 1 个 DOCX、禁入 3 个 DOCX、企业 HTML、HR HTML 均成功，11 次 fixture 上游调用；撤销绑定后取数和读回均在访问上游之前被拒绝 |

最后一项由 `scripts/verify-report-data-mcp.ts` 驱动，使用实际 MCP loader、当前绑定 guard、Runtime Action/Result 仓库、物化工具和 OS 沙箱。它不是完整真实模型 Run，也不是独立 Assessment/正式发布/网页下载验收。没有访问真实业务 API，没有使用生产业务数据。

## 升级与未验证边界

- 内核公共 API、敏感变量规则、正式 Result 格式、管理端注册与 Agent 绑定配置均保持原样。未改模型布局默认值或新增上下文生命周期策略。
- Report 生成／数据消费动作新增必填输入，旧的脚本 URL/token 路径被有意移除。旧调用方需先经原生 MCP 与物化动作取得证据，再传 `input-file`；不能仅删除环境变量后继续原来脚本直连调用。
- 新运行按 `agentloop.planDraft/v2` 规划。已有 v1 Run 的宿主读取／重开回归通过，但固定旧 Report 桥接包的历史 Run、未完成动作和恢复流程没有验收，不宣称可无感恢复；需明确升级包与调用输入，必要时针对原目标重规划。
- 本地 `localSourceRefresh=true` 会在下次启动时重新打包；固定发布包必须生成新版本和 inventory hash 并更新对应 release/deployment，不能覆盖不可变快照。此次未启动或重启用户的整套服务，也未部署固定版本。
- 真实模型首次选工具／传参、生产网络与凭据、真实报告内容、完整发布与下游下载、Redis 重开以及其他外部应用尚未验证。源码回归和 fixture 消费不能替代这些验收。
