# 前缀缓存复用实施与验证记录

日期：2026-12-17

结论：已完成 C0/C1/C2 源码候选和 C3 定向核对。消除了动态工具偏好排序及首次观测 schema 开关造成的结构变化，但实模未证明稳定成本收益，不满足收益验收条件。候选已构建、打包；没有安装、重启或发布，没有把正在运行的 Multi Runtime 切换到候选。

2026-12-18 集成更新：此前 Recovery/Multi 能力迁移失败已修复，新的冻结候选完整内核执行回归与消费方类型检查通过。全测试夹具静态类型仍未通过，冻结后的主树目标继承改动未纳入。包身份、Data Agent 同步迁移及准确边界见[集成验证记录](prefix-cache-integration-results-20261218.md)；本页以下保留当时实验与验证事实。

2026-12-18 实模复验：在包含目标继承修正的独立源码快照上，使用同一 Router 模型目录完成五组 PDF/路线 baseline、C1、C2 共 30 个 Run。C2 双方成功交付配对的未缓存输入呈下降方向，但只有每场景 3 对，且 PDF 仅 3/5 完成交付；C1 PDF 仅 2/5，未满足正确性与五组成功配对门槛。详见[实模效果复验](prefix-cache-real-effect-results-20261218.md)，不宣布缓存收益。

## 实施边界

- C0：复用 SDK/transport 现有观测点、作用域与 attempt 身份；增加有序目录与按工具名比较的摘要，区分成员、同名完整定义/schema、仅排列变化。工具名和定义仅存 SHA-256；逐工具明细最多 256 项，超限或身份不唯一时明确标明明细不完整/unknown。固定 system、Skill 正文、动态 system/Runtime 使用类型化 sections 分组；装配摘要与最终 wire 验证分别记录。撤销的 section 另记 removedComponents。
- C1：删除首次装配和 await 后重新 materialize 的偏好排序，使用本轮正式候选的注册顺序。建议仍在现有动态 step frame；没有保留上一请求目录。实验另比较工具标识排序，未将该排序设为生产默认。
- C2：`updates` 成为稳定、可选的语法，删除内部 `hasObservations` 参数及全部当前调用方。真正更新仍须通过原 reducer 的已提交、同 Run/Plan/Step、当前已提供证据及 revision 校验。首轮无观测、空引用、虚构/旧 Run/跨 Step 引用不能生成事实。MCP、宿主保留字段、非 object schema 和内核控制的业务参数边界保持。
- C3：保留 legacy、stable-prefix-v1、history-prefix-v1 的定义和默认值，核对时间、bound Result、Skill 身份/正文、纠正、撤权、reasoning continuation、具名 toolChoice、strict、无工具收敛及两协议最终编码。没有修改角色顺序、历史释放、阶段工具范围或来源选择。

核心修改位于 `agent-loop.ts`、`decision-context-transport.ts`、`models.ts`、`prompt-cache-diagnostics.ts`。两个新增结构回归已加入 `scripts/run-test-suite.mjs`。C3 还迁移了 Local 模型 fixture 到当前按顺序提交判断的评估协议，并修正执行器测试对 macOS `/var` 和 `/private/var` 别名的比较；没有改变评估或执行器生产逻辑。

## 来源与实验设计

正式输入来自 Multi Runtime 的 `data/runtime-archives`，不是 Desktop 数据库：

- PDF：`e77decdf-227c-483d-9223-4ab814930b47`，原请求“把两份文件合并吧”。两份原 PDF 为 14 页和 6 页，实验前校验原 SHA-256，未改原文件。
- 路线：`7ca89b63-d046-4f07-a50f-07b0a48a8e48`。把已完成的“上海到杭州”“到武汉”等会话事实导入隔离 SQLite，再发原来的乌鲁木齐请求；第一条真实工具结果后提交原纠正“哥们，是上海到乌鲁木齐”。历史 Run 仅作为已完成事实读取，没有执行或恢复旧 Run。
- 模型固定为 Multi 当前目录 revision 8 的 `deepseek-v4-flash` / `deepseek-v4.1-flash`。使用当前 Router 集成加载与撤权检查、真实模型评估、history-prefix-v1，以及 Multi 的工具策略。标准执行器在每个工作区检查 Python/pypdf，命令限制在隔离工作区。
- PDF 的实验答案固定为按原上传顺序拼接 PDF、保留页内容和排版。仅在模型给出唯一明确的“拼接 PDF”选项时回应，其他澄清保留待处理，不能算交付。原始先验中的未交付也保留。
- PDF 独立核对输出 20 页，并逐页比较内容流、文字、页面几何和旋转与原两份文件拼接序列。路线检查当前目标及模型评估通过；最终路线内容没有另做完整人工事实审计。

主实验为 5 组 × PDF/路线 × baseline/C1/C2，共 30 个新 Run；另做 5 组 × PDF/路线 × 注册顺序/标识排序，共 20 个新 Run；保留先验 2 个新 Run。另有 2 次使用已退役构造选项的脚本准备失败，没有发出模型请求，记录为 setup-failure，没有计入 Run 收益。

baseline 是冻结当前源码后仅反向还原 C1/C2 请求行为，C0 对所有版本一致；它不是历史部署二进制。所有版本均走当前单入口，必要规划仍为 planDraft/v2。注册/标识排序实验冻结时工作区已有并行能力归属迁移，源码基底与主实验不同；只能在各自实验内部比较，不能跨目录合并 C1 数据。

两实验部分时间重叠，供应商冷缓存、跨样本共享缓存和模型随机性不可控。没有添加 nonce、填充或供应商预热请求。价格版本未核实，没有计算金额收益。

## 实模结果

主实验全部样本：

| 任务 | 版本 | 交付/Run | 模型请求 | 已报告输入 Token | 缓存读取 Token |
| --- | --- | ---: | ---: | ---: | ---: |
| PDF | baseline | 3/5 | 29 | 748,115 | 318,848 |
| PDF | C1 | 4/5 | 41 | 1,090,078 | 487,424 |
| PDF | C2 | 5/5 | 48 | 1,323,934 | 584,960 |
| 路线 | baseline | 4/5 | 31 | 761,120 | 312,576 |
| 路线 | C1 | 5/5 | 39 | 824,781 | 332,928 |
| 路线 | C2 | 5/5 | 36 | 820,747 | 311,168 |

失败、未回答澄清、用户纠正中断都计入；未交付 Run 的低输入量不能解释成节省。主实验路线 C1/C2 的缓存明细覆盖全部 started 请求比例分别为 87.2%/91.7%；未取得 usage 的中断保持 unknown，不补零。各阶段和尝试的覆盖、输出 Token、耗时分布、纠正与第一轮目标状态均在 analysis.json 中。

仅比较同组双方均交付的样本，未缓存输入定义为已覆盖输入减供应商明确报告的缓存读取：

| 比较 | 任务 | 有效成功配对 | 候选输入变化 | 候选下降的配对数 |
| --- | --- | ---: | ---: | ---: |
| baseline → C1 | PDF | 2 | +11.4% | 0/2 |
| baseline → C1 | 路线 | 4 | -2.9% | 3/4 |
| C1 → C2 | PDF | 4 | -3.8% | 2/4 |
| C1 → C2 | 路线 | 5 | +3.6% | 2/5 |

标识排序对照中，注册顺序 PDF 3/5、路线 1/5 交付；标识排序 PDF 3/5、路线 0/5 交付。PDF 仅 2 个双方成功配对，标识排序未缓存输入增加 15.3%；路线没有有效成功配对。该实验不能证明哪种排序整体更优。候选保留注册顺序，以减少对既有工具呈现的额外调整；不宣称该选择已通过收益验收。

主实验 Execution 归因：baseline 有 5 次 `order_only`、3 次同集合定义变化；C1 为 0 次 `order_only`、4 次同集合定义变化；C2 两者均为 0。候选控制出现/移除造成的真实成员变化继续发送，没有为缓存固定控制可用性。

路线首决仍会沿用杭州目标、保留冲突约束，随后靠用户纠正收敛；初始澄清也有波动。C1/C2 没有修改 Resolver，因此不能将初始解析结果差异归因于缓存优化。这些失败保留给上下文精简与目标继承方案，不在本批添加场景修补。

## 验证与开销

- 与主实模同源冻结候选：331 项定向回归通过，覆盖真实循环、await 后目录重建、撤销、首次观测、精确证据、Skill/MCP、Chat/Responses 发送体、schema/strict 和执行器。
- 当前 Local 配置重开与 Multi 代理测试：25 项通过。包含两种协议、持久化布局、旧默认值与原生高优先级尾部。
- Data Agent：绑定冻结候选声明的全量类型检查通过；绑定冻结候选模块的 49 项真实消费回归通过，包括 MCP→Result→恢复/当前证据→计算/导出/登记，以及真实 DataAgent current-work 流程。模型和业务数据为测试夹具，不是实模问数业务验收。使用已含 openpyxl 的标准 Runtime Python；先前错误解释器导致的失败日志仍保留。
- 当前内核构建、Desktop 构建/类型检查、Local 构建、Connector SDK、Feishu、126 Mail、WPS 构建通过。实际安装后的关键流程、服务重启和业务验收未验证。
- 2026-12-17 当时的整合失败：主树为 1297 通过、1 失败、2 跳过；失败是 `candidate-recovery-chain` 的 prepare rejection→Recovery，错误为 `external_api_call` 能力无法准入。Multi 当时有 6 项旧 `capabilities` 字段类型错误。上述失败已在 2026-12-18 冻结集成候选中修复，见新记录，不反向改写历史日志。更早的已删除导出和快照资源路径装配失败也保留；331 项是当时定向验证的边界。

C0 离线夹具为 37 工具、39,174 工具字节、115,788 总 wire 字节，每版测 1,400 次。旧 observer 中位每次约 0.201 ms，新 observer 约 0.330 ms，新增约 0.129 ms；CPU 新增约 0.139 ms；序列化记录从 1,694 增至约 11,950 字节，增加约 10,256 字节。它是观测器开销，不是完整 Runtime 装配耗时或供应商时延收益。完整装配前后的独立 CPU 配对尚未完成；现有 preparation/verification 和实模请求耗时保留供核对。

## 产物和剩余边界

- [主实验完整分析](../verification/prefix-cache-reuse-paired-20261217/analysis.json)、[源码身份](../verification/prefix-cache-reuse-paired-20261217/source-manifest.json)。每个 live 子目录保留 summary、事件、Run 及 PDF 独立核对。
- [标识排序完整分析](../verification/prefix-cache-identifier-20261217/analysis.json)、[该实验源码身份](../verification/prefix-cache-identifier-20261217/source-manifest.json)。
- [先验、日志与开销证据目录](../verification/prefix-cache-reuse-20261217/)、[331 项定向回归](../verification/prefix-cache-reuse-20261217/frozen-targeted-regression.log)、[开销测量](../verification/prefix-cache-reuse-20261217/diagnostic-overhead.json)。
- [当前主树全量回归](../verification/prefix-cache-reuse-20261217/current-integrated-kernel.log)、[当前 Multi 类型错误](../verification/prefix-cache-reuse-20261217/current-integrated-multi.log)。同一 prepare rejection→Recovery 回归在主实模同源冻结候选上单独通过，见[冻结 Recovery 对照](../verification/prefix-cache-reuse-20261217/frozen-recovery-boundary.log)；不能将该结果替代主树整合。
- [冻结候选包](../verification/prefix-cache-reuse-20261217/zhujun-agentloop-0.1.0.tgz)：SHA-256 `edb0397dbce512ca5fd6e8fce31055064aad4768fd83eb25fddbbb201454fa07`。主实验 C2 源码身份 `a78728d6c302b745357e7b18d9901b7fb8e0b000f8bf66f753fa2826de4b7e59`。该包不包含后续并行能力归属迁移，不能冒充当前主树整合包。

新的集成候选及一次实模复验已于 2026-12-18 完成，分别见[集成验证记录](prefix-cache-integration-results-20261218.md)和[实模效果复验](prefix-cache-real-effect-results-20261218.md)。实模输入下降只有不足五组的成功配对，且 PDF 交付率未保持；仍需处理该交付不稳定并补足稳定成功配对与装配开销。当前不发布缓存收益、不调整默认布局、不安装重启。
