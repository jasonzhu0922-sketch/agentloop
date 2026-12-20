# 第六轮逐项处置：39 → 0

2026-12-17。原清单 39 项已逐项核对：38 项原子失败按当前协议迁移或修正断言；1 项只是 frontend-design 子测试的父级失败汇总，重建为一个集成测试后不再重复计数。没有通过删除有效行为检查或放宽生产规则收敛。

逐项根因、价值与处置见 [39 项复核表](category6-item-review.md)，原始测试名、行号、替代测试和拥有文件验证见 [结构化账本](category6-batch-triage.json)。原测试全文保留于 `retired-test-snapshots/*.before-category6.ts.txt`。

| 口径 | 原基线 | 最终完整回归 |
|---|---:|---:|
| 测试总数 | 2571 | 2575 |
| 通过 | 2524 | 2567 |
| 失败 | 39 | 0 |
| 取消 | 0 | 0 |
| 跳过 | 8 | 8 |

保持 `test-isolation=process`、`test-concurrency=8`。总数变化来自：本轮合并一项父级汇总（−1）；共享工作区另有 `startup-protocol-reconciliation.test.ts` 五项新覆盖进入全量（+5），本轮没有编辑该文件。总数变化不代表新增五项本轮业务验收。

## 根因与职责归属

- **恢复图与 Result 复用**：移除测试中的 `planRevisionAssessorFactory` 和旧局部叶继承，使用真正的 `ModelRecoveryPlanner`、`submit_recovery_replan` 和 v2 输入选择。保留两个源 Result 的精确内容及部分窗口、矛盾答案拒绝、Result 末尾授权读回、上传仅获取一次、PNG 只生成一次，以及正式发布 lineage。新图选择剩余生产工作，不复制旧 repair 叶。
- **独立评估**：使用用户要求、选定 Result 集与实际文件内容，提交无 ID 的有序判断；明确拒绝执行历史读取。真实 frontend-design 包测试检查精确正文在执行和修正时可见，先拒绝错误结果描述再获批；页面只写一次。Assessment 不再被要求对 Skill 执行过程做 QA。
- **有界 Recovery 与持久事实**：无 Plan 的恢复控制视图保留用户权威、当前失败和未知效果，不再次复制整个执行工作集。原 Step 的语义项仍可从正式事件恢复；精确读状态、negative facts、分页诊断、版本改变和两种最终 wire 的检查继续在实际执行／读回拥有者处验证。
- **Plan 按需与 HIL**：专门测试独立 Planner 的前置缺口时显式注入 ModelPlanner，普通新 Run 不因此恢复 Plan-first。保留准入前无工具执行、双文件授权、缺一拒绝、跨 owner 拒绝、进程重开和同 Run 完成。
- **时间纠正**：固定公历年使用明确的绝对时间规格；月对齐按完整 temporalScope 修正，保留其余已确认条件。非法 2 月 30 日明确诊断 startInclusive，DST、闰年和合法历史区间保持。
- **文件、发布与执行器**：文件登记工具依照明确的文件目标和选定能力提供；登记后模型故障仍可下载归档版本。低层发布夹具绑定当前 evaluationContractDigest，随后分别验证非阻塞 caveat、阻塞拒绝和终态 fence。macOS 仅规范 venv 目录别名，随后真实运行两个 Python 环境并检查工作区外文件拒绝。
- **当前包与声明**：缺失的旧应用包不再作为内核测试依赖。通用来源拥有者选择使用明确合成元数据；实际包校验使用当前八个内置包和 report-agent 四个包。具名动作由真实 grant 与正式哈希名称决定。旧 data-analysis 包业务能力并未由这些替代测试验收。
- **小型预期漂移**：更新 guidance-only 标签、manifest schemaVersion、PDF 正常换行和 Responses 共用工具指令。保留底层能力及完整 wire 断言，没有修改生产文本来迁就旧测试。

## 验证与边界

- 最终原始证据：[category6-batch-events.jsonl](category6-batch-events.jsonl)，2575 项、2567 通过、0 失败、0 取消、8 跳过。中间 39→2 的全量另存 [category6-intermediate-events.jsonl](category6-intermediate-events.jsonl)。最终运行包含随后修正的两项及新增的具体字段／持久事实断言。
- 当前内核源码 `tsc --noEmit -p packages/agentloop/tsconfig.json` 通过，日志 [category6-typecheck.log](category6-typecheck.log)；本轮测试改动的 `git diff --check` 通过。
- 全量覆盖 Prefix Cache、两种供应商协议、历史恢复、Result 权限与版本、文件身份和终态发布。没有改变布局、前缀顺序、生命周期释放或默认评估策略；`RunService` 默认仍是 model，本轮未开启 auto-approve。
- 本轮只修改测试、测试解码／重规划 helper 与审计文件。没有修改生产公共 API、类型、工具输入输出、配置、持久化语义或下游应用代码，因此本轮没有新增应用迁移。共享工作区其他既有改动不归为本轮实现。
- **零失败仅证明当前源码回归通过。** 本轮未安装、重启、发布；没有新增真实模型问数、在线 MCP 或下游应用业务验收。此前完整 Multi 测试类型边界、data-agent 应用类型问题及早期归档覆盖债务仍单独保留，不能据此宣称整体验收完成。
