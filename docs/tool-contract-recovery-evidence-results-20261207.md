# 工具契约、失败恢复与 Result 溯源

2026-12-07。基于 data-agent Run `0769082e-643e-4ea5-8b79-8d22e5c2071f` 给出的基线，补充 AgentLoop 通用内核行为。本次没有修改 data-agent 数据库或生产配置，没有安装、重启或发布内核，也没有重新运行原 Run。

## 修复

- `SkillExecutionEntrypoint` 保留 manifest 的准确版本；动态 action 的执行诊断带有 Skill、package、executor、action 和 schema 版本。模型工具定义与执行器使用同一生成 schema。参数准备失败返回字段 JSON Pointer、类别、允许结构、输入 SHA-256、未执行/无副作用状态和局部修复范围；摘要不回显参数值。
- Skill handler 可通过 `agentloop.skillActionInputRejection/v1` JSON 回执表达无法由 JSON Schema 描述的 handler 契约拒绝。内核只接受有界、结构化字段并将其提升为 `agentloop.actionInputDiagnostic/v1`；不从通用错误文本推断业务字段。只有 handler 声明未执行且无副作用、action 本身声明为可安全重试的只读操作时，诊断才允许安全重试。写操作仍保留原执行回执并禁止按此声明自动重放。
- 无进展签名按 JSON 结构排序键，并兼容对象与 JSON 字符串参数；同一 action 和实质参数连续失败两次即停止本地重试。恢复提示只允许修正诊断指出的指针，保留其余已确认输入、来源/目录绑定、上下文身份、Result 引用和授权范围。移除了针对 `mode/overwrite` 的专用提示。
- 自动批准的 assessment 持久化 `approvalPolicy=auto_approve`；审计事件同时报告 `skillQaPerformed=false`，Skill 状态保持 `not_assessed`，并明确不独立核实业务事实。批准只表示选定策略接受步骤，不成为候选内容的事实验证标记。
- 不可变 Tool Result、read_result、Step Result 的 `inputs` 与下游 ResultBinding 保持连续。已存在的证据合同回归覆盖了候选被改写时原始结构化 Result 仍可读、并进入后续交付 Result 的 `inputs`。

handler 拒绝回执的最小结构如下；`allowedStructure` 由 owning Skill 提供，内核只保留其受限 JSON 值：

```json
{
  "schema": "agentloop.skillActionInputRejection/v1",
  "code": "handler_contract_mismatch",
  "jsonPointer": "/request/keys",
  "category": "unknown_field",
  "allowedStructure": { "allowedFields": ["request", "queries"] },
  "executed": false,
  "sideEffect": "none",
  "safeToRetry": true,
  "repairScope": "/request/keys"
}
```

内核不能检查任意脚本内部的业务 handler，因此注册时无法证明所有领域条件与 schema 一致。Owning Skill 必须在实际 handler 拒绝时发出此回执；缺少该回执的脚本失败保留为普通执行失败，副作用状态未知，不会按 schema 不一致自动重试。

## 回归与验证

- 合成动态 Skill 覆盖了注册 schema 与发布 schema 一致、嵌套 schema 准备校验、未知/缺失/类型错误的字段诊断，以及执行 handler 返回契约拒绝。测试验证写 action 不因 handler 声称可重试而获得重放资格，安全只读 action 才可获得重试资格。
- 同一 action 的对象参数和重排键序的 JSON 字符串参数只执行两次；无进展状态和恢复边界被记录，未继续调用第三次 action。
- 正式 Result 连续性测试验证原始命令行 Result → 已评估事实 Result → 下游读取/交付 Result 的引用关系。
- `npm run build:kernel`：通过。
- `npm run typecheck`：通过，涵盖 Kernel、Local Runtime、Desktop、Account Service 与 Multi Runtime。
- 定向回归：工具/schema、handler 拒绝、重复参数、自动批准审计共 9 项通过；Result 连续性 2 项通过；自动批准持久化与事件 2 项通过。
- `npm run test:unit --workspace @zhujun/agentloop`：666 项中 646 通过、20 失败。失败分布于 bound-result-preparation、execution-lifecycle、goal-loop-contract、light-artifact-delivery 和 runtime-clock 等扩展路径；本次启动前工作区已有大量未提交改动，无法把这些失败可靠归因到本补丁或证明它们是基线失败。
- `npm run test:kernel --workspace @zhujun/agentloop`：1165 项中 1114 通过、51 失败。失败测试分布于 Recovery、delivery target lifecycle、HTTP localhost、sandbox 和 source-evidence-recovery 等路径；其中重复参数历史回归已按新契约改为两次失败即停止，单独定向通过。整套 Kernel 回归未通过。
- `npm run test --workspace @zhujun/agentloop-local-runtime`：131 项中 122 通过、9 失败；包括 6 项因沙箱禁止监听 `127.0.0.1`、1 项 `sandbox-exec: Operation not permitted`、Runtime state 测试文件失败和 1 项 standalone host 行为断言。Local Runtime typecheck 与 build 通过，Desktop 和 Multi Runtime typecheck 通过；这些应用的完整用户流程未通过验收。

Run 的固定包与指定 Run ID 未在当前 kernel 仓库或可检索的 data-agent 工作区文件中找到，因此本次用合成 Skill 重放了“模型可见 schema 接受、handler 拒绝、参数仅改变 JSON 表示形式”的通用失败路径，没有声称完成了原 Run 固定包离线重放。目标性的验证确认相同失败 action 调用从三次降至两次；原 Run 工具调用率、耗时和 token 没有重新测量。

## 对接边界

- data-agent Skill/action owner 需要把单体与批量 handler 接受形状写入同一公开 schema，或在 handler 拒绝时按上述协议提供可信 JSON Pointer、允许结构和执行/副作用事实。`ready_query_keys` 的单条/批量业务语义仍由 owner 定义。
- SQL 来源、对象绑定、指标和时间口径仍归 data-agent 语义边界；内核未添加 Run 特例或业务字段。
- 候选文本中的未引用声明仍是候选内容。`auto_approve` 没有执行 Skill QA，也不独立核实业务数值；只有结构化生产 action/owning Skill 能执行领域校验。
- 原 Run 尚未在固定模型、Skill 包、目录和数据版本下重跑。生产是否生效、正确答案、失败率、模型轮次、耗时和 token 收益均未验证。
