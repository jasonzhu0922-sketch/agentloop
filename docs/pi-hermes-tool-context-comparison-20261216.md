# Pi、Hermes 与 AgentLoop 工具上下文比较

日期：2026-12-16。状态：固定版本源码比较与 AgentLoop 发送边界测量已完成；没有运行 Pi/Hermes 的同任务模型实验，没有调整默认工具集合、布局或执行策略。

## 1. 结论

AgentLoop 存在优化空间，优先级应从“继续压缩 description”转向“减少当轮接口负担、重复状态和需要模型重复表达的绑定”。Pi 的标准编码工具组很小，接口围绕文件与命令；Hermes 的核心集合并不小，通过工具集、延迟工具 schema、条件提示和分层加载控制上下文。两者的上下文都可能随项目说明、Skill 和历史增长，不能概括成始终很小。

本次 AgentLoop 文案与契约整理使合成工具生产者清单净减 1,967 字符，约 3.7%；解析阶段的真实 SDK 发送体净减约 1,600～1,900 字符。这说明仅改措辞难以带来数量级下降。清单不是任何一轮的完整工具集，字符也不是 Token。

## 2. 固定来源与方法

- Pi：`earendil-works/pi`，提交 [`364f058ce42eadf1c50bf198ae6799829ef09466`](https://github.com/earendil-works/pi/commit/364f058ce42eadf1c50bf198ae6799829ef09466)。由 `badlogic/pi-mono` 重定向。
- Hermes：`NousResearch/hermes-agent`，提交 [`aa772f003209b6154b3612687aa4eb3e10ff7bc1`](https://github.com/NousResearch/hermes-agent/commit/aa772f003209b6154b3612687aa4eb3e10ff7bc1)。
- 下载文件逐一与固定 Git tree 的 blob SHA-1 核对；未安装依赖、执行上游代码或读取其用户数据。GitHub API 后续达到限流，未取得 Pi 的 settings-manager.ts，因此不把编码工具工厂等同于所有宿主的默认实际工具集。
- [测量脚本](../verification/pi-hermes-context-comparison-20261216/measure.py)、[工具比较数据](../verification/pi-hermes-context-comparison-20261216/comparison.json)、[来源身份与哈希](../verification/pi-hermes-context-comparison-20261216/verified-source-manifest.json)。Pi 数据来自静态定义及已核实常量代入；Hermes 数据来自该提交的 prompt_surface fixture；AgentLoop 来自合成生产者定义。都不是三套系统的同任务完整发送体。

## 3. 同类工具实际有多长

下表只统计顶层 description，保留字段说明与原有行为，不把上游源码文件大小当 Prompt 大小。

| 操作 | Pi 工具 / 字符 | Hermes fixture / 字符 | AgentLoop 工具 / 字符 |
| --- | --- | --- | --- |
| 读取 | read / 303 | read_file / 546 | computer_read_file / 765 |
| 命令 | bash / 248 | terminal / 750 | computer_run_command / 1,869 |
| 修改 | edit / 326 | 未在本次 fixture 范围测量 | computer_patch_file / 1,854 |
| 写入 | write / 127 | 未在本次 fixture 范围测量 | computer_write_file / 1,089 |

字段结构也有差别：

- Pi read：path、offset、limit；bash：command、timeout；write：path、content；edit：path、edits，内部为 oldText/newText。
- Hermes read_file：path、offset、limit；terminal 有 8 个字段，包含后台执行、PTY、通知与进程保留，参数 schema 为 1,697 字符。Hermes 并非每个工具都极简。
- AgentLoop computer_read_file 的根字段同样只有 3 个，但 select 包含多种精确选择、JSON 查询及连续读回协议，schema 达 2,063 字符。computer_run_command 有 6 个根字段，另承担不可变输入计算凭据和产物绑定。

因此根字段数量不等于认知成本；把长说明机械搬入 schema 也不等于总上下文减少。AgentLoop 的版本、权限、来源与交付语义有必要保留，但应检查哪些值可以由 Runtime 在确定时绑定，哪些规则只需在拥有者表达一次。

Pi 定义来源：[read](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/tools/read.ts#L14)、[bash](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/tools/bash.ts#L41)、[edit](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/tools/edit.ts#L19)、[write](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/tools/write.ts#L10)。Hermes 来源：[read_file fixture](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/tests/fixtures/prompt_surface/tools/read_file.json)、[terminal fixture](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/tests/fixtures/prompt_surface/tools/terminal.json)。

## 4. Pi 小在哪里

1. [标准编码工具工厂](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/tools/index.ts#L164)只创建 read/bash/edit/write。列目录和搜索可交给 bash；也有独立 grep/find/ls 等工具与其他加载方式。SDK 允许宿主或配置修改选择，不是所有会话永远四个工具。
2. [System Prompt](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/system-prompt.ts#L101)只组装当前声明工具的 snippet/guidelines，并用 Set 去除相同规则；项目上下文、Skill 目录和其他片段按实际输入追加。它仍有额外工具提示，不能只算四条 description 就称为完整工具开销。
3. [Skill 目录](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/src/core/skills.ts#L364)主要给名称、用途和路径，匹配后读取正文。并非把全部 Skill 正文提前注入。
4. read/bash 默认结果上限为 2,000 行或 50 KiB；bash 截断输出保存到临时文件。[压缩文档](https://github.com/earendil-works/pi/blob/364f058ce42eadf1c50bf198ae6799829ef09466/packages/coding-agent/docs/compaction.md#L30)说明其摘要与保留近期历史的机制。这些会影响长会话大小，但不能直接照搬为 AgentLoop 新正文释放策略。

Pi 的直接路径少了 AgentLoop 的独立计划、Result 消费、验收和正式发布协议。不能通过删除我们的正式边界来复制工具数量，也不应为缩小目录把有界执行器改成任意 shell。

## 5. Hermes 小在哪里

1. [核心工具声明](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/tools/toolsets.py#L33)有 **41 个名称**；运行时还检查平台、工具集和实际可用性。41 不是实际每轮发送数量。
2. [延迟加载实现](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/tools/deferral.py#L434)把 MCP、插件和显式 defer 名单中的工具放到 tool_search/tool_describe/tool_call 后面。核心工具通常直接提供，但名单可覆盖低频核心工具。
3. [默认配置](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/hermes_cli/config_defaults.py#L1924)包含 computer_use、session_search、image_generate、todo_list、process_manage 等低频工具。auto/on 在存在可延迟工具时启用；目录预算为 `min(上下文的 5%, 4000 tokens)`，估算采用字符/4，超额目录逐级降为名称或简短服务器摘要。**5% 是目录预算，不是当前启用阈值。** schemas.py 中“超阈值启用、核心永不延迟”的注释已落后于实际调用实现，本比较以 deferral.py 与配置为准。
4. [提示组装](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/agent/system_prompt.py#L585)按工具、模型和开关提供相关指导；[稳定/上下文/易变三段](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/agent/system_prompt.py#L775)服务缓存布局。缓存降低未命中输入成本，仍占完整上下文窗口；不能据缓存展示断言总上下文更小。
5. [execute_code](https://github.com/NousResearch/hermes-agent/blob/aa772f003209b6154b3612687aa4eb3e10ff7bc1/tools/code_execution_tool.py#L868)支持多次工具调用和数据过滤后只打印选定结果，减少中间输出进入模型的机会。其自身说明很长，也增加执行与授权复杂度，不能视作无成本替代品。

## 6. AgentLoop 的实际证据和建议顺序

本次真实模型合成任务仅要求检索一个文本文件并交付 JSON。执行阶段 inputTokens 从 20,533 增长到 28,990；调用前 Runtime content 从 38,357 增到 58,123 字符，工具定义从 27,483 增到 29,444 字符。这是该次调用序列的观测，不代表所有内容重复，也不是与 Pi/Hermes 的质量或成本排名。需要继续按类型化来源拆分有效新证据、重复包装和历史增量。

建议依次处理：

1. **单一当前决策视图。** 从既有 CanonicalRunState、当前工作和正式 Result 投影一次当前目标、有效约束、必要精确输入与未决失败。当前关键值直接可见；其他精确重复载体复用同一值。保留原始事实和原生消息配对，不靠年龄或未引用删除历史。
2. **减少模型重复绑定。** 已明确选定输入、当前工作与唯一合法目标时，由 Runtime 绑定可确定的身份与能力；存在多个合法候选时让模型判断一次。需要版本化接口或改变旧行为时单独迁移，保留旧 Run 读取恢复，不静默改默认策略。
3. **区分能力目录和调用教程。** 解析/规划使用足以判断适用性的能力说明，执行工具保留完整字段契约。当前 toolSummaries 仍携带完整 description，并可附带 catalogSummary，不能把字段存在当成已经只发送摘要；须核对真正消费路径，避免同时发送两套说明。
4. **继续工具定义标准化。** 用途与关键副作用在 description，字段单位/范围/默认值/互斥在 schema，当前授权与绑定在 Runtime，失败修正给结构化诊断。优先审计命令、修改、写入和读回接口；不能仅把文字换位置后宣称压缩成功。
5. **外部 schema 按需加载作为后续独立议题。** 先测真实 MCP/Skill schema 在每阶段的占比，再评估是否需要发现入口。需要保持即时撤权、当前 schema、实际授权、选择质量、旧宿主和代理兼容。已有 search_history 查的是历史证据，不负责工具发现。

每项同时记录首次正确调用、修正次数、实际请求大小、缓存 usage 覆盖与最终交付质量。Prefix Cache 不替代上下文减少；应用验收也不能由内核单测替代。

## 7. 当前实施边界

已实施的共享 schema 构造、说明归位及历史提示去重见[工具契约标准化记录](tool-context-standardization-results-20261216.md)。本比较没有新增上述当前视图、自动绑定或延迟工具协议，也没有安装、重启、提交或发布。
