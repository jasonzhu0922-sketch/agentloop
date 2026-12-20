# 第二轮分类处置：222 → 151

2026-12-17。本轮继续按正式职责重写测试，没有恢复旧 Plan-first、Plan QA 或局部 Plan revision 模型接口，也没有修改生产授权、评估和发布规则。

完整逐项对照见 [category2-batch-triage.json](category2-batch-triage.json)，原始结构化复跑见 [category2-batch-events.jsonl](category2-batch-events.jsonl)。上一轮 222 项仍保留，不覆盖历史证据。

| 口径 | 上轮 | 本轮 |
|---|---:|---:|
| 测试总数 | 2592 | 2573 |
| 通过 | 2361 | 2413 |
| 失败 | 222 | 151 |
| 取消 | 1 | 1 |
| 跳过 | 8 | 8 |

本轮固定 test-concurrency=8、test-isolation=process。151 = 150 个原子失败 + 1 个父级聚合失败；另有 1 个超时取消。原清单 70 项经协议重写／旧断言移除后退出失败清单，其中包括 2 个父级聚合失败；还有 1 项转换器失败在本次全量未再出现，原断言和实现未变，根因仍未确认。没有新增失败。测试总数净减少 19，不能把净减少的 71 项解释为修复 71 个产品缺陷。

## 已处理类别

| 上轮报告失败 | 类别 | 处置及保留的契约 |
|---:|---|---|
| 27（含 2 个父级） | 来源规划 | 32 项混合旧协议测试收敛为 17 项当前测试；原先 5 项已通过的有效测试保留。保留来源绑定、未选 Skill 能力闭包、输入 namespace、缺失来源拒绝、字段纠正与预算、Result 精确复用、文件产物与领域方法共存。删除“必须获取→交付拆两步”的固定拓扑以及局部 revision／旧 criterion inheritance 模型断言。 |
| 5 | Recovery 转录 | 保留原 15 项测试，补齐当前 toolReceipt；明确调用完成不等于业务操作成功，历史记录缺少操作证据时仍为 unknown，不删新字段来迁就旧预期。 |
| 5 | Recovery 容量／请求边界 | 14 项通过。区分有界 replan 决策视图和容量修复器；前者只携带当前权威、计划历史、Result lineage 与未知效果，后者继续验证精确窗口、八次读预算、原生配对及 Chat/Responses 最终 HTTP 超限后修复。没有为了触发容量回归而把全部事件重新塞回 replan。 |
| 10 | 时间范围 replan | 原字面日期／DST／resolver 检查保留，全部 20 项通过。改成 v2 graph 与旁置 temporalScopeRevision；验证正常提交、结果不符、取消、stale、提交失败、伪造表达式、字符串 Plan、撤权及实际两协议 schema。结果拒绝发生在已准入图的结果评估阶段。 |
| 9 | 产物引用 | 在真实 writer、登记服务、归档和 Runtime resolver 上重建 7 项。覆盖 opaque handle、live/snapshot 区别、覆盖／删除后旧快照、跨用户／Run／父子隔离、正文伪造和归档丢失；不再要求模型提交 claim/version QA 数组。 |
| 4 | 初始失败／文件结果 | 旧截断响应 HIL 重试合并为“单次失败、诊断持久化且不泄露正文、预算不扩张、零工具与假完成”；其它有效 HIL 恢复测试保留。真实 HTML 的物理回执仍不能批准缺失的用户要求。文件结果判断使用当前 ID-free 协议，不接执行时间线或 artifact QA 输入。文件共 28 项通过。 |
| 10 | 能力说明／缺失输入 | 22 项通过。缺失目标首次使用 request_planning_input，不借已退役 clarify payload 失败三轮后兜底；用户请求的目录仍保留授权范围和脱敏。结果评估使用 ID-free 判断，不提交 Skill QA 或模型选择的 criterion IDs。 |

## 能力目录的职责界线

“用户问接入了哪些能力”时，所选范围的描述性目录本身就是要求交付的数据，保留它有价值；本轮继续检查 run_authorized 与 runtime_configured 的区别以及凭据／端点脱敏。这不能泛化为每次结果评估都要接完整工具 schema、执行时间线或 Skill 流程。没有新增目录投影，也没有把目录重新用作授权。

## 仍需保留的边界

- 测试归档文本仅作为审计和重写输入。最初五个归档文件的统一上下文、scoped host context、撤权、发布和原子恢复等覆盖债务未因本轮计数下降自动结清。
- 旧 artifact 模型 claim/version 路径退出测试入口，不等于所有应用发布流程已经验收。Runtime 产物身份检查本轮经过真实文件／归档验证；真实问数、MCP 和产物业务交付仍需后续验收。
- 当前结果评估只负责用户要求与结果匹配，仍有效的用户明确验证要求不能被“不要做 QA”免除。
- 全量前缀、原生调用／结果配对和历史恢复检查继续执行，本轮未改 Prompt 布局、Prefix Cache 默认值或供应商参数。内核 tsc --noEmit 与本轮 diff --check 通过。
- 本轮仅修改源码测试与验证文档，未安装、重启或发布候选内核，未进行新的真实模型业务验收。

## 剩余集中区

当前原子失败最多的文件：research-skill 10、agent-loop 9、conversation-workspace 8、candidate-recovery-chain 7、run-input 7、delivery-target-lifecycle 6、light-artifact-delivery 6、source-evidence-recovery 6、conversation-read-tools 5、planner-enumeration-contract 5、skill-directory-discovery 5。各项错误保存在剩余清单，未因“旧夹具”标签而直接结案。

唯一超时取消仍为 Steer 中已 dispatch 的 unsafe Tool 必须 drain 并保留回执的测试。它属于效果与恢复边界，继续保留。
