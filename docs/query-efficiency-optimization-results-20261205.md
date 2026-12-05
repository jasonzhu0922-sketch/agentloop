# 问数执行效率优化与验证（2026-12-05）

本轮将“证据被预览截掉”和“模型猜计算参数”分别处理在通用边界上。源码和隔离 Runtime 验证已完成；小样本没有证明整体稳定提速，不能将这轮结果解释为 Qwen 已追平 DeepSeek。

## 改动及边界

### AgentLoop：长 JSON 字符串的词法投影

原始对比 Run `1c084ca7`、`0de685d4` 的 SQL、参数和 10 行结果一致，但 stdout 分别为 11,904、12,282 字符。原有 12,000 字符阈值让后一份输出只保留 800 字符预览，完整数据仍在 Runtime Result 中。这是首次丢失直接可见证据的边界。

- 在 `command-result-projection.ts` 添加可选 `structuredStreams`，原有小输出和原始预览保持原样。
- `json-stream-projection.ts` 按 JSON 语法识别互不重叠的小对象、数组或标量，保留原始词法文本及摘要，避免大整数、小数被解析再序列化而失真。容器先于标量分配预算；不按业务字段名称排序。
- 投影总是 `complete:false`。每个完整词法值只证明该值完整，不提升来源完整性、执行成功、单位或验证状态。大数组不伪装成完整前几行。
- 遗漏项给出 `readArguments`，直接指向原 Result 的 `/stdout` 或 `/stderr` 字符窗口；`select` 仅表示解码后 JSON 内的位置。明确说明投影本身不存储在 Result，避免模型读取 `/structuredStreams/...`。
- stdout 投影预算 10,000 字符、stderr 2,000 字符，均按序列化长度控制；源上限 8 MiB、深度 64、节点 100,000、前沿 128。非法 JSON、重复键、超限或预算不足沿既有原始预览和 Result 读取路径继续。

生产内核不包含客户、应收、营收、SQL、Wren 或 Qwen 特判。未调整 Prompt 布局、角色、历史释放、Result 身份、读授权、完成判定、工具目录排序或默认布局。

### data-agent：明确参数的通用计算动作

在原有计算算法上增加 `describe-result`、`summarize-result`、`compare-result`、`rank-result-shares`，由声明的 schema 暴露列名、分组、聚合、排序、滞后行和单位列。参数错误尽早在工具准备边界暴露。

- 仍执行同一 `result_compute.py`；新增 CLI 参数只转换为原有请求结构。
- 保留 `compute-result`、`--request-json` 和既有输入输出协议，禁止混用新旧参数。
- 份额计算仍要求实际存在且一致的单位列，不为模型放宽完整性、数值、单位或范围检查。
- Skill 引导目标已满足时直接交付，已有 SQL 排名直接展示，需要份额才做份额计算；不强制提前结束，也不添加固定业务流程。
- 四个新动作的输入声明为不可变工作区证据。旧动作 schema 保持兼容。manifest 仅压缩 schema 的排版以维持约 57k 字符，未增大内核 64k 上限。

Wren 继续提供可核对的查询知识；本轮没有把 SQL 生成或自主发现交给 Wren，也没有替换前轮独立 capture/recall 配置。前轮说明见 data-agent 的 `docs/wren-query-knowledge-enhancement-20261205.md` 和 `docs/wren-runtime-controls-20261205.md`。

## 上下文、缓存与消费方兼容

公共配置、工具读协议、存储 Result 与历史 Run 格式未改变，新增数据只存在于有界模型视图。正文或工具 schema 变化允许缓存失效，不固定旧 Skill 或旧授权以追求命中。

回归经过 ContextAssembler 和 SDK，检查 Chat Completions `messages/tools`、Responses `instructions/input/tools` 的实际 HTTP 请求体：固定头部保持稳定、历史按原契约保留、Runtime 尾部保持原生高优先级角色、工具调用配对与精确数据仍在。此处是截获发送体测试，不表示已对真实 Responses 供应商完成业务验收。

沿内核调用链检查 Local Runtime、multi-runtime、Desktop、data-agent；report-agent/hr-agent 源码未发现直接解析私有 `contextCommandResult/structuredStreams` 的路径，但未运行其真实业务流程，因此不能宣称所有应用已验收。

## 验证结果

| 范围 | 实际结果 |
| --- | --- |
| 投影、Result、读取、stable/history prefix 核心回归 | 最终 78/78 通过 |
| 代理 prefix、Local 配置及投影组合 | 30/30 通过；Local 监听需在允许网络的环境运行 |
| data-agent 具名动作、结果导航/复用、Skill、规划、运行布局 | 收尾 27/27；此前含 Wren 相关组合为 44/44 |
| Python 计算语义与新旧入口 | 14/14 通过 |
| 内核构建、multi-runtime 类型检查、Local 构建、Desktop 类型检查 | 通过 |
| data-agent 全量 TypeScript 检查 | 收尾通过 |
| 原始两 Run 离线重投影 | 两份 10 行数据精确保留，完整性/观察身份不变；长输出可见完整 dataset |

更广组合首次为 128/130：其中 OS sandbox 测试在外层限制下无法启动，批准环境重跑通过；`decision-working-set.test.ts` 的 `RunService preserves provider release capability...` 仍在 `read.phase` 断言失败。将投影换回 git HEAD 的独立副本也复现同一失败，本轮未修改这一独立问题，不能宣称全仓测试全绿。

## 真实 Qwen 验证与限制

采用同一 `qwen3.8-flash` 配置、`history-prefix-v1`、独立 SQLite/工作区、同一 Wren 案例种子，每次 recall 开启、capture 关闭，避免测试间学习。查询只读 demo 业务库。评估模式固定 `auto_approve`，因此运行完成本身不作为独立质量通过依据；另行核对 SQL、日期、返回行、答案中的客户/金额绑定和顺序。

先执行 8 次交错样本：排名原版 3 次、优化版 3 次，营收各 1 次。两组内核均冻结为相同基底，只切换投影；Skill 原版来自固定包，优化版保留每次实际快照。营收优化样本开始前并行任务更新了“滚动年”一行 Skill，已记录两个 hash；这些样本不用于单变量收益归因。

| 样本 | 原版 | 优化版（读取指引修正前） |
| --- | --- | --- |
| 排名耗时，3 次各自范围 | 42.08–46.10 秒 | 39.09–60.11 秒 |
| 排名耗时，均值 | 43.75 秒 | 46.42 秒 |
| 排名执行模型请求，均值 | 6.67 | 7.33 |
| 营收耗时，各 1 次 | 44.08 秒 | 34.06 秒 |

8 次返回主要数值一致，但原版第 5 个样本将严格早于 12 月 5 日错写为早于 12 月 6 日；当前数据恰好返回相同排名。该样本日期语义检查失败，不计为质量通过。优化版还有 2 次读错指针、共 4 次失败，其中一次连续读取投影路径 3 次导致 60 秒长尾。这促成本轮最终的显式 `readArguments` 修正，未通过自动纠正读取指针来隐藏错误。

最终指引补测 3 次：60.11、52.09、57.11 秒，主要结果和日期检查 3/3 通过；2 次触发结构化投影，其中一次按 `/stdout` 的精确窗口成功读回遗漏验证信息，没有错误 Result 指针。但仍有额外探查、一次无效命令尝试和非必要产物登记，准备阶段耗时仍长。因此本轮证明了证据投影和参数入口可用，没有证明总耗时稳定降低。

正式 8 次供应商缓存明细覆盖 66/66 个模型请求，补测为 29/29；记录的是供应商 usage 报告的 cache read。目录和 Skill 有变化，样本较少，不能把共同前缀、命中比例或单次较快请求当作缓存收益结论。

另有正式冻结前的 2 次预试：原版副本受到共享安装更新影响，优化版遇到 resolver 重试后 HIL，被测试程序取消。这 2 次保留在临时记录中，不纳入对照均值，也不隐去 resolver 不稳定的事实。

## 交付与待验证项

源码和测试已写入两仓库，未提交、推送或重启共享服务。本轮没有更换 data-agent 的共享内核依赖；并行任务将其更新为 `local-910e3b74f74c`，该包包含较早版本投影，**与本轮最终读取指引不同**。最终版本只在隔离副本验证，尚未完成共享服务切换与用户验收。

后续仍需验证 resolver 稳定性、无必要补查/登记、时间比较语义、真实评估模式，以及更多查询和供应商样本。不得将这些未完成项描述为已解决。

精简证据：`packages/agentloop/verification/query-efficiency-20261205/`。其中保留每 Run 耗时、工具状态、质量检查、实际 Skill hash、缓存明细覆盖和原始重放结果；不保存完整 Prompt、私有推理或业务明细。原始隔离数据库位于本机 `/private/tmp/query-efficiency-live-VkrQ52`、`/private/tmp/query-efficiency-live-vWUEc1`，临时目录并非长期归档。
