# Resolver 历史输入选择与绑定

## R0 责任与影响范围

5b296833 的三次提案都要求执行并交付文档，选择 none 且未选目标。八个历史 Run 中有两次相同提问，只有一份结果包含用户所需的分析。三次意图请求消耗 74,738 个输入 Token，尚未进入 Plan。保留原失败证据，不重放历史操作。

| 阶段和消费方 | 当前来源和重复项 | 目标与失效条件 |
| --- | --- | --- |
| RunService → Resolver | 当前原文、HIL、历史输入、上传、目标、Result 和文件目录、能力摘要。独立填写关系、输入和目标可能产生无来源的组合 | 只选择适用的对象和变化。目录由工作集派生，选择 Result 或唯一文件后无需重复提交生产者。独立的目标和上传仍可单选或组合。发现历史后重新核对候选 |
| Resolver → 修正 | 仅缺绑定也重建历史和全部提案 | 根据同一输入定义生成局部可选项，保留未受影响的草案、原文与来源，排除不参与判断的能力目录。合并后完整重验。授权、候选、时钟或用户要求变化时旧草案不可直接执行 |
| Runtime → Plan / Admission | 正式意图、生产者、版本和来源约束由 Runtime 确定，Plan 选择工作方法 | 复用正式 Result 引用和 Step 输入。比较时保留各自来源，不能用第一份的时间或权限覆盖其余输入。不得依赖顺序、文件类型或业务词绑定 |
| Execution → Assessment | 当前 Step 输入、受权读取与交付证据 | 正文按当前权限精确准备。摘要只用于发现。检查实际消费与交付，禁止用重新执行代替读回 |
| 保存与消费 | 已提交的单结果、历史事件及拒绝证据，Local Runtime、Desktop、Multi Runtime、模型代理 | 保留正式单输入及既有读取。未提交的候选按当前契约重新验证。检查 Chat / Responses、重开、撤权和消费方。data-agent 单独迁移 |

本轮不增加独立分类器、状态账本或执行入口。缺少可见候选时可发现历史，真实用户歧义可澄清，技术选择错误不能转成用户前置条件。

## R1 对象和约束

历史选择由 [resolver-history.ts](../packages/agentloop/src/runtime/resolver-history.ts) 从当前工作集生成。候选编号仅在本轮投影中有效。多个历史目标并存时，工具契约要求独立任务、显式目标、具体内容选择三者至少满足一项。解析器独立核验真实归属与可用性，包括同路径不同版本、无效编号和重复来源。目标可以与输入生产者不同。即使只有一个文件也不能据此认定用户要修改它。

Resolver 的 `reusableResultCandidates[]` 投影将 `candidateId` 替换为可直接提交的 `inputMode: { resultCandidateId }`。历史读取工具仍以该对象里的编号读取。单项继续使用 `inputMode` 的 Result 对象、路径、`none` 或 `refresh_sources`。多份并列 Result 由同字段一次提交对象数组，至少两项且互异。正式意图仍用 `prior_result`，单项使用 `targetResult`，并列项使用 `comparisonResults`，两者互斥。跨生产者且无独立目标的比较不选主 Run，不从首项继承时间或权限。多份 Result 的每份时间覆盖单独检查。新组合只支持已发布 Result，上传仍使用原有独立选择。多个任意路径的混选不在此次新增范围。

Plan、当前工作、回复就绪检查与评估保留并列引用，Admission 检查交付步骤是否覆盖每份被选输入。Local 的记忆结算逐项记录依赖。目标被新上传替换时去掉旧消费边。旧单项记录不需要改写，未提交的修正草案受当前 schema 与来源摘要约束。接入多项输入的应用应同时更新内核和消费者。

## R2 修正与重验

缺目标或候选无效时，复用现有 `submit_conversation_turn_correction` 及草案版本。只开放诊断字段，纯历史选择修正不再附带能力、Skill 和工具目录。保留原始用户要求、草案、来源候选与按需读取手段。合并后重新执行完整来源、时间、方法与交付校验。没有新依据而重复同一失败选择时停止。上传与历史指代冲突等需要重审语义的情况仍可重建，不把内部编号交给用户填写。

## R3 回归矩阵

| 范围 | 验证入口和判断 |
| --- | --- |
| T1、T2 独立任务 | first-decision、conversation-reconstruction 覆盖无历史快路径和有历史的新目标 |
| T3、T4 成果加工 | conversation-reconstruction、resolver-input-conflicts、Multi Runtime 的 cloud-task-tool-authorization 分别检查正式结果、文件、目录和多个交付文件 |
| T5、T6 同名与失败历史 | conversation-history-source-consumption 读到摘要外的精确字段，conversation-reconstruction 检查失败记录和可复用结果的独立性 |
| T7、T9 时间与上传 | runtime-clock 检查时间与绑定按依赖修正，turn-uploads 检查当前附件、历史和更正 |
| T8 多结果 | resolver-history 检查两份精确值、各自引用、错选及遗漏拒绝、SQLite 重开与 Plan 输入。Local memory-settlement-evidence 验证分开的依赖 |
| T10、T11 权限与历史发现 | conversation-history-discovery 检查重开后撤权、分页与未知覆盖。conversation-history-source-consumption 检查 Chat 和 Responses 原生配对 |
| T12 至 T14 歧义、修正、停止 | conversation-reconstruction、resolver-history 检查澄清、局部修正工具的双协议发送体和无进展停止 |

以上项目主要是结构与消费路径回归。HTTP 发送体由测试拦截核对。交付字段的测试分别验证原始 JSON Schema 关闭额外属性与 Runtime 实际拒绝，避免 Zod 4.6.7 转换带 anyOf 的对象时错误接受未知字段。

真实模型验收使用本机 Router、隔离数据库和临时工作区。先以合成回复建立八份历史，最后两次提问相同，一份缺少数据，另一份有明确数值。分别要求生成 DOCX 和自包含 HTML，检查选中生产者、正式文件提交、回读正文中的两个值。复验会使用模型额度。

```sh
npm test --workspace @zhujun/agentloop
node packages/agentloop/scripts/verify-first-decision-live.mjs model-74da0574 --history
```

### 2026-12-20 实测

内核两个默认套件共 2,246 项，2,244 通过，沙箱 Python 的 DNS 与 HTTPS 检查跳过。单独运行用户指定方法、历史搜索、历史选择相关 18 项通过，包含与默认套件重复的用例。临时构建内核和 Local Runtime，Local、Desktop、Multi Runtime 源码类型检查通过。定向消费测试分别通过 45、53、16 项。没有覆盖正式 dist、安装应用或重启服务。

隔离验收采用 `history-prefix-v1`、`auto_approve` 和已配置的真实模型。初版在相同两类输入上观察到各一次局部修正后交付。目录直接给出选择对象、输入与关系字段相邻后，最后一次抽样如下。

| 产物 | 意图请求 | 意图输入 Token | 修正 | 全程模型请求 | 全程输入 / 输出 Token | 交付检查 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| DOCX | 1 | 11,565 | 0 | 4 | 82,752 / 798 | 正确来源，已提交，回读 word/document.xml 含两项数值 |
| HTML | 1 | 11,567 | 0 | 5 | 121,001 / 1,485 | 正确来源，已提交，回读 HTML 含两项数值 |

未验证文件视觉质量、全部业务结论或真实数据。合成历史与原会话的附件、工具和产物目录不同，不能直接按原 Run 计算节省比例，也不能从单组结果归因首轮成功率、速度或缓存收益。原 Run 仍为失败记录。
