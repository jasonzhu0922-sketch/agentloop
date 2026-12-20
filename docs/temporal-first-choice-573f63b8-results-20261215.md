# Run 573f63b8 时间首次决策与修正验证记录

状态：**内核源码和候选包已生成，定向回归与真实模型验证已完成；业务验收未通过，候选未安装、未重启、未发布。** 本轮的主目标是让 resolver 首次选择完整且语义适当的时间决定；一次完整修正是兜底。所有结论均按合法结构、来源语义、完整 Run 和业务交付分开统计。

## 原始失败与边界

Run `573f63b8-0f37-4694-9f78-5e322394d820` 查询“今年营收、销售额、合同金额分别是多少?”，实际 provider 请求模型为 `DeepSeek-V4-flash-GC`，协议为 Chat Completions，Run clock 为 `2026-12-15T02:32:03.075Z`，时区为 `Asia/Shanghai`。原 Run 没有形成正式 Plan：模型依次收到 basis、alignment、期间边界诊断，第三次后达到原有修正预算；后续用户再次确认尝试后又遇到无效区间，之后的模型请求等待约 108.6 秒并由用户取消。原始终态仍是 **user_cancelled**。没有把取消改写为规划失败，也没有掩盖更早的入口阻塞。真实事件与候选对象见 [原始证据](../verification/data-agent-573f63b8-20261215/evidence.json) 和 Data Agent 的 [诊断](../../data-agent/outputs/run-573f63b8-diagnosis-20261215/diagnosis.md)。

安装包基线为 `zhujun-agentloop-0.1.0-local-2ec318e11ddb.tgz`，SHA-256 `2ec318e11ddb42509198c1702edbf44c9ee0c3da98a7a62b8c66f4b817e71164`。当前样本的真实请求、实际模型身份、时钟、工具 schema、协议布局和 usage 均在隔离运行时的事件或 fetch 边界取证；没有从 UI 名称推断模型身份。试验固定源代码、Skill、模型配置和连接配置哈希及 Run clock，但远端数据快照未做事务冻结；隔离试验关闭了 Data Agent query-memory recall/capture，生产配置为开启，因此完整 Run 结果仅是该隔离配置下的观察。

## 实施内容

- [runtime-clock.ts](../packages/agentloop/src/runtime/runtime-clock.ts) 以一份时间族定义同时生成完整的 model-facing schema 并校验 offset 依赖。schema 现在要求相对时间一次给出 unit、范围形态及其依赖边界；支持单个相对日历期间、连续范围、截至 Run reference instant、滚动本地周年、elapsed seconds 和显式 RFC3339 区间。固定民用日期仍接受 expression-only。parser 仍可读取旧宿主使用的合法旧结构；新 schema 是模型决策的完整子集。结构校验不替代用户语义、权限、日历有效性或数据覆盖判断。
- [resolver-repair.ts](../packages/agentloop/src/runtime/resolver-repair.ts) 把相互依赖的时间字段合并为一次版本化 `temporalScope` 修正。已确认的原始 quote 由 Runtime 保留并从修正 schema 移除；模型可在时间修正单元内完整选择合法范围。其他目标、指标、来源和用户约束保持冻结；过期 revision、未声明字段、删掉时间对象或改写 quote 仍会拒绝。历史只含叶级诊断的 checkpoint 会升级到时间修正单元。
- [run-service.ts](../packages/agentloop/src/runtime/run-service.ts) 将新诊断和修正 schema 接入真实 resolver 路径，没有增加重试预算或新的固定自审模型。两种 provider 编码路径均在实际 HTTP body 验证。

没有设置“今年=全年”、关键词业务默认或固定自审链。完整期间与截至当前是模型按用户/领域依据选择的不同形态；Runtime 只按明确选择和不可变 clock 计算区间。之前完成的固定日期 expression-only 与 replan `temporalScopeRevision` 修复均保留。

## 确定性验证

- 最终候选 dist 的定向契约回归 **174/174 通过**；v1 Run 在新宿主恢复及不可变时间范围测试 **2/2 通过**。日志：[v3-regressions.log](../verification/data-agent-573f63b8-20261215/v3-regressions.log)、[v3-legacy-reopen.log](../verification/data-agent-573f63b8-20261215/v3-legacy-reopen.log)。新增时间首选/修正测试覆盖模型 schema、真实 resolver→Plan 路径、整对象一次修正、非时间字段不变、旧 checkpoint、stale revision、越界修改、双协议实际编码。
- 使用 Python `jsonschema.Draft202012Validator` 独立验证最终实际 schema：expression-only 相对候选、仅 basis、basis+alignment 均无效；完整单期、截至当前、月份、滚动周年及固定日期合法；冲突字段无效。一次修正可省略 Runtime 绑定的 quote，加入改写 quote 则无效。对照时间 schema 从基线 **4,357** 字符增至候选 **10,677** 字符；这是为了把完整依赖形态直接给模型，首轮真实请求开销需结合下表看待。记录：[final-schema-validation.json](../verification/data-agent-573f63b8-20261215/final-schema-validation.json)。
- Local、Desktop、Data Agent 使用最终包的类型检查通过。Multi Runtime 当前有 4 条 MCP 类型错误；相同错误以冻结基线包复现，因此不能视为本候选引入或修复，消费方仍非全绿。Desktop/Local 消费流程为 **56/58**，冻结基线包重跑相同两项也为 **0/2**：纯展示快照不一致及 standalone host request-count 断言失败。对应结果：[v3 type checks](../verification/data-agent-573f63b8-20261215/) 与 [基线消费方对照](../verification/data-agent-573f63b8-20261215/baseline-consumer-countercheck.log)。
- 完整候选包为 542 个成员，其中仅 5 个运行时 JS/声明文件不同，另 537 个与基线逐成员哈希相同。冻结源码隔离重建后，5 个差异文件逐字节匹配候选包；详见 [delivery manifest](../verification/data-agent-573f63b8-20261215/delivery-manifest.json)、[rebuild proof](../verification/data-agent-573f63b8-20261215/rebuild-proof.json) 和 [增量 patch](../verification/data-agent-573f63b8-20261215/source-increment.patch)。候选 tgz SHA-256 为 `a9e9d776d3e6ddd6a7334f645f85998bf1c5a0e5e37311916096a7af83cb8e8e`。并发工作区中这三份源文件与冻结候选一致；未覆盖无关工作区改动。

## 真实模型观察

所有真实请求分别记录模型、协议、输入、clock、timezone、schema 和 usage。真实自然首轮与注入真实历史错误提案的合成修正实验分开计数：

| 样本 | 首次时间决定 | 一次修正 | 完整业务结果 |
|---|---|---|---|
| 本题自然首轮，候选 v1/v2，共 4 条完整 Run | 4/4 首次被 parser 接受并形成 `runtime_clock + calendar_year + single + startPeriodOffset=0`；其中 3/4 到达 Plan，1 条后续因 180 秒上限被 harness 主动取消 | 未触发 | 3 条到达 Plan；2 条完成相同金额与范围的 SELECT，1 条取消。另有 v3 resolver-only 1 条首轮采用该范围，但控制性停止点后 Run 为 failed，不算业务完成 |
| 本题 baseline，候选前 4 条完整 Run | 0/4 通过 resolver 形成时间决定；每条 3 次 HTTP 请求，之后仍等待 HIL，summary 保留为 `running`，不伪造终态 | 无 | 无 Plan/查询 |
| 本题合成修正 v2/v3，共 6 条 | 不计入自然首轮率；首提案由原始 Run 中未执行的 `{expression:"今年"}` 注入 | 6/6 一次结构性提交了完整时间对象并保留原 quote | **严格来源语义 0/6**：均把由 clock 推导的 2026 边界标为 `user_explicit`。数值边界相同不能证明 basis 正确；这些实验没有通过完整修正验收 |
| 显式“今年截至目前”反例 | 候选首轮仍错误解释成完整 2026 年并标 `user_explicit`；后续也未形成可接受决定 | 未通过 | 未通过 |
| 固定日期、昨天、上月、周期和多时间角色反例 | 固定日期候选与基线均通过 resolver；昨天候选有一条首轮通过；上月一条首轮通过；周期题错误把“今年每月2日”采用为全年范围；多角色样本没有单一 global scope，但没有验证两个角色是否实际落实 | 个别失败中出现非时间字段修正，不能归入时间一次修正成功 | 固定日期完整 Run 候选在 Recovery 发生 `Recovery Action not found` 而失败；基线虽 completed 却按“乐从镇”筛县级字段得到 0，未能确认实体映射。均不是业务通过 |

本题完成的两个候选业务 Run 对应 `05d86873-a6ec-4191-9da0-1457348fe7a8` 和 `1d6e8cde-c7ee-44dc-9f2c-a3d3e55962db`，分别在 173.2 秒与 125.2 秒完成，均回答：营收 **21,787,485.28 元**、销售额 **20,924,346.68 元**、合同金额 **179,051,586.70 元**。实际成功 SQL 对三个指标分别使用 `entry_date`、`sale_date`、`signed_date`，时间均为参数化 `[2026-01-01, 2027-01-01)`；取数、答案期间和 SQL 边界一致。每个 Run 中曾有 SQL 被拒，修正后完成查询；这是实际轨迹的一部分。该结果依赖模型选择的全年解释，不等于用户已确认全年口径，也不构成整体业务验收。

最终首轮 resolver-only 配对样本中，baseline 3 次请求共 51,752 input / 274 output tokens（cache-read 字段覆盖 3/3，合计 20,480）；候选一次请求 21,262 input / 214 output tokens（cache-read 8,192）。这支持该样本的首次合法提交改善，并减少两次无效 resolver 往返。完整业务候选 Run 的实际模型请求为 9–12 次、耗时约 125–180 秒；一个 Run 超时取消。修正实验每个合成首提案之外实际 provider HTTP 一次。缓存 read 仅按 provider 明确上报字段统计，缺失保持未知。样本很小，不能据此推断一般首次语义正确率或总 token 节省。

## 当前结论与交付状态

模型第一次看到了完整合法范围形态后，本题自然首轮能直接产生结构完整、并由 Runtime 按 Run clock 算出的时间范围；相比原始 Run 的逐字段入口阻塞有可核查的改善。但“截至目前”反例、周期范围和一次修正里的 basis 误选证明首次语义正确与一次严格修正仍未解决。来源标签仍是模型拥有的决定，Runtime 不会把绝对边界悄悄改成 clock 来源。完整业务结果样本数量不足，且隔离配置与远端数据快照有限制。

本轮状态：源码实现完成；定向测试、独立 schema 校验、兼容性对照、消费方类型检查、隔离重建、候选包审计和真实模型样本均完成；**未安装、未重启、未发布、未获用户业务验收**。候选包保持可审查和可切换状态，不作为默认可部署版本。原始 fixture 遗漏 `scripts/python_worker.py` 的 3 对完整 Run 被单独记录为无效环境、全部保留，不计作业务失败或成功；修复 fixture 后重新运行的样本是上表 `full-verified`。此事故及完整 fixture 哈希见 [harness incident](../verification/data-agent-573f63b8-20261215/harness-incident.json)。
