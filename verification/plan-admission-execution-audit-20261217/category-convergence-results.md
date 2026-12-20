# 310 项失败的分类收敛：本轮结果

2026-12-17。本轮以原 current-final-triage.json 的 310 项报告失败为基线，保留原记录；本轮逐项对照见 [category-batch-triage.json](category-batch-triage.json)，完整结构化复跑见 [category-batch-events.jsonl](category-batch-events.jsonl)。

| 口径 | 原基线 | 本轮最后全量 |
|---|---:|---:|
| 测试总数 | 2601 | 2592 |
| 通过 | 2282 | 2361 |
| 失败 | 310 | 222 |
| 取消 | 1 | 1 |
| 跳过 | 8 | 8 |

222 = 219 个原子失败 + 3 个父级聚合失败；另 1 个超时取消不混入失败。原清单关闭 89 个失败入口，新增 1 个转换器失败，净减少 88。总数净减少 9，既包含退役协议矩阵合并／删除，也包含解开存储整文件导入后新增执行的 12 项，不能把下降数量解释为产品缺陷修复数。

## 七类处理

| 原失败数 | 分类 | 处理与保留的价值 |
|---:|---|---|
| 46 | Assessment 引用旧协议 | 重写为 Runtime 来源注册表测试，保留精确身份、alias 作用域、Run/Plan/Step 隔离、call/Result 冲突、正文伪造不得授权、空／失败／部分值不被改写、相同字节仍有独立身份、读窗口 selector 和原生 working set 的 producer scope。删除模型过程读回、claims/concerns QA 提交的旧阶段断言。 |
| 7 | 评估修复与重试 | 按无 ID 结果判断重写，保留错误字段修复不改变其它判断、重开、并发租约、取消、stale scope、传输失败及业务查询只执行一次。夹具必须经 Admission 选择实际 query 方法，不能借修测试扩大 Runtime grant。 |
| 11 | 规划 Profile | 保留用户权威、精确历史、operation/practice 投影与输入不可变；改用 v2 Draft，并承认当前合法的 request_planning_input。 |
| 12 | 文件规划协议 | 重建 v2 首次选择：合并 PDF 的输入顺序、独立／分组的三份输出、上传来源、原生 builder、用户指定 Skill 与缺失输出拒绝。移除 v2/v3 双模型协议矩阵和固定第二次修正轮次期待。 |
| 6 | 上传证据与依赖 | v2 execution 只选择一次；保留 source_summary、来源读取能力、依赖 Result 不授予额外 reader、越权 source 拒绝、Chat/Responses 实际发送及历史 Plan 重开。空 requiredFacts 也不再成为新 Draft 的合法字段。 |
| 6 | 跨轮与预算 | 迁到公开 executionLimits，保留内部 progressive admission 的探索／最终交付区别、已评估 Result 的下一轮复用、持久预算上限；移除已经失效的隐式 auto_approve 默认期待。 |
| 1 个导入入口 | 存储 owner 与 mock | identity DDL 从实际 owning package 读取，解开原先整个文件未执行的 12 项。更新迁移等待、TiDB session sequence 与 pooled client mock；保留 SQL 参数绑定、事务固定连接、Schema 与事件顺序检查。 |

本轮主要是测试协议与消费夹具的收敛，没有修改生产授权、结果评估、发布规则或 Prefix Cache 布局，没有新增旧协议兼容入口。内核 tsc --noEmit 与本轮 diff --check 通过。所有七个 owning 文件都经过定向验证与最后全量复跑。

## 保留的覆盖债务

- 来源引用文件里原来三条“模型提交 artifact claim versions”的失败已退出模型协议；产物身份、版本、权限与归档完整性仍有效，必须在 owning Runtime 边界验证。artifact-assessment-references.test.ts 仍有 9 项失败，未宣称这些保护已经通过。
- 注册表单测证明引用作用域，不代替完整下游发布或真实模型业务验收。旧过程读回不得偷偷加回 Assessment；当前模型只能读选定 Result 的内容。
- 首批五个退役协议归档文件的有效行为重建债务继续沿用 test-value-review.md，本轮未据净失败下降将其标为完成。

## 新增失败的隔离复现

全量新增 computer-tools.test.ts 的 ReportLab fallback 用例：合成 WeasyPrint 进程应 exit(1)，全量回执 exitCode=null。隔离重跑同一用例通过，原断言未放宽。说明该失败本次未在隔离下复现，尚不能证明根因；保留为全量进程／超时环境调查项。隔离记录见 category-converter-isolated.log。当前全量计数仍为 222，不按定向通过减一。

## 剩余集中区

当前原子失败最多的文件：planner-source-constraints 25、conversation-capability-catalog 10、literal-temporal-replan 10、research-skill 10、agent-loop 9、artifact-assessment-references 9、conversation-workspace 8、candidate-recovery-chain 7、run-input 7。下一批优先继续清理 v2 来源规划与 Recovery 旧协议；撤权、未知效果、Result 提交和业务错误不按“旧测试”删除。

尚未执行新的真实模型问数／MCP成对验收，未安装、重启或发布候选内核；不能据本轮源码测试宣布 Plan／Admission／Execution 重构整体完成。
