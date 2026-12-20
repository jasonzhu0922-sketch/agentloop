# Run cc5479f8 固定领域上下文与耗时追踪

2026-12-15。只读追踪，未修改内核、Data Agent、配置或重新执行查询。

## 结论

该 Run 的 focused 领域上下文接入、持久化更新和执行请求装配链路已工作；尚不能据此宣称首次正确率或性能收益成立。模型完成任务前经历三次 SQL 准入拒绝，均在数据库查询开始前。总耗时 127.851 秒，其中 10 次模型请求合计 114.013 秒，占约 89.2%。

固定领域状态保留了同一个准备上下文及三个所选口径，后续修复没有重新发现或重新准备。但仍未把已有约束稳定落实为一次正确 SQL；错误细节在 reducer 中丢失，最终请求还有精确执行范围 need 未满足。当前更接近“可持续维护的业务视图已经接通”，并非“高效的首次决策已验收”。

## 正式身份与证据

- Run：`cc5479f8-46d3-4a66-a0a0-64cf50d9a696`。
- 用户问题：今年营收、销售额、合同金额分别是多少？
- Plan：`456bf019-f980-4244-96fa-1344824876a1`，唯一执行叶 `outcome.1`。
- 场景：`demo`，模型 `DeepSeek-V4-flash-GC`，实际请求为 Chat Completions，布局 `history-prefix-v1`。
- CanonicalRunState：`executionProtocol.domainContext = {mode:"focused-v1",extensionId:"data-agent"}`，规划协议 v2。
- 正式完成状态为 completed；验收方式为 `auto_approve`，`assessmentMethod:rule`、`skillQaPerformed:false`。不是独立模型的业务核账。

原始耐久归档位于 Data Agent：

- [事件 1–250](</Users/zhujun/coding/data-agent/data/files/runtime-archives/7de8f704ade9e8767bb3990117bbc59be5b55bb494fe09689134653d1b9ef79c/d23873cd8cfcbf7f8e1e9dda9c887c2326b261b63859bdd2570338f6157ad6dc/events/1-250-fd6a81c782015b43793a9cb48b8e8d35a13b27dacb5762f814ea4c31570533b9.json>)。
- [事件 251–373](</Users/zhujun/coding/data-agent/data/files/runtime-archives/7de8f704ade9e8767bb3990117bbc59be5b55bb494fe09689134653d1b9ef79c/d23873cd8cfcbf7f8e1e9dda9c887c2326b261b63859bdd2570338f6157ad6dc/events/251-373-bc9edc35304c91fd5a545c13c3900c6d5351fd28db6928d9ea7536a4df5c2d44.json>)。
- [最终快照](</Users/zhujun/coding/data-agent/data/files/runtime-archives/7de8f704ade9e8767bb3990117bbc59be5b55bb494fe09689134653d1b9ef79c/d23873cd8cfcbf7f8e1e9dda9c887c2326b261b63859bdd2570338f6157ad6dc/snapshots/373-03e97cc29d48f234b68700272803083ad5727b2149541bf458f60cbd72ceb130.json>)。

另外只读读取 Redis 的 `runtime_observations`，核对 owner namespace `data-agent:demo:user:admin` 下对应九条领域记录。记录 revision 与 Run 的 `domain_context.updated` 逐条对应，reducerVersion 为 3。未对 Redis 写入。

## 决策、工具与状态推进

耗时列是模型请求自身记录的 duration，不包含其后工具执行。

| 决策 | 模型耗时 | 动作与结果 | 下一次决策可用领域 revision |
| --- | ---: | --- | --- |
| 会话解析 | 30.063 秒 | 解析问题和今年期间 | 此时尚无领域工具事实 |
| 执行 1 | 12.285 秒 | load_skill | 1 |
| 执行 2 | 5.986 秒 | 首次 discover，已有营收/销售额/销售合同金额三个候选 | 2 |
| 执行 3 | 12.821 秒 | 再调用两次 discover 翻页 | 4 |
| 执行 4 | 8.310 秒 | prepare，采用的三个候选 ID 均来自首次 discover | 5 |
| 执行 5 | 9.403 秒 | 首次 SQL，表名未带 schema，准入拒绝 | 6 |
| 执行 6 | 9.468 秒 | 加 schema；account_id 使用数字 6001，准入拒绝 | 7 |
| 执行 7 | 9.307 秒 | 改成参数字符串 "6001"；日期仍为 SQL 字面量，准入拒绝 | 8 |
| 执行 8 | 10.111 秒 | 日期等固定值改为绑定参数，查询成功 | 9 |
| 执行 9 | 6.259 秒 | 提交最终答案，自动验收通过 | 9 |

三个拒绝的正式诊断分别为：

1. `query_source_qualification_required`：应使用 `nl2sql_demo.journal_lines` 等全限定名。
2. `definition_filter_mismatch`：定义绑定值是字符串 `"6001"`，SQL 使用数字 `6001`。
3. `query_temporal_coverage_unverified`：实际 SQL 中日期值为 `2026-01-01`/`2027-01-01`，但观察器只识别直接绑定参数，`actual_ranges:null`；不能解释为模型选错年份。三个扫描的诊断均为 `Time boundary expression is not a directly bound parameter`。

所有执行尝试保持 `execution_context_id = b180d649-bdde-4822-96e8-4910a4aced50`，没有重做 prepare。最后一次 Tool 回执提供完整单行结果，三个值与最终回答一致：营收 21,787,485.28 元、销售额 20,924,346.68 元、合同金额 179,051,586.70 元。这证明回答消费了该次查询的值，不证明 demo 业务定义或数据库基账已独立验收。

## 固定领域状态实际维护了什么

Run 的事件 56、91、149、152、188、226、264、303、344 分别保存领域 revision 1–9 的更新索引；scope、ToolCall/Result 关系及 recordDigest 均有对应的 owner store 记录。

- revision 2–4：持久化 discovery 候选/页范围。
- revision 5：持久化三个已选择定义、查询上下文、catalog revision、时间边界、全限定关系、连接关系和 `%s` 参数协议。
- revision 6–8：持久化三次 rejected/not_started 尝试，保留原执行上下文，不把失败当空集。
- revision 9：完整单行数据、Result 身份、实际 SQL/params、已验证 time_scope 和结果完整性。

九次执行请求的供应商边界诊断均为 `wireVerified:true`，且 HTTP attempted、response received、response completed 为 true。源映射的整体核对成立；其含义是被声明载体按编码抵达请求边界，不证明模型理解或遵守每个字段。Run 没有保存每轮完整 domain section 的独立耐久快照，不把当前代码重建视图当作历史原始请求。

最后一次请求（事件 363）的 `stageRequirements` 是 satisfied=5、unsatisfied=1。将该项 sourceKey 与正式 Result 身份/版本/scope/selection 做 hash 比对，未满足项对应成功查询 Result 的 `/raw/structuredContent/query_observation/execution_scope`。hash 为 `331e438bd79088435cbb55709a071e0d7239ccff12bdd222c8109d81a936cfef`。

该项与数值结果已直接提供是两回事：不能用完整单行结果证明整个精确执行范围 need 已满足；也不能仅凭该投影缺口断言全部原生历史都没有 SQL。当前 Run 自动验收通过，并未独立裁定该缺口是否影响业务完成。

## 状态呈现仍有的不足

1. **细分错误未被 reducer 保留。** 三次正式回执有不同 `error.diagnostic.code`，但 owner store 的对应记录只保留共同的 `errorCode:query_plan_rejected` 和短 message，没有有界的 missing_filters、修复路径及时间检查失败原因。固定视图不能完整区分这三种修复义务，精确诊断依旧靠原工具回执。
2. **当前态与失败尝试关系仍弱。** 当前 [domain-context-view.ts](</Users/zhujun/coding/data-agent/src/domain-context-view.ts>) 保留失败为 unconfirmed、taskBlocking not_inferred，避免武断关闭，但没有把“执行上下文相同、哪些明确检查已在新尝试中通过”组织成可核对的修复进度。需根据真实检查及范围关联，不能用后续成功一概关闭所有旧问题。
3. **压缩可能降低当前修复可见性。** 只读用当前纯投影器重建本 Run 九条事实，在 revision 8/9 的紧凑视图里错误 message 被省略，仅留 `query_plan_rejected`；这是当前代码重建结果，不是本 Run 当时完整请求的直接证明。
4. **已有候选不等于仍需翻页。** 首轮已经返回最终选用的三个 candidate ID，执行 3 又耗一轮模型请求翻页，最后没有采用新增候选。不是检索工具失败，而是“当前问题是否还有影响答案的选择缺口”没有成为稳定的下一步依据。

## 耗时与前缀缓存

- 总用时 127.851 秒，模型合计 114.013 秒，约 89.2%。
- 会话解析单独 30.063 秒；三次 SQL 修复所新增的执行决策 6/7/8 合计 28.886 秒模型耗时。它不是精确可删除的端到端时间，因为修复后成功 SQL 的正常生成也需要一次模型调用。
- 每次 semantic 工具约 0.38–2.62 秒，真正成功查询约 2.25 秒；不是数据库一次查询耗时两分钟。
- 9 条 domain update 的事件时间相对对应 tool.completed 多数晚 28–62 毫秒；一条晚 599 毫秒，包含批处理等待，不能把该间隔直接视为纯 writer 执行时间。现有证据未显示领域持久化为主要耗时。
- 模型累计输入 522,259 token，输出 3,650 token；供应商明确报告 cacheReadInputTokens=176,128，占累计输入约 33.7%。不是以 SDK 补零或公共前缀推测命中。
- 单次执行输入从 35,733 增至 76,768 token；Runtime context 从 46,379 字符增至 102,055 字符。整轮上下文（含 schema/历史）从 115,653 增至 226,477 字符。固定结构并未消除其他载体增长，不能把全部增长归因于 domain section。
- 执行 3–8 的 tools/instructions 保持不变，cache 分别有 16,384–26,624 token；末轮暴露 candidate 控制后工具集合改变，cache 回到 16,384。history-prefix 布局确实工作，没有“完全未命中”，但也不足以抵销重复修正与大输入。

## 建议下一步

优先修当前决策的表达与参数派生：在执行入口直接呈现必要的全限定 source、字段类型化固定值和日期参数绑定要求；能由已确认准备契约确定的绑定优先由程序执行，模型只决定业务结构。不要靠继续增加失败后检查或每个案例的常驻 Prompt。

将 reducer 保留的错误改为有界、类型化的实际诊断，关联同一 query work 的尝试和明确检查结果；补齐最终 execution_scope need 的实际提供或准确缺口。候选页面围绕尚未满足的业务选择呈现，不能把 hasMore 当作必须翻页。

上述问题涉及 Data Agent 投影与 SQL 输入协议、Kernel 呈现/验收边界，职责分别处理。本次只追踪，没有改代码、重启、修改语义库或重跑数据库查询；也没有同模型、同目录、同数据的 off/focused A/B，不能给出固定上下文的净性能收益。
