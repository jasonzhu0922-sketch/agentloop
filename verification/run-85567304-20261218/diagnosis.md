# Run 85567304：时间解释与修正契约

日期：2026-12-18。原 Run：`85567304-e7ea-4092-a954-716855100080`，Runtime：`report-06`，模型键：`deepseek-v4-flash`。

## 已确认事实

用户请求：`查询宝武资源 2026 年10月的账套名称`。原 Run 没有进入 Plan；`planningTurns=0`，`intentTurns=6`，输入 Token 76151，输出 Token 898。首次三次失败后用户确认“再次尝试”，又进行了三次解析。

归档事件 12 的草案包含两类错误：

- 将可用目录中的“宝武帐套查询”写成用户强制指定的方法。原句没有强制方法要求，应由规划选择已授权的 `company_accounts.lookup`；用户在当前对话进一步明确要求该 MCP 后，该方法成为明确指令。
- 时间表达为“宝武资源 2026年10月的账套名称”。旧解析器用 `input.includes(expression)` 判断来源，原句中的空格差异导致拒绝。根据用户本轮纠正，时间解释允许改写，不要求为原文连续子串。

反馈同时报告方法与时间错误，但结构化诊断只有 `/timeRequirements/0`，方法字段的修正被拒绝为 undeclared field。最后一次反馈是数组只能整体清空，拒绝整体替换成合法数组。

## 最终修改

1. `resolver-time-requirements.ts` 只在此解析入口验证时间声明的结构、类别、长度、重复和组合约束，删除原文子串条件及无用途的 userInputs 参数。Schema 明确允许改写、保留主体/期间/相对意义，并避免把源文件日期自动提升为筛选条件。
2. 原始用户请求继续保存在 CanonicalRunState；模型的时间解释另存于既有时间/约束拥有者。没有引入第二份状态或模糊匹配器。已撤回曾尝试的空白还原逻辑。
3. 明确可准备的期间继续由 Runtime 计算；本例“2026年10月”能得到上海时区的 `[2026-09-30T16:00:00Z, 2026-10-31T16:00:00Z)`。暂不能准备的解释保留在既有 pendingTemporalRequirements，不伪造已采用边界，也不以意图阶段逐字不匹配要求重写。
4. `run-service.ts` 为被拒绝的方法声明提供完整结构化诊断；合法的兄弟要求继续保留。修正后仍全量重新验证。更新 resolver basis 为 `interpreted-time-requirements-v1`，不继承旧契约的未执行候选检查点。
5. `plan-diagnostics.ts` 允许全部成员已被诊断的数组整体替换；含未诊断成员的父数组仍不能整体修改。明确诊断的父字段优先于成员派生的权限。

本轮没有删除其他阶段的来源/授权校验，没有改变业务工具参数、Plan v2 或发布验收，也没有声称语法通过就证明模型理解正确。来源身份、正式期间采用与实际查询参数/交付仍由各自既有边界验证。

## 验证

- 118 项相关源码回归通过：时间语义、首轮解析、修正/重开、用户方法、历史来源、期间/滚动窗口、Planner 来源以及 Chat Completions/Responses 实际发送契约。日志见 `regression.log`。
- 隔离候选内核构建通过，输出到 `/tmp/agentloop-85567304-candidate/dist`，没有覆盖在线 dist。
- Local Runtime、Desktop、Multi Runtime 应用源码使用候选声明的类型检查通过。
- Multi Runtime 全测试类型检查存在直接引用旧 dist 与候选声明并存的问题；不能据此宣称其全部测试类型检查通过。
- data-agent 候选类型检查未通过：涉及 application-planner 的隐式 any、Action effectState/replayPolicy 消费及已安装声明与候选声明混用。本轮未修改这些 Action 契约；当前候选来自含并行修改的共享主树。没有安装到 data-agent，不能宣称整体兼容。
- 未执行全部内核测试，未安装/重启在线 Runtime，未把历史失败 Run 标记成功或重放。
- 隔离真实模型复验未执行：自动审批拒绝向配置的模型供应商发送历史 Run 草案和内部能力快照，要求对该载荷与目的地取得明确授权。本轮未绕过该拒绝。

## 真实 MCP 查询

用户明确要求后，通过已配置的“宝武帐套查询”MCP，只读调用 `baowu_search_company_accounts`：

```json
{"company_name":"宝武资源","period":"202610","limit":5}
```

返回 `status=not_found`、`matches=[]`、`matchCount=0`，且 `isError=false`。上游 `YFZK_RPT02` 返回该期间 189 条完整目录记录，`complete=true`、`dataMode=live`。这是此名称在该期间未匹配，不是协议或上游调用失败，不据此断言集团范围不存在该公司或其他期间没有账套。

回执见 `mcp-query-receipt.json`。这次直接查询证明 MCP 查询可完成；它没有经过候选内核的真实模型规划，不能代替在线 Run 业务验收。
