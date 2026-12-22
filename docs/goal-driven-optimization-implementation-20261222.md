# AgentLoop 目标驱动链路重构与实题验收

2026-12-22 · [原方案](goal-driven-optimization-plan-20261222.md) · [中间反例](goal-driven-optimization-reassessment-20261222.md) · [脱敏验收数据](../verification/goal-driven-20261222/acceptance-summary.json)

本次修改的重点是删除重复决定、绑定和提交路径。隔离候选已完成五类实题验证，账套名称仍待用户确认。没有部署到生产。既有工作树包含同期改动，验收针对实际候选，不能把整个 Git 差异归为本次新增。

## 为什么相同问题会反复出现

多处入口曾各自维护相同规则。初始解析改了文件提案，插话仍可照搬完整交付清单。替换了虚构的 Skill 读源能力，准入又会从所有可用操作推导必选项。为保留插话前的 Step 单独写入 Plan，还要分别修准入版本和 Result 绑定。这些都是同一事实有多个写入方造成的回归。

| 已撤去的路径 | 当前决定者与正式提交 | 实际验证 |
| --- | --- | --- |
| amend 强制重填、null 继承、把会话交付当文件提案、分别分配目标 ID | Resolver 解释变化。初始和插话共用 `resolveTaskIntent`，文件提案用 `fileRequests`，`conversationOutputs` 表达独立聊天目标。省略继承，变化时提交完整的新清单。Runtime 合并、核对原话、分配唯一身份、完整校验。准入执行时同步派生模式 | 保留旧 output-2 后增加文件不会重号。重复原意、非法聊天项、无依据新增条件均有拒绝路径。实题六次重开均为 execute 且 requiresExecution 为真 |
| `PlanRepository.refreshCurrentWork` 独立改写版本和输入 | 运行中变化先判断依赖。保留的定义和 Result 由 `PlanRepository.revise` 在同一次修订中绑定和提交 | 插话前后的 Plan、当前 Step 和目标相同，已查路线进入新版本的绑定。SQLite 重开通过 |
| 聚合 metadata 伪造读源、Admission 自动采用所有能出证据的操作、工作变更另建操作集合 | RuntimeTool 和 executor manifest 声明真实可选操作。首次选择、按需规划与工作变更复用 `methodCapabilities`、`selectedMethodSkills`。准入核验已选操作、必需依赖、当前权限和目标 | 查询未调用导出。初选生成、读源后变更到生成两条 Report 回归均只读一次，发布一个可读 XLSX |
| `hostPlanning` 联动、`HOST_WORK_POLICY`、`retainBoundMethods` | 宿主提供 planner。应用固定方法由正式绑定表达。保留独立的 allowFirstAnswer、allowFirstMethods、allowReplan。首次方法目录依据实际授权和已有历史构建 | 无历史夹具一次首次决定。真实账套首轮选择解释条件，之后仍有一次方法选择，详见下表 |
| FailureGuard 同时派生 shouldReview、shouldRecover，宿主按 localNoProgress 再特判 | 失败诊断与正式候选分开。Execution 在原授权范围处理有效空结果，仍停滞时由 `executionStallBoundary` 提供单一修正边界。重复观察不会单独引发整步重建。真实前提失效保留 Recovery | 两次真实查询均精确搜索一次、核对同月目录一次。中间版本曾原样三查后停止，未用全局拦截缓存掩盖，也不保证任意模型都不重查 |
| Loop 注入业务 QA 标准、以退出码或自报结果替代绑定工作流回执 | Skill 负责内容和数值 QA。标准执行器把声明的操作结果与包、动作、输入、输出关联。Loop 只核验完成条件、授权、版本、来源、回执、登记和发布。指定工作流不能用普通 MCP 回执代替 | 路线核对来自 Skill。197 公里差额被报告为源差异，未被舍入消掉。账套核对分页、版本和覆盖。外层工作流凭据与输入文件哈希均已比对 |
| 适配器在权威尾部追加工具调用措辞，插话模型请求漏计 | 保留原生工具选择、角色和 Runtime 布局，去掉重复自然语言指令。插话走既有请求遥测 | 真实插话只解析并应用一次。Chat 与 Responses 的最终编码、原生配对、撤权和修正由内核回归覆盖 |

关键源码见 [意图绑定](../packages/agentloop/src/runtime/conversation-task-intent.ts)、[插话](../packages/agentloop/src/runtime/run-input-decision.ts)、[Plan 提交](../packages/agentloop/src/planning/plan-repository.ts)、[操作绑定](../packages/agentloop/src/planning/step-execution-binding.ts)、[失败边界](../packages/agentloop/src/runtime/step-lifecycle.ts)、[回执核验](../packages/agentloop/src/runtime/tool-progress-policy.ts) 和 [Report 导出](../apps/agentloop-multi-runtime/agents/report-agent/skills/company-accounts-export/scripts/export.py)。

## 实题与回执

隔离 RunService 使用候选构建、实际 Report 模块和授权 MCP、真实地图、DeepSeek-V4-flash-GC、Chat、history-prefix-v1、auto_approve。测试主动限定了各题相关的 MCP 操作集合。没有重放历史 Run。查询和 Excel 使用本轮明确授权的 HTTPS 端点。以下均为各自一次实际观测，输入 Token 已含缓存读取。

| 用例与 Run 前缀 | 请求 | 秒 | 输入 / 输出 Token | 缓存读 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| 名称查询 c56e602c | 5 | 30.671 | 81,332 / 310 | 22,528 | 搜索无匹配，核对同版 189 条后说明未确认，要求确认名称或代码。completed 仅代表说明已送达 |
| 另一次澄清 2179c09e | 6 | 33.797 | 86,655 / 822 | 30,720 | 含一次 Resolver 修正。正式 run.waiting_user，重开后保留相同表单，未发布完成事件 |
| Excel 37469190 | 5 | 45.284 | 113,664 / 505 | 0 | 一次列表，生成并登记一个文件。189 行、945 个数据单元格与来源逐项一致。ZIP、XML、表头、公式检查、重开下载哈希均通过 |
| 详细路线 ef1e3a9b | 7 | 58.403 | 154,428 / 885 | 16,384 | 96 步连续覆盖，9 段展示合计 1997 公里，22 小时 12 分钟 |
| 简略路线 e48e9637 | 7 | 54.911 | 152,488 / 613 | 2,048 | 1997 公里，22 小时 11 分钟，无分段或文件 |
| 插话 9fc9ee53 | 8 | 37.320 | 215,123 / 736 | 65,536 | 1997 公里，22 小时 14 分钟。查路线之前有一次方法变更。取得路线时插话，之后保留当时的 Step 和目标，没有重查路线 |

三次地图结果均为 1,997,162 米，时长分别为 79,906、79,842、80,068 秒。每份输入离线重新跑两种粒度，来源、总距、时长和道路均一致。正文 12 条主要道路与计算回执一致，详细每段首末道路取自相应步骤，逐段核对正文里程。无可靠行政区边界时不补造城市。

早一包详细路线完成但需要两次计算和 **7 次**额外读文件，16 次模型请求、618,595 输入 Token、145.128 秒。按工具完成事件重新计数，之前口头统计的 8 次读取有误。当前由 Execution 选择按主路变化分段或自定义区间。Skill 在原有计算操作中统一生成区间、核对覆盖、求和和舍入。最终三题均仅一次计算、零额外读文件。模型仍可调整聊天排版，正文核对由这次验收脚本完成。SVG 仅做本地示例数值绑定和 XML 检查，未做实模出图。

## 请求和消费边界

六次运行共 38 次 HTTP 请求，均有 usage，SDK 对声明来源的 wireVerified 均为真，未观察到 read_required 或 unsatisfied。核验了最终发送体哈希、请求阶段、模型时延、工具和消息字节、响应完成以及独立正式事件。逐请求数值与阶段耗时见机器记录。诊断的逐来源样本有截断，完整映射、供应商内部处理和模型是否理解全部字段均不能由这些统计证明。

- 首次决定依据有效目标、用户原话、短目录和有权方法摘要，未选择方法时后续方法规划消费正式条件及依赖。实题中四个主样本仍有单独方法选择。不能据此承诺所有普通请求都只规划一次。
- Execution 只应消费当前步骤、授权操作、精确输入和新增反馈。插话按变化提交。重复载体和长上下文仍有成本，本轮没有新增正文释放或改变缓存策略。正式候选与中间诊断分离。六次均无 Recovery，无内部审阅模型。
- 旧失败样本和中间候选与当前运行的数据、包与时间不完全相同。没有严格同条件冷、热缓存多轮对照，不报告加速比例或尾延迟。Responses、advisory、撤权、真正重组工作图以结构回归为主，未用这些业务实题覆盖全部组合。

## 包、迁移与复核

- [路线 ZIP](../verification/goal-driven-20261222/drive-planner.zip) 的 SHA-256 为 `db1480dfdcc2c214cfa3af0a978fbe8382869647d98a392d1da1676dd51ab1ba`。三次从 ZIP 解包安装并重开 SkillService，包哈希均为 `7256ce2de24d096371d0b3d1453aba812f7b18539d29e6d63d2353c5f9cae473`。Report 导出 Skill 包哈希为 `1c6c7aeabfff4881c7a6f76040b727277bd54a268d74d3481bf47e981557535a`。
- 迁移宿主时删除 hostPlanning、旧策略常量与 retainBoundMethods，调用方按新提案和 manifest 提供方法、输入及证据种类。Canonical 的完整 deliverables 仍供读取。历史事实保留检查，不从旧聚合标签推定新权限或重放动作。未对生产数据库执行迁移。
- [内核全量](../verification/goal-driven-20261222/receipt-kernel.log) 3006 通过、0 失败、8 跳过。另有 [路线单测](../verification/goal-driven-20261222/route-tests.log) 10 通过。[消费验证](../verification/goal-driven-20261222/consumer-results.json) 覆盖四个包构建，默认 Resolver 3、Planner 2、Plan Template 15、Local 137、Desktop 254、Multi/Report 50 通过另 1 跳过、Multi 标准契约四组合计 50 通过，Desktop 和 Multi 类型检查通过。各组可能重叠。跳过项包括可选实时目录、评估、沙箱网络及旧归档用例。
- 已对比候选和工作树所选源码目录的 604 个文件，指纹见机器记录。验证了隔离服务重开及实际文件读取。没有部署或重启现网宿主，没有走 Desktop 界面端到端，未做混合多步骤工作图实模扩展。data-agent 按方案排除，未验证兼容。
- [内核回归](../packages/agentloop/tests/goal-driven-contract.test.ts) · [Report 回归](../apps/agentloop-multi-runtime/tests/account-export-delivery.test.ts) · [路线回归](../verification/goal-driven-20261222/test_route_calculation.py) · [实题入口](../verification/goal-driven-20261222/live-acceptance.mjs) · [离线核验](../verification/goal-driven-20261222/verify_delivery.py) · [重开检查](../verification/goal-driven-20261222/reopen.mjs) · [汇总](../verification/goal-driven-20261222/summarize_acceptance.py)。原始私有数据、工作区和数据库仅保留在本地隔离目录，未写入脱敏汇总。
