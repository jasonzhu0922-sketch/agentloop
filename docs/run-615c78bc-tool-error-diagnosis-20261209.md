# Run 615c78bc 工具高失败率诊断

## 结论

本次不是外部服务不稳定造成的集中失败。直接失败集中在模型生成的工具调用和修复代码；上游 `build-dashboard` Skill 对“自包含”的矛盾要求触发了不必要的修补链，内核路径扫描误报又阻断了一次修复。恢复机制没有在跨错误类型、跨参数变化的连续失败中及时收敛。

另有独立的内容正确性问题：上传原始文件的正文与游戏文件名不符。即使所有工具调用成功，也没有足够的游戏设计证据支持当前页面内容。

## 证据与范围

- 完整 Run：`615c78bc-b37b-4981-899d-7eb945a81661`；Runtime：`general-01`。
- 时间：2026-12-09 10:13:33 至 10:21:44，Asia/Shanghai，约 8 分 12 秒。
- 实际执行模型：`qwen3.8-flash`，来自 `model.request.completed.request.model`，不是根据模型显示名推断。
- 归档根目录：`apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/61016cee772d3be555dff6eefdfb97e5cd9890a33272669386685b6e904ee9f5/`。
- 事件：该目录 `events/1-250-18de8719bc19d1d82bc55d95c113110dc822753ff0dfda59aa117ce3a3636ce8.json`、`events/251-500-682ebb618aa3a825c09cf48eae5257ed013ecb545e7e05fd8c4ef7a4d24b4e61.json`、`events/501-667-a11373f4b1f9754093299efba367b20580a8e60c562047dcb64686b12b6d2dcd.json`；合并后 seq 1–667 连续。
- 快照：同目录 `snapshots/667-a936a0ffa3e963c772ce7e854a326df56d2d3a961b4937a311b331658d524290.json`，含 Run、Plan、Step、执行宿主、源文件和 terminal outcome。
- 结果为用户取消（seq 667），无最终 output、result 或 delivery receipt；没有 `register_artifacts` 成功记录。

## 失败率应按操作结果统计

以 16 条 `assistant.tool_call.committed` 的实际工具尝试为分母；不把 `action.failed`、`execution.failure_observed` 重复计入，不把第 2 轮纯文本候选拒绝计入工具调用。

| 工具 | 尝试 | 操作成功 | 未成功 | 未成功率 |
| --- | ---: | ---: | ---: | ---: |
| computer_run_command | 9 | 0 | 9 | 100% |
| computer_patch_file | 3 | 0 | 3 | 100% |
| computer_write_file | 1 | 1 | 0 | 0% |
| load_skill | 1 | 1 | 0 | 0% |
| read_source | 1 | 1 | 0 | 0% |
| verify_artifact_acceptance | 1 | 1 | 0 | 0% |
| 合计 | 16 | 4 | 12 | 75% |

12 次未成功包括：7 次参数准备拒绝、3 次 `tool.failed`、2 次工具成功返回但子进程 exitCode=1。只统计 `tool.failed` 会漏掉大部分失败；`tool.completed` 不能代表操作成功。验收工具操作成功也只表示其承诺的检查成功，不代表游戏内容或自包含要求已验收。

## 逐次失败链

| 轮次 | 事件 seq | 工具 | 已证事实 |
| --- | --- | --- | --- |
| 5 | 275 / 277 | patch | 同一 hunk 同时给 startLine 和 match，被拒绝。 |
| 7 | 326 / 328 | patch | 第二个 hunk 缺少 replacementLines；报错中的“at most 2000 strings”并不证明超长。 |
| 8 | 348 / 360 | patch | 把图表锚点定位在第 200 行，实际候选在第 279 行；expectedLines 不匹配。返回了 patchRecovery，但后续没有成功 patch 或读取文件的调用。 |
| 9 | 377 / 389 | command | 执行 node --check HTML 文件；预检拒绝将 HTML 作为 Node 入口。该拒绝符合入口约束。 |
| 10 | 446 / 448 | command | 使用了写文件的 path/content/mode 参数，没有 command/args。拟写 fix_selfcontained.py 的调用未执行。 |
| 11 | 467 / 480 | command | 执行尚未创建的 fix_html.js，返回 MODULE_NOT_FOUND，exitCode=1。 |
| 12 | 498 / 510 | command | node -e 内联代码被误判含越界绝对路径，命令未启动。 |
| 13 | 561 / 563 | command | 再次把 path/content 写文件参数提交给 command 工具，仍缺 command/args；fix_html.js 未写入。 |
| 14 | 583 / 596 | command | node -e 代码末尾多了 ]，SyntaxError，exitCode=1。 |
| 15 | 614 / 616 | command | args 是字符串，不是数组；被拒绝。 |
| 16 | 636 / 638 | command | 再次 args 字符串；被拒绝。 |
| 17 | 657 / 659 | command | 原样重复上一轮 args 字符串；被拒绝；seq 665 才记录 loop.no_progress。 |

事件定位以实际错误事件为准；工具调用参数超过事件投影限制时，应读取其 argumentsRef，不能把投影对象误认为模型实际传参。

## 根因一：Skill 对自包含的定义自相矛盾

seq 82 的已加载 Skill 正文：

- 第 35 行：self-contained、no server or dependencies required。
- 第 99 行：生成 single self-contained HTML。
- 第 117 行：Chart.js included via CDN。
- 第 130 行：Use Chart.js for all charts。
- 第 164、165 行：模板引用 jsdelivr 的外部脚本。
- 第 945 行：再次声称 fully self-contained。

模型第 4 轮生成的 HTML 确实含 1 个 CDN script 和 3 个 new Chart 调用，随后持续尝试将其替换为内联 Canvas。这是本次进入复杂修补链的上游诱因，不能单纯归咎于模型无故不遵守自包含要求。

归属：Skill 的模板、流程与依赖策略。应先统一自包含契约，并选择适合游戏介绍页面的工作流；不能在通用内核硬编码 Chart.js 或游戏介绍场景。

## 根因二：模型连续违反工具契约，反馈后仍未纠正

已证行为包括 patch 定位模式冲突、必填字段缺失、错误行号、工具名与参数形状混用、未创建脚本即执行、JS 语法错误，以及三轮 args 字符串。

第 16、17 轮 `assistant.streaming` 中的完整 arguments JSON 自身就把 args 编成字符串，与 committed 参数及拒绝诊断一致。因此，这两轮不是仅因事件投影而显示错误类型，也没有证据表明是工具执行器把数组改成字符串。

工具目录始终为 full、37 个工具；后期 execution 输入从第一轮 27,478 tokens 增至 77,329 tokens。这个规模可能增加选择和纠错负担，但本次没有做模型或上下文的对照试验，不能把“长上下文导致模型失能”当作已证根因，也不能根据单个 Run 推断该模型总体工具可靠性。

归属：模型调用质量及 Runtime 的修复交互。修复应让当前失败字段、真实前置文件状态与下一项动作保持清晰；不能通过把字符串静默当数组、替换工具名等方式掩盖契约错误。

## 根因三：内核将代码片段误识别为绝对路径

seq 510 拒绝理由是命令参数引用了工作区外绝对路径。但原始 node -e 代码只使用工作区相对文件名，扫描器提取出的所谓路径是 `/*`、`/new`、`/g`。

对应实现：`packages/agentloop/src/computer/computer-executor.ts` 的 `assertCommandArgumentsDoNotEscape` 和 `absolutePathCandidates`。后者按正则扫描整段代码中的斜杠片段，无法识别 JS 注释、字符串锚点和正则表达式。

本次已做无副作用复现：直接调用当前源码的预检函数，原样第 12 轮 args 被拒绝；仅包含 `const marker='/* ============ 图表 ============ */';` 或 `const n=(s.match(/new Chart/g)||[]).length;` 也会被拒绝。没有执行这些命令。

这是确定的内核误报，应该在命令参数与源代码的解释边界修复，同时保留真实越界路径检查。第 12 轮代码本身还存在其它问题，解除预检误报不意味着它就一定能够成功修补。

## 根因四：恢复判定分散，错误链被延长

本诊断之后已按用户指定顺序完成源码修复与消费路径验证，范围和证据见[修复与验证记录](run-615c78bc-repair-results-20261209.md)。服务尚未重启，也没有真实模型新 Run；本文所列原 Run 结论保持基于持久化事件。

准备阶段 7 次拒绝没有进入 `execution.failure_observed`；后者只累计 seq 362、391、482、512、598 的 5 次失败，全部继续执行。执行失败族在 execution_error 与 nonzero_exit 之间切换，同族连续数重置；执行失败阈值尚未达到。

准备失败另有按工具及参数签名比较的逻辑。第 15、16 轮虽然都是 args 类型错误，但代码参数变化，直到第 16、17 轮参数相同才触发 seq 665 的 no_progress。

这解释了为什么有 12 次未成功操作却很晚才进入无进展处理。应在现有通用恢复边界结合当前 Gap、结构化参数错误和“是否有实质文件进展”判断，而不是只比较完整参数是否原样重放。

## 其它正确性问题与验证边界

源文件名是游戏施工总表，但 seq 125 的完整 read_source 正文是“修复知识库幻觉”的聊天记录。已读取持久化原始上传文件：9165 bytes，SHA-256 与 sources.sha256 完全相同，开头也是该聊天记录。因此错配已经存在于保存的上传原始文件中，不是本次 read_source 摘要截断造成；尚未追踪更早的上传或文件选择过程，不能断定是谁替换了内容。模型仍称已完整读取“设计文档”，没有识别输入不支持游戏设计事实。

seq 308 的验收只覆盖路径、非空、哈希和可读性。accepted 不证明自包含、浏览器运行或事实准确。当前 HTML 的 SHA-256 仍等于第 4 轮初始写入版本 `dc16beaf0c4bf97b4e8d93206c619c4823aecfd41db455152def17d70e454861`，即所有后续修补均未成功改变该文件。

本次完成了归档事件、终态、原始上传字节、当前 HTML 身份及当前源码预检的只读核对。未修改内核、Skill 或运行数据，未重启宿主，未运行新的真实模型 Run。本报告不宣称修复或应用兼容性验收已经完成。

## 建议处理顺序

1. 修正实际部署的 build-dashboard Skill 自包含契约，并核对上传源文件；先确保目标和输入成立。
2. 在通用命令边界修复注释/正则被当成路径的误报，覆盖真实越界拒绝与合法内联代码两个方向。
3. 在通用恢复边界统一观察准备拒绝、执行失败与实质进展；按结构化失败原因修复，避免参数变化造成无效续跑。
4. 用相同任务和工具 schema 做新的真实模型验证，分别统计参数拒绝、预检拒绝、子进程失败和最终交付质量；再判断是否需调整模型或上下文策略。

任何后续内核改动均需按 AGENTS.md 排查 Desktop、Multi Runtime 及下游消费路径；涉及上下文或模型编码时同时覆盖 Prompt 布局和供应商实际请求体。
