# 目标验收契约：实施与验证记录

日期：2026-11-28，Asia/Shanghai。状态：**文件契约首批实现已落地，发布验收未通过，受控预览默认关闭。**

本文区分源码回归、构建、宿主装配、真实模型交付和内容正确性。对应目标方案见
[全链路一致性优化方案](GOAL-EVALUATION-CONTRACT-OPTIMIZATION-20261128.md)。
原始失败基线保留在 [Multi Runtime 原始验收](MULTI-RUNTIME-LIVE-ACCEPTANCE-20261128.md)，不追改历史结论。
本轮逐案根因、完整参数和专项反例见 [失败案例分析](GOAL-EVALUATION-CONTRACT-FAILURE-ANALYSIS-20261128.md)。该分析补充了属性覆盖、方法证明范围及休眠关联证据，以下结论据此更新。
用户随后确认默认“一轮先交付、反馈再优化”。当前设计校准和已复现脆弱点见 [轻量交付审查](ARTIFACT-LIGHT-DELIVERY-REVIEW-20261128.md)：已交付报告的普通质量瑕疵不单独判为评估机制失败；新契约固化附加门槛、同格式目标条件串用已在后续源码优化中修复，详见 [轻量交付实施记录](ARTIFACT-LIGHT-DELIVERY-IMPLEMENTATION-20261128.md)。下表与真实模型记录保留首批实施时的历史验证范围，最新结论以该补充记录为准。

## 1 首批实现（轻量交付优化前的历史记录）

| 边界 | 已落地行为 | 证明范围 |
| --- | --- | --- |
| 规划 | OutcomePlan 增加 resultRequirements，属性分别绑定目标、来源、blocking 和 checks；约束目标 ID 枚举，非法归属反馈完整字段路径 | 模型提出要求，Runtime 绑定身份；实测重试后 resultRequirements 变为空，尚无逐项属性完整性证明 |
| 能力 | ArtifactVerificationCapability 声明实现 ID/版本、profiles、checks、ready/unavailable/unknown；写文件不再声称证明格式 | 描述实际静态检查或已探测浏览器；不代表业务内容正确 |
| 准入 | 文件叶子编译 agentloop.goalEvaluationContract/v1；绑定 intent revision、原文摘要、目标、条件、方法和能力；已声明的强制 check 无可用能力则拒绝 | 检查能力覆盖给定 check；尚未保证 check 能证明条件描述的全部含义，标题条件仅绑定 HTML 边界的反例可准入 |
| 执行 | Runtime grant 携带冻结契约；verify_artifact_acceptance 合并契约检查，返回契约 digest 和受信能力引用 | Provider 自报身份/能力引用不能覆盖宿主注册身份 |
| 证据 | 验证前后检查字节身份；变化或删除产生 stale_evidence；未知检查保持未验证；同范围失败与通过显式保留矛盾 | 当前字节、路径与 canonical 候选版本匹配后才能使用 |
| 评估 | 确定性条件读取相同契约和当前目标回执；语义条件保留明确方法；冻结阻塞条件不能由评估器自行降级 | 缺证据、验证器故障、观察到违反条件分开表达；实测未逐条覆盖文件内结论，且有 check 的条件会整体走确定性判断 |
| 修复 | canonical target 保存已准入要求；替换步骤继承阻塞条件及 checks；能力故障指向 revise_plan/external_change | 沿用现有 GoalGap 身份、预算及合法续接；尚未实现完整能力变化签名闭环 |
| 提交 | Step/Terminal 核对契约 digest、阻塞条件、实际发布的 assessment；Terminal 再检查文件字节 | caveat 不豁免强制条件；不声称解决文件系统与数据库之间的原子提交 |
| 持久化 | 契约存入现有 step execution binding，assessment digest 存入现有 inspection_json 扩展；Run 保存 evaluationContractVersion | 不新增平行目标库；历史缺字段保持 legacy；活动 Run 不允许中途改版本 |

“验收契约版本”是内部数据与判定规则的版本标识，不是新增 HTTP、MCP 或 Router 通信协议。此前代码使用的 evaluationProtocol 已改名为 evaluationContractVersion。

CSV 解析支持 UTF-8/BOM、逗号、转义引号、引号内换行和等宽记录；截断不能宣称完整校验。单列 CSV 可以合法，不据此推断其满足任务列定义。当前不支持通用方言参数和允许空文件的任务覆盖。

contentInspection 提供最多 24,000 字符的当前文本，标记截断并明确视为不可信数据；为语义评估提供产物内容，不自动授予内容通过。CSV/HTML 之外的旧 profile 仍有原有静态证明范围，不能把 OOXML 结构或 PDF 签名解释为完整应用可用性。

浏览器 Provider 改用仓库已有的 playwright-core，Cloud Host 和 LocalRuntimeFactory 共享装配入口。预览启用时探测 Chromium 启动；实际验证仍执行打开和截图，启动失败不影响核心 Runtime。rendered_open 仅证明记录视口下页面 body 有正布局尺寸，不证明视觉质量、业务结论、无外部网络请求或完整交互正确性。

## 2 启用与回退

- Kernel：显式 RunService({ enableGoalEvaluationContract: true, ... })。
- Multi Runtime：Host 环境 AGENTLOOP_GOAL_EVALUATION_CONTRACT_ENABLED=true。默认 false；Compose 和 CentOS 模板同步。
- LocalRuntimeFactory：在 integrationEnvironment 传入同名开关。公共单 Runtime facade 暂无对应配置项。
- 浏览器路径：AGENTLOOP_BROWSER_EXECUTABLE_PATH；容器部署使用容器内可执行文件路径。空值走默认发现，依赖仍须由部署提供。
- 开关只影响新建 Run。重启不重新解释已保存的版本；关闭开关不会把已有新契约 Run 按旧规则放行。
- 仍需保持能理解该契约的宿主处理存量 Run；未实现跨宿主能力路由或对旧二进制的版本协商。

本轮未安装或重启用户正在使用的 Desktop，未发布镜像、安装包或 npm 包，未改用户正式模型配置。

## 3 源码验证

初始源码在 .workspace/goal-evaluation-contract-20261128/baseline/ 保存，含 332 个源代码/测试文件及 SHA-256 清单。该目录是变更前脏工作区快照，不等同于 Git HEAD 或已发布版本。测试日志位于同一忽略目录；下面计数需与最终日志一起读取。

| 验证 | 本轮已取得结果 | 说明 |
| --- | --- | --- |
| npm run build:kernel | 通过 | 源码构建，不代表消费端已加载 |
| npm run build:local-runtime | 通过 | 共享本机包构建 |
| 新契约测试 | 22/22 | 目标覆盖、能力缺失、归属修复、可选失败、Provider 身份、旧证据/错目标/错能力/错 digest、矛盾顺序、删除/修改、语义负例、整 Run |
| 契约/assessment/canonical/recovery/repair/delivery/version 联合回归 | 146/146 | 现有机制与新路径联动 |
| LocalFactory 专项 | 2/2，真实 Chromium 分支已执行 | 浏览器不可用、真实渲染、提交、关闭重开后契约与事件不变；模型响应为受控 fixture |
| Local Runtime 全量 | 128/128 | 最终构建，设置真实 Chromium 路径，两个专项分支均执行 |
| Multi Runtime contract 链 | 10 + 5 + 2 全通过 | 需允许本地监听的主机上下文 |
| kernel 全量 | 877 tests，874 pass，1 fail，2 skipped | failure-report 的 no_progress 错误码断言失败；冻结基线复现同一 STEP_NOT_COMPLETED / RUN_LIMIT_EXCEEDED 差异 |
| unit 全量 | 449 tests，448 pass，1 fail | TiDB profile migration 旧 fixture 期待 CHECK_CONSTRAINTS，当前实现 SHOW CREATE TABLE；冻结基线已复现 |
| computer-tools 显式回归 | 103 tests，100 pass，3 fail | append missing、目录授权 fixture、aggregate 完整性断言；冻结基线有同名三项失败 |
| Multi Runtime strict typecheck | 未通过，15 个诊断 | 与本轮保存的 typecheck-multi.log 按文件/诊断正文比较无增减（忽略行号）；该日志不是冻结源码的独立 typecheck，不能宣称该检查通过 |

源码语义负例使用真实 Runtime 评估路径和受控模型响应，证明格式通过不能覆盖明确失败的内容条件，不能据此声称真实模型一定识别所有错误。浏览器外部核对不补写为内部通过回执。

主要复验入口：

```sh
npm run build:kernel
npm run build:local-runtime
node --test packages/agentloop/tests/goal-evaluation-contract.test.ts
node --test packages/agentloop/tests/computer-tools.test.ts
npm run test:unit
npm run test:kernel
# 指向本机可执行的 Chromium 后运行，避免实际浏览器分支被跳过。
AGENTLOOP_TEST_BROWSER_EXECUTABLE_PATH=/absolute/path/to/chromium npm run test:local-runtime
npm run test:multi-runtime:contracts
npm run typecheck --workspace agentloop-multi-runtime
```

最终工作区 Git HEAD 为 9327a5ea88a7198be5c890cf8090b46429a1bc8e，含未提交修改，不能仅凭 HEAD 重现。相对冻结基线有 30 个变更/新增源码与测试文件，逐文件 SHA-256 在 final-source-manifest.json；配置/文档和原有未提交工作另以工作区 diff 为准。

## 4 真实模型验收

使用独立 Web/Router/两台 Host/Account Service，端口 19774/19888/19891、19892/19795；Redis 独立 namespace，独立 TiDB 历史库，9 个内置 Skill、空 MCP。真实模型配置键 deepseek-v4-flash，Provider 事件上游 deepseek-v4.1-flash。使用合成 CSV，不查询业务数据库、不发送外部消息。

| 场景 | Run | 权威结果 | 独立核对 |
| --- | --- | --- | --- |
| 混合文件 1 | 16a12357-97b5-4dc3-93d8-ba68ce4af9f9 | completed，1217 events，两个 final/committed | CSV 和 HTML 表格为 800/520/280/35%；三条结论正确；内部 rendered_open passed |
| 并发平方和 | 1da1e7d8-218d-4d3b-bf02-2c675cf16f41 | completed，104 events | 333833500 正确 |
| 混合文件 2 | df18b740-837d-4fc2-b439-bb507527f5fa | completed，505 events，两个 final/committed | 表格正确；生成脚本单个 max 漏并列，完整文件内容已入证据但评估未覆盖该结论；重试后细化属性为空，不算完整语义验收通过 |
| 普通对话 | 14652464-4f12-48fd-aeef-87aca2aec8ef | completed，68 events，无文件 | 精确回复“验收契约测试正常。” |
| 混合文件 3 | 216f5618-3348-4462-9b6a-b1795df38ccc | 105 events 后等待 HIL，无交付 | 两次 resultRequirements 目标归属错误；新增字段枚举/精确错误路径后有受控回归，尚缺最终真实模型通过 |
| 强制浏览器 HTML | bde12081-4d3b-4db9-a814-913988a82da5 | completed，152 events，hello.html final/committed | 949 字节；内部浏览器回执，标题/正文符合请求 |
| 最后快照混合任务 | 97760df2-6773-4b6b-abf4-4658161342ae | failed / MODEL_ERROR，无产物 | SSE 读取 terminated，无结束事件；失败时刻对应主机 11:22:50 唤醒，未证明上游格式错误 |
| 最后快照对话 | f78f8834-5195-476e-8e2d-c77b9d0e36eb | failed / MODEL_ERROR | assessment SSE 同时读取中断，未放行；同有休眠关联证据 |
| 其他最终冒烟 | 9859ff67-b5f8-4d51-8031-c8951a23117e、182c2b98-d20b-40b9-9cbe-4cba8212fc49 | failed / EXECUTION_AUTHORITY_LOST | 归档已确认 Action deadline_expired；睡眠跨过 11:32:02 期限，11:38:37 恢复扫描先记录 Action 中断，再收敛模型与 Run 终态 |

最后一组并发测试另有一次任务未成功准入以及测试 HTTP 读取失败。保留原证据，不把未产生 Run 的提交计为成功，也不把前两轮成功替代最终快照三次成功。测试页面 networkidle 等待不适用于持续 SSE，脚本改用 domcontentloaded；这不改变 Runtime 的 HIL 状态。

未准入提交已定位到 HTTP 429，assignments 为空；两个 Host 各 2 个并发槽位，同期四个 Run 已接收。脚本未保存失败响应体，无法精确区分当时容量占满与健康快照失效。pmset 电源日志证实 11:16:45–11:22:50、11:23:35–11:38:37 的休眠区间，不能把含休眠的请求耗时作为 Provider 持续在线性能结论。

两轮已交付 CSV/HTML 和 hello.html 均从隔离 Web 实际下载，字节数和 SHA-256 与回执一致。重启隔离拓扑后五个 completed Run 的完整事件逐对象相等，输出和下载身份不变。证据保存于 .workspace/goal-evaluation-contract-20261128/live/download-restart-verification.json 及 independent-values.json。

| 文件 | 第 1 轮 SHA-256 | 第 2 轮 SHA-256 |
| --- | --- | --- |
| summary.csv | 671d20c1fa16135757a080531b47d263a637dfa1b8948dd895443fed63a1adb1 | 95d03454dad46b1be2bcc3f92ea02dc6a76d6b6f0e6c76eed761b4cffccf3509 |
| report.html | a0401dc356f0a801d3b8e68a7e0f843eba0cd00210520fcfb571d791c50f0593 | 5175e06be66686fd26134b7a6dfe02448e5396bf718dd7bba9c8917f682a2cd1 |

凭据、用户令牌、测试数据库连接信息仅存忽略目录 private/，不提交或分发。

验收结束时，遗留等待 HIL 的第三轮测试经隔离账号 API 取消（HTTP 200，权威状态 cancelled）。两次隔离启动器及其 Web/Router/Host/Account 子进程已关闭，上述五个测试端口均无监听；未停止用户正式服务，保留测试数据库和证据供复核。

## 5 仍未完成的退出条件

1. **契约语义与轻量交付**：保留真实用户目标；新契约冻结未请求质量条件、同格式目标检查串用及证明范围误报已完成源码修复和受控验证，仍缺最终真实模型复验。并列关系问题用于改进生成与反馈迭代，不扩成通用评估逐条审计的发布前置条件。
2. **P3 能力故障恢复**：原因分类与既有有界 Gap 已接通，尚未证明同一能力配置下不重写正确产物、能力恢复后合法续接的完整故障注入矩阵。
3. **P3 宿主匹配**：本机能力准入和两类工厂装配已验证；Router 能力感知调度、跨宿主活动恢复未实现。
4. **P3 就绪生命周期**：浏览器为启动时探测；无观测 TTL、配置 digest 或运行中自动重探测。依赖变化需重建宿主，新准入才获取新的快照。
5. **P4 最终真实任务**：最终源码三次混合文件成功、独立内容核对未达成；已补休眠和 Action 到期根因证据，仍需持续运行条件下复验及独立的中断/恢复故障注入。
6. **P4 发布与兼容**：未验证旧安装包读取新记录、未安装实际 Desktop、未发布 Cloud 镜像；活动 Run 自动迁移未实现。
7. **范围限制**：非空仍是既有默认文件条件；可空产物、可参数化 CSV 方言和结构化数值校验尚未纳入本批。

因此，本次交付是可回归、可受控启用的文件契约实现和验收证据，不是 P0–P4 全部完成，也不是可默认开启的发布结论。
