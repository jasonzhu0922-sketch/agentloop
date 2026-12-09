# Skill 调用边界实现与验证（2026-12-06）

本轮已实现通用调用边界：模型选择已授权具名动作并提交原生参数，Runtime 使用固定包清单委托原命令执行器；直接命令接口与内部执行授权分离。功能通过宿主显式配置启用，未切换旧包默认模式。本次没有修改消费者源码或安装目录，没有打包发布归档、重启服务、推送或生产发布。

依据为 Data Agent 的 `kernel-skill-invocation-boundary-instructions-20261206.md`。现有证据只能确认模型曾绕过具名动作构造错误调用，以及拒绝信息不足；本实现不声称证明了具体错误脚本名的生成原因。Result 交接、恢复规划条件继承、SQL 编译和业务策略不属于本轮范围。工作区原有及并行修改均保留。

本轮专属改动可审阅 [invocation-boundary.patch](verification/skill-invocation-boundary-20261206/invocation-boundary.patch)；它基于保留其他 WIP 的对照快照，不能当作相对 Git HEAD 的完整仓库补丁。文件摘要与基准提交见 [source-manifest.json](verification/skill-invocation-boundary-20261206/source-manifest.json)，结果及完整失败集合见 [results.json](verification/skill-invocation-boundary-20261206/results.json)。

## 首次边界与实现位置

原调用链为 `RunService` 绑定步骤 Skill 和根目录 → `createSkillActionTools` 生成原生工具 → `ToolRegistry.materialize/prepare` → 动作参数转换 → 原 `computer_run_command` 的插件、preflight、ComputerExecutor、Host runner 或进程。原模型接口和内部授权共同使用 `allowedToolNames`，所以不能直接删除底层命令授权。

拒绝诊断的首次主要丢失点为 `agent-loop.ts` 的 `publicErrorMessage/publicErrorDetails`；另有本轮模型工具名检查早于 Registry，提前产生笼统拒绝。两条路径现在均保留结构化事实，不解析中文错误字符串。prepare 拒绝继续使用既有服务器证据消息，不重放为不合法的供应商原生工具交换。

| 文件 | 本轮改动 |
| --- | --- |
| `runtime/contracts.ts`、`capability-grant.ts` | 可选 `directToolNames`，根上的包摘要与调用模式；不可变 Grant 快照 |
| `runtime/skill-invocation-policy.ts`、`run-service.ts` | 宿主按 Skill ID/包摘要试验接入；混合步骤的直接接口；同叶步骤记录固定模式并在恢复时重建 |
| `tools/tool-registry.ts`、`skill-action-tools.ts` | 展示与顶层准入共用已解析授权；可信 WeakMap 委托来源；原参数转换、冻结输入、作用域/激活及效果前复核 |
| `computer/computer-executor.ts`、`command-sandbox.ts`、`tools/computer-tools.ts` | 规范化/realpath 后拒绝受保护根的直接执行；继承到子进程的隔离；不绕过 Host 传输；启动前委托复核 |
| `skills/skill-context.ts`、`tools/skill-loader.ts`、`runtime/execution-context-policy.ts` | 目录、加载说明、文件产物上下文按调用模式生成；动作导航受 Grant 约束；通用示例使用工作区 |
| `tools/tool-invocation-diagnostic.ts`、`tool-execution-plugin.ts` | 有界通用诊断及可选插件载荷，不传任意私有 details |
| `runtime/agent-loop.ts`、`tool-rejection-evidence.ts`、`recovery-transcript.ts` | 诊断到模型、事件、历史及恢复；只有确证效果前失败才保留 `not_started` |
| `runtime/skill-activation.ts` | 发现包变更时过期精确激活实例，下一请求撤下动作及旧正文；恢复保持同一状态 |
| `src/index.ts`、`tests/skill-invocation-boundary.test.ts`、`scripts/run-test-suite.mjs` | 新契约类型导出，24 项合成回归及 kernel 套件入口 |

## 契约与兼容范围

`allowedToolNames` 继续表示执行能力授权；`directToolNames` 只能收窄模型直接调用，省略时保持旧行为。具名动作仍要求动作与底层命令均获授权，仍经过两层原插件、效果/重放策略、路径隔离、不可变证据输入和结果处理。宿主排除命令或动作时，委托不能绕过；新字段不是额外授权。

`skillInvocationBindings` 是显式宿主契约，包含 `{ skillId, packageHash, mode }`。`named-actions` 表示该根只通过具名动作执行；`mixed` 允许具名动作与已授权辅助脚本共存；未配置保留旧包行为，不因包内存在一个动作就推断整包必须具名调用。专用包无清单或绑定摘要变化时明确拒绝，宿主必须重新绑定新包。

步骤全部为专用根、且无可见命令根时，模型不展示通用命令工具；确需工作区命令可由宿主设置 `allowDirectWorkspaceCommands: true`。混合步骤保留必要命令接口，但专用根不会因此放开。底层命令名即使由模型直接输出，也走同一准入；未展示不等于允许调用。

内部委托只由 Registry 创建，绑定当前工具注册、owner/Run/plan/step、Skill、固定包、动作及精确激活实例。模型参数或复制的 context 字段不能创建该资格。命令参数生成后冻结；原执行器在真实进程/Host dispatch 前再次复核激活与包身份。发现包变更后通过既有精确过期事件撤下旧动作和正文，不冻结旧身份来保持缓存。

路径检查覆盖 cwd、跨根绝对路径、规范化路径和符号链接。为防工作区脚本间接导入或派生子进程执行受保护包，原生执行采用原有 OS 沙箱增加受保护树限制；文件阅读工具仍可在原授权范围读取参考资料。不扫描工作区、不读取脚本内容猜动作。

自定义 `HostCommandRunner` 可能承担凭据或远端隔离，不能为了新策略绕过它改成本机执行。存在受保护的其他包根时，宿主 runner 需显式声明 `supportsInvocationIsolation: true` 并为 `request.deniedReadRoots` 实施包含后代进程的真实隔离；不支持时返回 `host_command_isolation_required` 且不启动。支持但返回 `undefined` 时也不静默退回本机。旧包、无受保护兄弟根的原 Host 路径保持兼容。Data Agent 现有私有 Python runner 尚未接入这一新隔离能力，因此混合步骤启用专用根前仍需宿主接入；单一专用根的具名动作沿原 runner 执行。

拒绝保留 `invocationDiagnostic`：code、prepare/policy/preflight/launch 阶段、具名/底层入口、字段缺口、可验证的绑定状态，以及最多 8 个当前合法动作候选。候选来自固定动作身份及当前 Grant/激活状态，插件建议会再次与授权接口求交；不从路径或关键词猜具体动作，不自动改写脚本、CLI 或业务输入。

保留原 AppError 顶层代码（包括既有 FORBIDDEN/BAD_REQUEST）；新结构为可选附加字段。参数错误保留原 JSON Pointer/schemaRef。事件的 `toolName` 继续是底层操作，`invokedToolName` 继续是原生入口；诊断同时保留两者。`operationStatus` 保持既有枚举：确证未启动通过 receipt 的 `startState=not_started/effectScope=none` 表达，不将所有 unknown 伪装成未执行。已启动非零退出保留 started，超时/远端异常无确证时保留 unknown，也不据此自动重放不安全动作。

新诊断只投影受限标识、字段和状态，不展开插件任意 details、凭据、连接配置、私有源码或无关路径。宿主领域说明仍归宿主维护。包变更与局部接口错误有不同 code，不统一解释为 Skill 绑定丢失。

Prompt 布局、角色、工具排序和默认策略未改变。正文/授权确有变化时允许前缀失效；同一正文和工具集合下，拒绝修复的动态状态不进入稳定内容之前。已通过真实 SDK 编码后拦截的 Chat Completions `messages/tools` 与 Responses `instructions/input/tools` 检查，包含两种非 legacy 布局、尾部 system 权威及 Skill 不重复发送；这不是供应商实际缓存命中的证据。

## 验证证据与边界

Node 为 v26.0.0，平台 macOS。OS 沙箱/本地 HTTP 测试在外层受限环境外运行；初次受限运行的 EPERM 不作为实现失败或通过依据。

| 检查 | 结果 |
| --- | --- |
| 内核 build | 通过；生成 dist，未生成发布 tgz |
| 调用边界 + 原 Skill/插件/展示回归 | 117/117 通过，含本轮 24 项新测试 |
| Prefix/history、恢复、Skill 生命周期、执行上下文专项 | 96/96 通过 |
| Local Runtime / Desktop / Multi Runtime 类型检查 | 均通过 |
| Local 模型设置保存重开、Skill 隔离、Desktop 入口、HTTP proxy | 32/32 通过 |
| Data Agent 候选内核：场景/输出拒绝、包刷新、跨轮上下文、旧脚本包、能力排除及运行布局 | 15/15 通过，使用其配置的 Python；不调用真实业务数据库 |
| Report Agent：策略、能力排除、产物交接、真实 Skill 清单校验 | 25/25 通过；候选类型检查通过 |
| HR Agent：8 个包校验、真实 HTTP 上传和跨用户隔离 | 3/3 通过；候选类型检查通过 |
| Data Agent 类型检查 | 未通过：已有 `modelStreamRetries` 不在 RunService 类型中；原安装内核也报同一错误，本轮未扩大到重试 API |

消费者测试通过临时 Node resolve hook 指向候选 dist；工作目录、合成数据均在 `/tmp`，未更换其 node_modules 或启动生产服务。上述验证不包含 Report/HR 的真实模型报告生成、真实连接器/数据库及生产 GUI 验收。macOS 间接导入/子进程阻断和多根脚本执行已实测；Linux bubblewrap 的实际运行仍未验证。

全量套件未全绿。为避免把工作区其他 WIP 的问题当作本轮效果，冻结同一份源码/测试并仅移除本轮补丁作为对照，测试并发设为 2：

| 套件 | 对照 | 候选 | 候选新增失败 |
| --- | --- | --- | --- |
| kernel | 1170 项：1130 通过、38 失败、2 跳过 | 1194 项：1155 通过、37 失败、2 跳过 | 0 |
| unit | 617 项：598 通过、19 失败 | 617 项：598 通过、19 失败 | 0 |

候选 37 个 kernel 失败均在对照中。对照另有 `host and model draft compilation share goal, scoped contexts and persisted execution semantics` 单项失败，未将这一次差异归因为本轮收益。前一配对批次两边均为 37 个 kernel 失败。完整失败名称和断言保留于证据目录；这些失败仍未解决，不能宣称全库兼容或整体验收通过。最终专项测试与源码摘要已匹配。

同一合成包、同一动作 schema 的试验开关前后测量：

| 指标 | 旧接口 | 显式 named-actions |
| --- | ---: | ---: |
| 激活后模型工具数 | 3 | 2 |
| 工具定义 JSON 字符数 | 6476 | 1217 |
| load_skill 说明字符数 | 2665 | 2569 |

动作本身的 schema 保持逐项相等，减少的是通用命令入口。测量样本只是一份合成包；未用它推断真实 token、首选动作正确率、反复错误率、恢复率、整 Run 延迟或实际 cache token 收益。确定性模型已证明拒绝后能直接选择精确候选并保留原输入、无需重载/检索；真实供应商的固定版本、多轮及混合样本对照尚未执行。

## 消费方最小接入

1. 按当前固定包解析出的 Skill ID 和包摘要，在宿主构造 RunService 时传入可选绑定；不修改既有清单动作 ID、CLI 或领域参数。

   ```ts
   new RunService({
     // existing options
     skillInvocationBindings: [{
       skillId: selectedSkill.id,
       packageHash: selectedSkill.package!.packageHash,
       mode: "named-actions",
     }],
     // 只有确需同一步工作区脚本时才显式保留：
     // allowDirectWorkspaceCommands: true,
   });
   ```

2. 同时需要动作和包内辅助脚本的包选 `mixed`；无清单脚本包保持未配置。包刷新后显式更新绑定摘要。混合根使用私有 Host runner 时，先实现并验证上述 inherited isolation 契约；不能仅设置能力标志而不实施隔离。
3. 如需领域策略纠正，插件 deny 可附 `diagnostic: { code, phase, field, candidates }`；候选填当前授权工具名。内核负责安全投影、当前绑定和接口身份，不替宿主解释业务。
4. 后续单独进行消费者安装、重启及固定真实模型对照，记录正确性、首调、重复错误、恢复率、完整 Run 时间、请求数与输入/输出/cache token 及 usage 覆盖率，再决定是否扩大启用范围。

源码与 dist 已实现；专项及上述消费链路验证已完成；发布归档未生成，消费者未安装，服务未重启，生产未发布，用户未验收。
