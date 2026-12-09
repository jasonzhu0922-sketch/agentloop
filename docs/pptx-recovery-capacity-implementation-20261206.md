# PPT 制作与恢复容量修复：实现和验证边界

2026-12-06。实施依据：[三次 Run 诊断](runs-fd73437c-f93c7067-8f8252d1-pptx-diagnosis-20261206.md)。本轮修改源码和本地构建，保留工作区其他任务的变更；没有提交、推送、部署、重启共享服务或改写原 Run。

## 恢复的契约

恢复决策继续由当前 Canonical 目标、Plan、gap、工作集、产物及版本、用户 authority 和未知效果边界决定。历史载荷超过容量时，Runtime 自动改变其呈现方式，再次准入；不能把第一次容量拒绝直接视为业务无法完成，也不能为了容量修改业务事实或权限。

`recovery-planning.ts` 的普通恢复、结构纠正和独立 Plan revision assessment 现在都从同一份结构化来源创建 `RecoveryContext`，由同一入口负责预算和模型请求。没有从最终 Prompt 字符串反向解析状态。上下文创建时复制数据，避免模型请求期间宿主对原对象的变化改变证据源。

正常小请求仍保持单次决策调用。阶段准入或最终 SDK wire 检查返回 `inputBudgetExceeded` 时，自动执行最多三档投影重建：将历史 events／timeline 的大 arguments、result、preview、error 替换成有完整性信息和精确窗口入口的引用，再应用已有同块无损编码。重复的同类型同内容历史载荷共用一个读取指针。只有大小和类型控制这个投影，没有 PPT、SQL、文件名、供应商或业务关键词分支。

用户 authority、Plan／修订草案、Canonical gap、当前必要证据和未知效果不进入上述分页规则。其完整内容仍受两层准入约束。不可缩小的保护输入仍可能失败，错误会标记 `inputBudgetRepairExhausted`，不会丢弃必要正文、伪造已读取或无限重试。

## 精确证据读取与安全边界

当发生历史分页，模型可使用本阶段专有的 `read_recovery_evidence`；它只读取本次请求已呈现的 pointer 对应的冻结载荷，不能访问文件系统、其他 Run、未授权 Result 或执行原始命令。无需宿主新增工具或扩大业务 grant。未呈现的指针、未知字段和非法窗口拒绝。

每次最多读取 4,096 字符，总计最多 8 次，只允许单次只读调用或单次最终决策。回执保留原始偏移、总字符、SHA-256、完整性与 nextRead。已保存的大载荷没有被截断；模型看到的是明确不完整的窗口，必须继续读取需要的范围或保留未知，引用不能当作已知事实。

历史读取按 assistant/tool 原生配对加入下一请求。若新窗口尚未发送就触发容量限制，只缩小该未交付窗口，保留续读位置；已经消费的交换、reasoning continuation 和业务义务不因此被删除。窗口重建和普通投影均有界，不重试无关网络错误。截断／非完整模型响应不能执行其中的读调用。

新增事件 `model.input_budget.repair_started`、`model.input_budget.repaired` 和 `recovery.evidence_read` 仅记录有界结构元数据。成功读取记录实际下一模型调用已消费的 pointer、hash、范围与完整性，不记录正文／凭据，也不把缩小前的未发送窗口记为已交付。原事件名、Result ID、业务 Action、Run 状态和持久化 schema 保留。

## 包内制作和通用进展

- `@workspace` 与 `@workspace/<relative-path>` 现在也可用于 command cwd，与参数别名一致；仍解析到本 Run 的受限根，保留相对路径、符号链接、越界拒绝和只读挂载边界。既有 `.`、`@skills/...` 和 `@visible/...` 接口保留。
- PPT 的 LINE 使用线段几何：允许水平 h=0、竖直 w=0，拒绝两个 extent 同时为零、负尺寸和出画布。文本／表格等内容框仍要求正宽高。没有自动挪动、删除或夹紧元素，也未全局允许装饰出界。
- 装配 diagnostics 新增 source part path、源 hash 和局部 JSON pointer，模型可准确定位分片，旧 pointer、objectKey 和报告 schema 保留。
- PPT assemble／validate 提供中性的 `agentloop.repairObservation/v1`，报告已通过的命名检查和源版本。具名 Skill action 执行边界验证安装包 hash、源路径授权和当前源字节 hash，生成 `agentloop.skillRepairProgress/v1`。校验失败仍保留原 exitCode／operation failure。
- 通用 `ArtifactRepairProgress` 只在视图内源版本仍匹配时认可这个回执。检查的业务意义由安装包负责，内核只消费已绑定的命名检查。相同安装动作的同一检查在当前 Step 只计一次，换文件名、hash、重复报告不能无限刷新修复窗口；普通 patch 成功不算检查通过。通过部分检查不关闭正式 gap，也不证明交付完成。

具名 action 的新回执不会自动附加到任意 raw computer_run_command；旧调用继续走既有进展策略。没有把 PPT stdout 解析、几何规则或源分片语义写进通用 Runtime。

## 兼容与 Prompt 布局

消费链路为 ModelRecoveryPlanner／ModelPlanRevisionAssessor → RunService／模型包装 → Multi Runtime、Local Runtime、Desktop，以及各应用各自安装的内核。函数签名未新增宿主必填参数；正常小上下文、旧请求和旧事件保持原语义。新增字段和事件可选，不迁移旧 Run，不改变原始归档或旧包安装。

新增读取工具只在容量修复已呈现历史指针时可见。其出现会改变异常请求工具集合，属于可解释的目录变动；不为了缓存保留撤权工具或旧 schema。没有调整默认布局、排序、strict、模型参数或 cache 计费口径。精确旧 Skill／新包 hash 的身份仍由既有激活规则控制。

所有新 Runtime 内容通过 `renderPromptBlocks` 一次构建 legacy content 和 promptSections；修复数据保持动态尾部，固定 system 指令不随容量档位改写。两协议的真实 SDK 请求体测试覆盖 history-prefix 高优先级尾部、发送前拒绝和修复后发送。缓存 Token 仍完整计入输入，没有用共同前缀冒充真实命中。

## 验证

真实归档组件回放使用原事件、恢复的大参数引用、停滞时 Canonical 状态与 Plan，捕获 adapter 在发送前停止。能力目录、完整 HIL authority 和宿主包装没有全部重建，因此以下后值是通用离线估算，不是原供应商实报，不能把前后差当作实际账单降幅。

| Run | 原真实拒绝估算 | 修复后的通用离线估算 | 自动重建次数 | 请求重新准入 |
| --- | ---: | ---: | ---: | --- |
| fd73437c | 227,347 | 80,870 | 1 | 是 |
| f93c7067 | 235,249 | 96,337 | 1 | 是 |
| 8f8252d1 | 270,430 | 100,638 | 1 | 是 |

新回归覆盖阶段超限、最终 SDK wire 超限后继续、两协议实际请求体、精确尾部读取、未提供 pointer 拒绝、不可缩小保护输入的有界停止、读取后 wire 超限的窗口续读、真实包 assemble 和源 pointer、水平／竖直 LINE 的构建／inspect、cwd 越界、已验证中间进展及重复／过期报告。

专项组合 103/103 通过，后续相关 28 项重新通过，最终预算／PPT 契约组合 34/34 和制作契约 3/3 通过。具名 Skill action 套件 23/23 通过（包含真实 OS 沙箱、持久化及历史重开）。Prefix／history-prefix／assessment 契约、代理 HTTP 和 Local 配置持久化重开组合 121/121 通过。本机回环监听及 sandbox-exec 测试在受限环境被 EPERM 拒绝后，获准在隔离本机环境重跑通过。

内核构建、Multi Runtime 类型检查、Local Runtime 与 Desktop 构建通过。工作区并发规划改动一度导致 `additionalInputResultRefs` 类型缺失，配套变更到齐后当前构建通过，没有覆盖该任务变更。

扩大组合最初 186 项中 7 项失败：6 项在只读切回本轮改动前内核模块后同样复现，属于现有 candidate recovery／RunService 断言差异；另 1 项 sandbox-exec 在本机重跑通过。随后并发规划修改使 planner-source-constraints 出现新的断言差异，未为通过测试而改动其业务约束。没有声称全仓测试通过。

## 生效与剩余边界

当前共享服务尚未加载本轮代码；本地 dist 构建不等于服务已更新。应用独立 vendor 包没有替换。Data／Report／HR 入口已按源码契约梳理，但未进行其业务 Run 或独立安装验收；其他自定义包不会自动上报 repairObservation。

三个原 Run 只做只读回放，未恢复或改写；全量必需保护证据本身超窗、更多真实 provider reasoning 延续、大规模多窗口恢复及不同模型的恢复质量仍有边界。新分页提供原始详情和窗口义务，不保证模型一定正确选择／理解其业务含义。

隔离真实模型 Run `77842ab1-03ef-42bf-9b19-bd6f438063db` 使用原设计稿（用户明确授权发送至配置中的 DeepSeek 接口）、当前 RunService、已刷新的 PPT 包和临时数据库／工作区。临时包存储不在仓库 node_modules 的祖先链中，因此显式提供仓库 NODE_PATH；这属于测试宿主装配，不是修改生产依赖配置。实际走过 preflight → validate（发现问题）→ 修复 → build → inspect，生成 12 页可编辑 PPTX。终态 completed，17 次模型调用，累计实报输入 1,117,233／输出 20,647 Token。期间有目录未建导致的命令失败、校验不通过，以及 patch 参数拒绝／锚点不匹配，未将它们作为干净路径隐去。没有发生容量修复，不能把这次成功作为真实容量恢复验收。

真实产物已转换成 12 页 PDF／图片并检查联系表：中文有缺字／方框，视觉验收未通过。Runtime 只具备受限文件检查能力，不能把 completed 或包结构检查当作完整可用性保证；本轮不把它作为合格 PPT 交付，不改写其原始结果。渲染／字体与验收能力缺口单独记录，未借本次内核修复扩大到字体环境改造。

早期两次测试装配有明确问题（未刷新精确包根、临时包缺依赖搜索路径），保留脱敏记录，但不计作 native PPT 链路验收。另一次合成材料 Run 因既有规划目标绑定问题停在 waiting_user，也没有算通过或继续代答。

按用户最新指示：真实 Run 无法自然触发容量恢复时，暂不继续刻意触发。容量边界只保留三个原失败归档的只读重新准入，以及专项测试证据；恢复后真实模型的完整业务续跑仍标记未验证。

材料目录：[验证记录](verification/pptx-recovery-20261206/)。旧诊断 summary.json 保留；新 `capacity-repair-summary.json` 和 `replay.mjs --admit` 用于容量修复回放，避免覆盖修改前测量。
