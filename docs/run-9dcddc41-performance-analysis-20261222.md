# Run 9dcddc41 耗时与链路分析

任务：查询宝武资源 2026 年 10 月的账套名称。完整 Run ID 为 `9dcddc41-b610-42cb-a82c-749025f330db`，Runtime 为 `report-06`，模型记录为 `DeepSeek-V4-flash-GC`，协议为 `goal-execution-v1` / `execution-led-v1`，评估方式 `auto_approve`。

本次仅分析已有归档与当前源码，没有修改内核、重启服务、重放 Run 或调用业务接口。机器证据见 [performance.json](verification/run-9dcddc41/performance.json)，保留原事件 seq 便于核对。

## 结论

Run 用时 **85.489 秒**。13 次模型请求累计占用 **79.371 秒，约 92.8%**；这里是包含传输和流式回调等待的请求耗时，不是纯模型计算时间。6 次 MCP 调用的执行跨度合计只有 **3.487 秒**，其中第一次 3.195 秒，其余均为几十毫秒。

主要开销来自：第一次零匹配后同参重查、通过整步 Recovery 更换查询路线、错误选择账套导出 Skill、被错误生产者契约挡住后的再次 Recovery。启动阶段还保留了两个独立模型调用，未使用首次合并决定。

因此，这条记录证明了当前链路存在明显绕行；它不能单独证明相对旧部署慢了多少。归档没有内核构建指纹，本次没有同输入、同模型、同数据版本的旧部署对照。下面两处 Host 策略和 Skill 能力派生函数在当前工作树与 `243b1d82` 基线之间没有变化，属于本次重构仍未收口的结构，不能全部归因于新加的分支。

## 实际时间线

| 阶段 | 相对时间 | 用时 | 正式记录 |
|---|---:|---:|---|
| 理解请求、选择方法并准入 | 0–21.094 s | 21.094 s | Resolver 12.338 s；方法选择 8.286 s；seq 10、38、42 |
| 查询与同参重查 | 21.094–35.484 s | 14.390 s | 同名同参数搜索 3 次，均为同版本、同一 not_found 正文；seq 61/69、87/95、115/123 |
| 第一次 Recovery | 35.484–42.876 s | 7.392 s | 模型请求 7.248 s；改选 company-accounts-export；seq 128–143 |
| 导出路线与再次重查 | 42.876–60.469 s | 17.593 s | 加载 Skill、读取并物化清单、尝试生成 XLSX 被拒，再重复读取清单；seq 152–297 |
| 第二次 Recovery | 60.469–77.810 s | 17.341 s | 模型请求 17.139 s；移除 Skill，绑定第一次已取得的清单 Result；seq 303–312 |
| 使用既有结果并交付 | 77.810–85.489 s | 7.679 s | 先调用一个不存在的 lookup 工具被拒，再提交答案；seq 323–362 |

13 次模型调用由 **1 次 Resolver、1 次方法选择、2 次 Recovery、9 次 Execution** 构成。没有调用内部审阅模型；`review.skipped` 有正式记录。最后一次模型完成到 Run 完成仅约 255 ms，终态发布不是主要耗时点。

## 第一个偏离点：业务零匹配被反复查询

第一次搜索在 **27.147 s** 完成，返回：

```json
{"status":"not_found","query":"宝武资源","period":"202610","matchCount":0,"returnedCount":0,"truncated":false,"matches":[]}
```

它是成功完成的业务查询，不是传输错误，也没有待取的后续分页。随后两次仍调用同一个 `baowu_search_company_accounts`，参数始终为 `company_name=宝武资源, period=202610`。三次 structuredContent 正文完全相同，来源版本也相同；新增 Result ID 没有带来新事实。

正确的未决决定是：是否改变检索参数、在范围内换一个读取方法，或在身份无法确认时提出具体澄清。不是再次提交原样查询。涉及新能力时可以走已有 `request_work_transition/select_methods`，不必先把整步判失败再请 Recovery 重建工作。

当前停滞机制在重复后先发出 `runtime.observation_synthesis_requested`，再次重复后经 [reviewStalledWork](../packages/agentloop/src/runtime/agent-loop.ts:1337) 进入 Recovery。它成功识别并停止了停滞，但没有把这次纯读取的局部方法问题留在原决定边界内。检测到停滞不等于已经选择了合适的恢复范围。

### 上下文是否丢失

seq 76 的原生 3 条消息被投影为 1 条，工具交换被吸收到派生工作集；同一条记录同时报告 **1 个 currentEvidence、3857 个 materializedResultCharacters**。seq 103 又记录到 repeated_observation。

这说明表示方式发生了变化，不能仅凭原生 tool 消息减少就断言结果被丢弃。归档没有完整最终供应商请求体，本次也未取得能与线上统计完全一致的离线请求重建，因此不把“模型没看到 not_found”当作已证实根因。后续应在最终请求边界核验精确值、先前调用参数与重复标记是否同时可见，不能直接用保留全部历史或叠加提示词替代。

## 第二个偏离点：把导出能力当作查询能力

第一次 Recovery 正确认识到搜索未匹配，提出读取完整账套目录；但它选中 `company-accounts-export`，并新增必须由该 Skill 提供的 `source_summary`。

该 Run 实际加载的包哈希为 `6d738b181987a0a2a114aafe783c7b6c22cf8462d064cf7275cc2323685d84d1`。包声明：

- workflow.roles 为 primary_builder，artifactKinds 为 spreadsheet；
- requiredToolCapabilities 为 company_accounts.list 和 runtime_result_json_materialization；
- compatibility.producesEvidenceKinds 包含 source_summary、record_counts；
- Skill 正文明确“仅适用于导出”，单纯按名称查询使用主数据搜索；generate 动作需要 XLSX 输出路径和交付绑定。

通用 [hasSkillSourceContract](../packages/agentloop/src/skills/agentloop-metadata.ts:57) 只检查 sourceKinds 与 producesEvidenceKinds；[planningCapabilitiesFromSkills](../packages/agentloop/src/planning/step-execution-binding.ts:262) 据此生成 `Read company-accounts-export source` 能力。

这里混合了“Skill 消费 API 来源、生成文件后附带证据”与“可独立提供读取结果”的契约。展示角色不应成为权限门槛，但也不能仅凭消费来源和最终证据字段，把一个导出流程解释成独立读源能力。修正应落在真实操作的能力声明与准入绑定，不是恢复推荐名单的否决权。

### 这个选择为什么继续拖慢

第一次完整清单在 **46.084 s** 已成功获得：189 条、返回 189 条、truncated=false；原 MCP 回执实际包含 `source_summary`。

但是新 Step 的 evidenceProducers 将 source_summary 绑定到 `skill_source_provider.api.discovered:company-accounts-export`，只接受 `computer_run_command` 的 Skill 工作流凭据。[生产者核验](../packages/agentloop/src/runtime/tool-progress-policy.ts:625) 因此不能用 MCP 清单回执满足该项要求。缺口来自额外选择的生产者约束，不是没有读取到账套数据。

Execution 随后按 Skill 工作流尝试创建 `output/baowu-resources-202610.xlsx`，并把它绑定到聊天目标 answer。用户没有要求文件，[preflight](../packages/agentloop/src/tools/skill-action-tools.ts:231) 正确拒绝：`Skill output target is not admitted in this step`。该动作未开始执行，不能以放宽产物绑定来解决。

之后列表又读取两次。三份清单 structuredContent 正文相同、来源版本相同，重复读取不能修复被绑定到另一个生产者的证据契约。

第二次 Recovery 才移除导出 Skill，绑定 **46.084 s 已获得**的 `rr_de5ce55a-8121-4394-9e1b-a3f6219832a6`。此时模型请求输入已达到 **56,240 Token**，单次耗时 **17.139 s**。

## 启动阶段也没有走到合并决定

[report-agent](../apps/agentloop-multi-runtime/agents/report-agent/module.mjs:13) 声明 hostPlanning=true；[Runtime Factory](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts:39) 将其映射为 HOST_WORK_POLICY。该策略关闭 allowFirstAnswer、allowFirstMethods，并保留已绑定方法。

因此，该 Run 的首次理解与方法选择分别请求模型，第一条真实工具调用直到 **23.952 s** 才计划执行。两个模型调用本身占 20.624 s。

需要区分“由 Host 提供内核规划器”与“应用已经固定全部工作流和方法”。普通名称查询并没有因此成为应用固定的导出工作流。合并首次决定能否保留同样的正确性，需要在 Report 的真实目录和授权条件下验证，不能直接把 8.286 s 当作必然可节省量。

## Token、工具与最终答案

- 13/13 请求有 usage：输入 **327,952 Token**，输出 **1967 Token**；其中缓存读取 **61,440**，未缓存输入 **266,512**。缓存 Token 已包含在输入总量中。
- 6 次 MCP 调用：搜索 3 次，共 3.325 s；清单 3 次，共 0.162 s。每组只有 1 份不同正文、1 个来源版本。
- 所有已计划工具的完成/失败跨度合计约 3.845 s。局部 context projection 记录为毫秒级；本记录没有显示它是主要 CPU 瓶颈。
- 最后一个工作先臆造 `mcp_baowu_main_data_mcp_baowu_lookup_company_accounts`，被 `tool_not_authorized` 拒绝。不能为此新增 lookup→search 的名称猜测兼容层；应该使用正式绑定和当前真实 schema，或直接消费已经绑定的 Result。
- 最终答案将 2001“宝钢资源控股（上海）有限公司”认定为“宝武资源”的直接对应账套。但精确搜索未匹配，清单中包含多个“资源”公司，本记录没有提供正式别名/组织归属映射。这个结论仍需业务确认，不能把完成状态等同于名称对应关系已经核实。

## 修正顺序与验收

1. **局部修正就近完成。** 用本条 Run 的零匹配事实构造脱敏回归，验证同参、同版本、无新事实时消费既有 Result，执行者可以改变参数/方法或提出确有必要的澄清；不重复原查询直到触发整步恢复。
2. **收口能力声明和证据生产者。** 区分独立读取操作与必须生成文件的动作。纯查询不得被附加只有导出完成后才能产生的工作流凭据；真正必要的来源、版本和业务核验继续保留。把不成立的选择退回选择者，不削弱发布保护。
3. **迁移 Report 的 Host 策略。** 让 Host 规划器归属与固定方法约束独立，验证普通任务首次决定能够同时理解目标和选择方法。
4. **再测上下文与缓存。** 在语义链路正确后比较实际请求的精确证据、重复正文、调用数、首个有效动作、总耗时与 Token；不把减少上下文或增加重试当成根治。

此前的真实合成验证主要覆盖简单答复与文件交付，没有覆盖“业务名称未匹配→方法变更→导出能力误选”这条链路。之前的通过率不能证明这里没有退化。本次留下原 Run 作为失败路线证据；在没有对照复验前，不承诺具体加速比例或业务验收通过。
