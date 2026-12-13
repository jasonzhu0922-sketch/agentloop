# 通用读取、恢复与意图修正的链路补齐

日期：2026-12-06。状态：源码实现、构建、定向回归和隔离真实模型验证已完成；没有安装消费者包、重启共享服务或部署。不能据此宣称原业务 Run 已验收，或证明内核整体稳定性收益。

本次使用 root-cause-engineering 工作流。修复的实质契约是：已取得的数据能够被准确读取；已确认的目标与约束能穿过局部修正；修正完成后继续执行并交付。内核不解释 SQL、业务字段、主体、单位或场景口径。Data Agent 两次 Run 仅提供边界故障证据。

## 1. 实现与责任边界

| 边界 | 原断点 | 本次实现 |
| --- | --- | --- |
| JSON 源读取 → 模型投影 → 历史再投影 | 当前值被省略，主 nextRead 却已经指向后续分页；大对象只有少量示例子读取 | 两层投影共用 json-read-continuation；主 nextRead 先补当前缺口，sourceNextRead 单独保留原分页。现有 computer_read_file 增加可选对象属性窗口、字符串窗口及同一文件的有界 resume 选择器。每次读取仍重新授权并核对 SHA；完整原 Result 不改写 |
| 计划修订 → 条件继承 → 局部纠正 → 执行 | 多项遗漏条件逐项才被发现；输入修正后容易再丢其他条件 | 沿用 inherit_replacement 和正式 Result handoff；显式定义修订一次给出全部条件差异与准确引用清单。旧 criterionDifference 首项形状保留，附加 differences。null 删除可选列表，[] 明确为空，省略保留原选择。修正只改声明字段，完整合同重新解析、准入和评估 |
| 意图解析 → 时间字段纠正 → 规划 → 执行 | 月份 alignment 错误导致全量重生成，已确认部分没有被程序保留 | 时间验证器输出字段位置；现有 resolver 在相同调用预算内提供版本化字段纠正，保留其他原始字段。正常成功路径没有新增模型阶段。所有修订仍执行完整意图、来源和历史绑定校验 |
| 持久化重开与 Prompt 编码 | 临时修正上下文不能可靠继承，动态信息可能污染固定前缀 | 私有候选随已有拒绝事件持久化；重开时按精确输入、历史、目录、授权、来源和固定时钟匹配，再用当前解析器重建诊断。变化时重新解析意图。候选从公开事件移除。静态规则、动态反馈和 Runtime 尾部由同一结构化来源构造 |

实现文件：`packages/agentloop/src/runtime/json-read-continuation.ts`、`json-read-state.ts`、`context-assembler.ts`、`agent-loop.ts`、`runtime-clock.ts`、`resolver-repair.ts`、`run-service.ts`、`recovery-planning.ts`、`runtime-event-query-service.ts`、`internal-runtime-markup.ts`，以及 `src/tools/computer-tools.ts`、`src/planning/recovery-revision.ts`。

读取续读是可选导航，不是强制扫描。模型仍可直接选择相关指针或读取已保存 Result。没有扩大预算、放宽目标与条件校验、替换评估默认值，或替应用补业务事实。新增字段均为可选；旧标量读取继续保持既有返回形状。JSON Pointer schema 补充 RFC 6901 转义说明，模型适配器与代理协议没有新增必填字段。

## 2. 正向验证

### 内核与供应商编码

- 定向回归 **103/103**：连续读取到最终值、35 个含转义键字段、大字符串与转义文本、历史重载后续读、小值保留、选择性跳过；条件完整差异经两次局部修正后读取同一 Result 完成交付，原观测工具只运行一次；意图连续两次纠正、数据库关闭重开、保留主体／来源／原时间话语后规划与执行完成。
- Prompt 回归覆盖 stable-prefix-v1 和 history-prefix-v1，Chat Completions 与 Responses 的实际 SDK HTTP 请求体、静态前缀、动态候选、原生高优先级尾部和候选版本。没有把共同前缀或单次正确输出当成供应商缓存收益。
- Runtime／Local／Desktop 定向回归 **63/63**；三个宿主与 Data／Report／HR 的候选类型检查全部通过。内核构建通过。
- 扩展回归 **206/218**。余下 **12 项失败均在本任务修改前逐文件快照对照复现**，包括既有目标／评估断言、旧工具授权错误与描述断言、TiDB 约束查询断言。初次运行额外出现的标量 nextRead 返回形状变化已修复；一次命令超时用例波动在最终运行未复现。未声称全套测试通过。

证据：`verification/continuous-runtime-20261206/{focused,host-desktop,extended-final,control-existing,build}.log` 与 `existing-failure-comparison.json`。控制组仅替换本任务已有文件快照，周边并行改动保持当前状态，不等于历史生产版本。

### 隔离真实模型

使用配置中的 `deepseek-v4.1-flash`、history-prefix-v1、无 Skill 的独立 SQLite RunService，数据为虚构仪器读数。读取验收使用确定性宿主计划和原自动批准配置，另将答案与合成源值独立比对；自动批准本身不算正确性证据。

| 样本 | 实际结果 | 请求／读取 |
| --- | --- | --- |
| 直接选取已知值，2 次样本 | 都交付 271828 | 每次 3 次模型请求，1 次文件读取 |
| 首次读取省略大对象后，仅取相关子值，2 次样本 | 都交付源值 314159 与 271828；无须扫描全部描述 | 分别 5／6 次模型请求，3／4 次文件读取 |
| 时间字段修正 → 执行 | 真实模型修正 alignment，一次修正后交付 instrument=A、source=S、value=42 和 2026-11 自然月范围；0 次 HIL | 初始无效候选人为注入；后续纠正与执行才是真实模型，不能称自然发生的错误回放 |

保留失败证据：最初超大值样本因模型没有正确转义键名而只交付部分值，随后补齐工具 schema 说明；另一份时间验收话语被模型误解为缺少观测文件。后者最初仅按输出含 42／S 误判成功，人工语义核查已改记失败，再以明确提供的完整合成观测验证成功。两次失败没有删除，也没有扩大预算或更改评估配置来“通过”。目前真实模型输出仍出现指针解释文字不够准确，数值正确不等于所有解释均正确。

请求与耗时为这些小样本观测，不能推导整体提速、缓存收益或业务成功率。完整摘要与事件见 `verification/continuous-runtime-20261206/live-verified-summary.json`、`*-summary.json`、`*-events.json`；验证脚本为 `verify-synthetic-live.mjs`。

## 3. 消费者兼容与未验收项

| 消费方 | 本次验证 | 边界 |
| --- | --- | --- |
| Multi Runtime／Local／Desktop | 63 项专项通过，类型检查通过，覆盖代理布局往返、保存重开和会话 | 没有重启当前服务，不代表当前进程已经加载源码 |
| Data Agent 当前源码 | 16/17 专项通过，类型检查通过；固定规划、resolver 投影、两次技术替换和 Result 保留均通过 | 合成真实工具采集用例在应用 Python worker 处失败：worker 返回 `{id,error}`，没有 stdout/stderr/exitCode。改动前内核对照同样失败；该项未验收，不能算内核或应用整体通过 |
| Report Agent | 7/7，含真实 HTTP Run 和 SQLite 关闭重开；类型检查通过 | 合成模型／样本，未验收真实报告业务 |
| HR Agent | 5/5 预算与样例契约，类型检查通过 | 未运行真实人事数据和外部服务 |

消费者通过临时模块解析钩子加载本候选 dist，没有修改安装包、运行配置、业务库或应用源码。日志保存在同一证据目录。

与跨项目计划对应：本次落实 **W3 内核 JSON 连续读取、W4 恢复条件连续性、W5 时间字段纠正**。应用侧 23 字段可用却零交付、源表字段角色、主体、金额单位、整段答案语义核对仍由应用与 Skill 负责；没有在内核猜测。成果集合与目标映射由另一既有任务处理，未接管其代码。

原始业务 Run `81d6f8e9`、`1202f83a` 和其他原故障没有在本候选下重跑。正常问数与复杂范围问数的同版本真实业务配对验收、生产安装加载仍未完成；本次没有用最初 Planner 提速代替这些验证。

## 4. 精确候选

当前 HEAD 为 `272e610141fd58f7bd00b16df3d445e2ac3bc75b`，工作区含既有及并行修改，HEAD 不是完整候选身份。

- 内核源码集合 SHA256：`92f5ccb01efb5873b30b570947287a3c3bb6a70adb8f3f89c518ec71dc08b6c5`
- 构建 dist 集合 SHA256：`545ece3bd449a30570d3ead8ab2a886145ccb3dfc1355199098ad7c3ca3a8c0f`
- 逐文件清单：`verification/continuous-runtime-20261206/candidate-manifest.json`，本任务已有文件增量：`implementation-since-task-snapshot.patch`。新辅助模块与回归保留在工作区。
- 完整源码快照：`/private/tmp/continuous-runtime-candidate-20261206.tar.gz`；仅含内核源文件、package.json 和 tsconfig，不含配置或凭据。临时路径不是发布包。

这些身份记录对应测试时的合并工作区构建。后续其他任务继续修改时，应重新生成候选并补充对应验证，不能沿用本次哈希声称已验收。
