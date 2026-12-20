# Plan／Admission／Execution：通用场景与原 MCP 失败链复验

本轮继续执行[职责重划方案](plan-admission-execution-design-20261216.md)：普通工作直接执行，Plan 保留必要工作图与跨轮进展，Admission 从正式输入和授权推导契约，Execution 选择当前方法并提出候选，Assessment 只验收用户要求与结果集。以下为隔离源码候选验证，未安装、重启或切换默认策略。

## 两项通用修复

1. **统一结果候选的提交指引。** 原 `projectLoopStepFrameForPrompt` 只对准备好的已登记文件给出明确提交方式，来源和计算结果缺少同等清晰的出口；注册文件分支又覆盖了普通结果指引。真实摘要在第一次完整读取后仍重读两次，原高德样本也用生产工具调用表达“结果已齐备”。现在从同一正式 readiness 视图和实际提供的 text/control 协议生成一条提交指引，文件仅补登记身份或交付映射。Runtime 继续拥有发布与 Plan 推进，模型不用再次调用生产工具来声明进展。
2. **明确原文件与解释文本的工具用途。** 首个合并样本的上传文本及 `read_source` 都保留末尾换行，模型在 `computer_write_file.content` 中重新生成正文时漏掉最后的换行，Run 却完成。修改既有 `read_source`／`materialize_source_file` 说明：精确变换使用原文件及 workspace 代码，文本解释使用提取内容。不增加合并／拆分专用工具、领域识别分支、自动重放或验收豁免。

改动只涉及 `runtime/step-execution-strategy.ts` 与 `tools/source-tools.ts`。冻结前后源码 manifest 核对也仅这两个模块不同。新指引不限制可用工具，不把 readiness 当成语义完成，不改变状态、授权、持久化、工具名称、schema、默认策略或旧 Run 的协议。自定义策略原有信息继续保留。

## 验证方式与结果

四类场景使用同一最终冻结源码，各运行 Plan-first／显式 `goal-execution-v1` 一对，交错串行执行。共同使用实际配置 key `deepseek-v4-flash`（provider model `deepseek-v4.1-flash`）、Chat Completions、`history-prefix-v1`、独立模型 Assessment、冻结 Run 时钟 2026-12-16 12:00 Asia/Shanghai。每个 Run 有独立 SQLite、workspace、上传存储和归档；无 Skill、自定义 Planner、模拟模型或预写答案。采用默认 text 候选出口，未启用 `stepCandidateControl`。

输入是合成 UTF-8 文本，首页是虚构品牌。它们验证通用 Runtime 链路，不能代替 DOCX／PDF／PPT、企业业务、复杂网站或全部应用验收。两臂均来自共享脏工作区的同一快照，不是两个干净发行版的对比；Provider 随机性、负载与缓存未固定。

| 场景 | 模型请求 Plan-first→按需执行 | 总 token（含缓存） | 耗时秒 | 独立结果核对 |
| --- | ---: | ---: | ---: | --- |
| 两个文件原样合并 | 8→7 | 185,266→158,947 | 19.68→14.61 | 原始顺序、双空格、特殊字符和末尾换行逐字及 SHA-256 一致 |
| 三章拆成三个文件 | 10→9 | 316,660→270,793 | 27.18→20.91 | 三个文件各自与原章节逐字、SHA-256 一致 |
| 文件摘要 | 6→4 | 103,828→61,006 | 13.83→8.32 | 四条摘要；金额、日期、未验收、已决定与未批准建议均保留 |
| 网站首页 | 8→6 | 244,698→191,827 | 48.24→46.92 | 真实 Chrome 桌面／手机检查、截图及文字审阅 |

八个最终 Run 全部正式完成，双方都没有规划准入修正；按需执行没有独立 Planner 调用，Plan-first 各一次。这里不能把简单正向场景写成“历史所有 Plan 修正循环均已解决”。首次业务工具请求序号，合并／拆分／摘要／首页均为基线第 3 次、候选第 2 次。

总请求 32→26，总 token 850,452→682,573；58 个请求均有 input/output usage。缓存读取 token 分别 288,640／248,576，未按未知价格折算费用。样本每类只有一对，这些是观测值，不能推断稳定收益或总体成功率。

最终按需执行四个样本都没有相同业务参数的重复成功调用。基线摘要读取同一 source 两次，首页登记同一文件两次。重复统计使用实际模型 callId 对齐 Action，去除 `_agentloopContext` 后比较完整参数哈希；缺参数的调用保持未知，不用空对象推断重复。拆分中两次不同窗口读取不计重复。

首页两臂均在 1440×1000 与 390×844 下核对：无横向溢出，预约按钮滚动到联系区，CSS／JS 内联，无 HTTP 请求和页面脚本错误；包含导航、首屏、三个服务卡片、作品和联系区。示例作品明确标为练习或虚构项目。截图人工检查未见布局遮挡；未做完整 WCAG／全浏览器或所有交互验收。这里的浏览器和精确文件核对属于外部工程验证，没有加入产品 Assessment，也没有给 Assessment 增加 QA 职责。

## 原 MCP 失败链复验

使用相同最终内核快照、已配置真实高德 HTTP MCP、真实模型与隔离 RunService，不使用 baowu-ask。

| 样本 | Run | 实际结果 |
| --- | --- | --- |
| 同 Run 按需重规划 | `fda821b3-b86e-45ee-b51e-2f57a6eabd77` | completed；12 次请求；两次受控工作图切换；上海／北京各查询一次，calculate_sum 一次；无准入拒绝；纬度和 71.139747 |
| 已取得结果后的中断恢复 | `a18997a7-758c-4650-8503-5b54f72b24dd` | completed；10 次内核模型请求，其中一次在 Provider 前注入中断，实际 Provider 调用 9 次；来源只查询一次，恢复复用原 Result，calculate_sum 一次；无准入拒绝；经纬度合计 152.704117 |

与先前 `replan-2` 的 17 次请求、北京重复四次及求和两次相比，最终样本未重复生产。先前 `recovery-1` 虽 completed 但未调用用户指定的计算工具，继续保留为业务未通过，不能由最终样本覆盖。最终两条只证明这些隔离样本通过，不证明分布式崩溃恢复、全部 Round 或混合版本宿主已验收。

## 回归与消费方兼容

- 最终上下文／来源／前缀契约 72/72，结果集 Assessment／交付／工作切换及双协议请求体契约 76/76，恢复契约 44/44，合计 **192/192**。新增回归核对准备好的来源与计算结果可按实际提供的协议提交，缺证据时不提前给出提交提示，自定义策略和旧调用不被改写。
- 内核 `tsc --noEmit` 通过。生成候选类型声明到验证目录，让 Local Runtime、Desktop、Multi Runtime、Data Agent 消费该候选，四者类型检查通过；未覆盖或安装 `dist`。Multi 的一个附件测试深导入旧 dist，首次与候选公共导入混用导致类私有身份冲突；仅在隔离验证副本把该深导入也指向同一候选后通过，原测试未修改，首次日志保留。
- 保留此前扩展套件的失败边界；192 项通过不是全仓库测试全绿。Data Agent 本轮只做候选类型消费检查，没有新增问数业务 Run；之前问数证据仍见[来源绑定与跨用户轮次记录](plan-admission-boundary-progress-20261216.md)。Desktop 完整 UI、真实安装重启、历史生产 Run、Redis／分布式故障和混合版本部署本轮未验证。

## 证据与下一门槛

证据目录：`verification/goal-general-scenarios-20261216/`。最终四对为 `plan-*-final.json`／`goal-*-final.json`，包含最终请求、Action 参数身份、文件 hash 与准入统计；`home-checks.json` 保存浏览器结果；`final-*.log` 保存回归；`consumer-typechecks.json` 保存候选声明消费结果。`before/`、`after/`、`final/` 及 manifests 区分探索和最终源码，不能混合计算对照收益。原始响应、产物、截图及运行库在忽略的 `private/`。

原 MCP 复验保存在 `verification/goal-replan-recovery-fix-20261216/{replan-3,recovery-3}.json`，加载的内核是本目录 `final/kernel`（对应 `final-manifest.json`），不是该旧目录早期 frozen 或 after。重跑命令需指定 `VALIDATION_SNAPSHOT=final` 并使用本目录 loader。

初次合并末尾换行错误、初次脚本未创建 workspace（零模型调用）、中间候选仍重复登记等记录继续保留。最终门槛是继续补多样性与重复样本，尤其跨用户轮次更改文件条件、同 Run 多 Round 与专业 Skill 消费。当前证据支持继续推进“目标约束执行、按需规划”，尚不足以切换全局默认值或宣称重构整体完成。
