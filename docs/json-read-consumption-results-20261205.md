# 完整读取后的消费链：cd3246ea 排查与验证边界

2026-12-05。本轮没有把重复读取禁掉、按窗口去重、增强业务提示或放宽完成判定。**重复读取的原始模型消费原因尚未闭环，不能宣称该缺陷已彻底修复。** 已完成保存证据核对、当前源码的两协议消费重放、反例回归和最终发送体诊断；另完成独立的恢复／评估分段与预算修复，见同日 `phase-input-budget-results-20261205.md`。

## 1. 已证实的事实

| 边界 | 证据与判断 |
|---|---|
| 原始工具结果 | seq190 六个查询均 found/complete/sourceComplete=true，valuesOmitted=false；时间边界、关系、执行请求模板和覆盖说明的实际值存在 |
| 再次读取 | seq243、278 的源文件 SHA、六个选择和各值 SHA 与 seq190 一致；合计 12 个相同可见窗口，没有新增内容 |
| 原 Run 上下文观测 | seq196：11 条 canonical → 5 条 projected，epoch=0，无摘要；3 条当前物化证据、1 条 pending 观察。seq197 记录了稳定布局与原生工具结果大小，但没有保留完整供应商 wire |
| 当前重建消费路径 | 使用同叶 committed events、真实 read_result schema、持久化 Skill 生命周期重建，同样得到 11→5 和 3 条物化证据；精确 Skill 正文 13,651 字符、body SHA 与原事件一致。经真实 Chat Completions/Responses SDK 转换、HTTP 前截获，六个新读值均与 seq190 相同 |
| 原始模型输出 | seq203 开始再次提出相同读取，seq210 又发生非对象参数拒绝。后续相同窗口重读是已记录的无进展动作；这不能反推工具未返回数据 |
| 真实模型消费对照 | 经用户明确授权，现有 Qwen 端点调用一次，输入 47,145、输出 637 Token，约 6.1 秒；返回声明的 execute-inline。离线核对参数 schema、context_id、query_ref、时间 variant/边界和保存上下文文件一致；没有执行返回动作或 SQL |

重建不等于原始请求逐字复现：系统基础块和工具目录采用重放夹具，原始在线 Prompt 未存档。真实 Qwen 样本还保留了全部 11 条原生历史，而原 Run 使用 5 条混合投影，因此它只是原生历史消费对照，**不是原混合投影的真实模型验收，也不是修复前后 A/B**。当前重放中六个值保真，不能证明原模型已经理解它们。

## 2. 首个错误边界与剩余原因

目前可直接定位的首个错误行为是模型在 seq197 后继续声明“仍需读取”并再次提出相同窗口；取得数据这一端没有失败证据。当前工作集将读取前的 target/progress/remaining/purpose 标记为 `actionHistory.beforeExecution`，并把实际结果另列为 afterExecution/currentEvidence；这些声明仍是历史模型解释，不能当作当前缺口。

尚缺原请求逐字 wire 或同形混合投影的受控模型复现，因而不能进一步证明原始失败究竟来自可见布局、引用消费、历史声明的解释，还是模型本次决策波动。只凭一次成功对照，不做推测性的语义补丁。也没有证据支持修改 Skill 动作权限、Result 身份、历史释放或完成条件。

## 3. 本轮源码与回归

`prompt-cache-diagnostics.ts` 在最终 SDK 请求体处新增有界 `jsonReadEvidence`：仅检查原生 JSON 读取回执，记录源 SHA、选择哈希、值哈希、found、sourceComplete、valuesComplete。每次最多 16 个回执、每回执 32 个查询，超出范围明确标注；不记录路径、值、完整 Prompt 或凭据。其 scope 明确排除物化证据和模型理解，缺少该证据不解释为“模型没有收到”。这是定位下一次消费边界的诊断补齐，不是重复调用拦截或完成批准。

`json-read-consumption.test.ts` 通过真实 ContextAssembler → SDK → HTTP 前截获，验证六个完整值和 Result 指针能满足下一声明动作的依赖；对省略值只能产生有指针依据的阻塞。测试消费器是确定性夹具，证明可用性，不冒充真实模型理解。

保存 Run 的反例核对：

| Run | 相同可见窗口 | 初始省略窗口 | 分页窗口 |
|---|---:|---:|---:|
| cd3246ea | 12 | 0 | 1 |
| 174edf1c | 0 | 1 | 4 |
| b1d5b20b | 0 | 1 | 2 |

174edf1c/b1d5b20b 的 `model_projection_limit` 后补读和非重叠分页保持合法；测试分别覆盖值完整性、末页 sourceComplete=false 与累计页面，不以读取次数作为业务验收。相同窗口计数是诊断事实，本轮没有建立通用的“相同就禁止”规则。

## 4. 证据与未验证事项

可复现入口：`node packages/agentloop/scripts/replay-json-read-consumption.mjs /path/to/events.json 196 data-analysis '今年的营收多少'`。只访问保存事件、输出哈希和计数，HTTP 被本地夹具截获。

精简证据在 `packages/agentloop/verification/json-read-consumption-20261205/`：包含三次读取对比、两协议当前混合投影重放、原生历史对照、声明动作形状和绑定核对、两个反例 Run 的窗口记录与测试日志。私有模型响应、完整 Prompt 和凭据不入库。

当前源码的读取回归 5/5 通过；新诊断已纳入已安装的候选内核。未重跑原业务 Run、未执行业务 SQL、未做同形混合投影真实模型验收。Data Agent 包更新和其他应用验证见第二部分记录；服务未重启，原有 Run 未改写，未提交、推送或发布。
