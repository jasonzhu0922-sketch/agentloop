# 统一上下文真实调用验证记录

日期：2026-12-10。代码：当前工作区源码，未发布安装包。模型：`deepseek-v4.1-flash`，本地配置键 `deepseek-v4-flash`。

本文件保留早期 16 次调用的历史边界。后续多阶段来源、最终 HTTP 映射及真实 RunService 验证见 [统一上下文实现与验证边界](unified-context-implementation-results-20261210.md)，不要用本文件的“尚未实现”描述代替最新代码状态。

## 结论与实施范围

当前已实现工作集无损证据编码复用，以及可选 `contextPolicy.lifecycleProjection = "shadow-v1"` 诊断。默认策略仍为 current。Shadow 不改变实际请求、reader/model 调用、预算和现有正文释放行为。

统一上下文应先统一事实来源、当前需要、呈现及统计；正文释放需要真实 Run 的增长、重复、覆盖和使用统计支持，本次不启用新释放策略。

本次验证到达了 `committed fixture records → recovery transcript → ContextAssembler → lossless evidence encoding → actual SDK HTTP request → real provider response`。已验证这一条链的输入精确性，但尚未实现全阶段统一上下文管理，也未通过完整业务验收。

## 真实调用结果

主批次为三个场景、两种布局、current/Shadow 各一次，共 12 次。之后对纠正场景额外执行 4 次带最终 HTTP 正文逐字审计的诊断调用。所有调用均使用合成数据。

| 场景 | 请求数 | 全部答案字段正确 | 说明 |
| --- | ---: | ---: | --- |
| 多来源精确证据 | 4 | 4 | A/B 数据、原文、零、false、null、missing |
| 当前版本/范围纠正及 Skill 正文撤下 | 4 | 2 | 两次 stable 布局的 A 合计为 162，正确值为 150 |
| 同一提交记录冷恢复 | 4 | 4 | 不重放工具；从正式格式合成记录重建输入 |
| 纠正场景额外 HTTP 审计 | 4 | 2 | 两次 A 合计为 135；其余字段正确 |

共 16 次请求，12 次全部字段正确。四个失败全部是 A 合计错误。两种布局各 8 次调用；每个布局/场景内的 current 与 Shadow 构成一对，共 8 对，实际 HTTP 请求的 SHA-256 和字节数全部一致。相同请求能够得到正确或错误的答案，不能将正确率差异归因于 Shadow。

额外审计在 HTTP 发送前解码 Runtime JSON 封装、工作集及本地 JSON Pointer 引用，还原 Result 原字符串，并与该次合成工具提交记录逐字比较。4 次均通过：A v1 的 12 个值、B v1 的 8 个值、A v2 的 12 个值完整保留。A v2 为 `[7,8,9,10,11,12,13,14,15,16,17,18]`，确定性求和为 150。被撤下的 Skill 正文未出现。

因此已证明额外审计样本没有发生正文丢失或共享编码损坏；错误发生在收到完整数据后的回答阶段。仍不能仅凭本样本区分算术错误与模型选择/理解问题，更不能用提示词或业务特例把它隐藏掉。Shadow 的 satisfied 仅表示本次已选内容具有装配载体，不表示正确理解、计算或完成。

## 性能与 usage

16 次 Flash 调用的观测值：

| 指标 | 数值 |
| --- | --- |
| 请求总耗时范围 | 775–1244 ms |
| 请求总耗时 p50 | 932 ms |
| 首个可见文本 p50 | 658 ms |
| 单次装配范围 | 1.3–15.2 ms |
| 累计供应商输入 Token | 105640 |
| 累计供应商输出 Token | 916 |
| 累计供应商缓存读取 Token | 52864 |
| 明确报告缓存明细 | 16/16 |

每对 current/Shadow 的供应商输入 Token 一致。连续相同请求的第二次调用容易命中供应商缓存，执行顺序也存在影响；这些数字不能证明 Shadow 提速、工作集缓存提速幅度或任一布局更优。主批次反转了纠正场景的 current/Shadow 顺序，但仍不构成性能对照实验。没有计算货币成本。

工作集编码缓存减少的是本地重复计算，未改变供应商输入内容或 Token；本次没有与移除缓存后的代码进行性能 A/B。

## 尚未覆盖的统一边界

1. Shadow need 目前来自 `currentEvidence`，尚未涵盖全部原生历史、用户权威、Skill、bound Result、规划/评估/恢复的阶段需要。`unexaminedInventoryCount` 的存在就是覆盖边界，不能忽略。
2. available/unknown 等恢复能力模型已有纯函数约束，但尚未接入完整授权、resolver、存储保留和 reader 实际可用性证明。本次未执行 reader。
3. 当前范围切换是合成任务语义。历史 B 数据仍在输入中，本次不验证真实跨用户授权隔离或撤权后的数据过滤。
4. Skill 正文来自受控回调，未经过真实 Skill discovery/load/grant 流程；冷恢复来自合成提交记录，未经过进程重启或数据库加载。
5. 本次使用 reader-aware 装配后无工具的 synthesis 请求；不是完整 RunService、独立 Assessment、产物发布或 Data/Report/HR 应用新 Run 验收。
6. 真实调用协议是所配置 Flash 的 Chat Completions；Responses 只有之前 SDK 拦截回归，无此次真实供应商验证。

## 后续重点

先让各阶段沿同一事实链提供 need/provision，并将来源、版本、选择范围、当前/历史职责和缺口纳入一致诊断。统计应分别报告语义保留、正文呈现、原生协议保留、可恢复性、输入大小及质量结果，避免单个 satisfied/consumed 结论承担多种含义。

再在真实 Run 中按阶段记录正文增长、重复量、当前依赖、读回次数和结果使用情况，建立持续样本。是否改变正文释放策略应基于这些统计另行决定。

## 证据与复现

- 脚本：[verify-unified-context-live.mjs](../packages/agentloop/scripts/verify-unified-context-live.mjs)
- 主批次：[results.json](../packages/agentloop/verification/unified-context-flash-20261210/results.json)
- 最终 HTTP 审计：[results.json](../packages/agentloop/verification/unified-context-flash-wire-audit-20261210-final/results.json)
- 新投影回归：`node --test packages/agentloop/tests/context-projection.test.ts`，10/10 通过。
- 脚本语法检查与 `git diff --check` 通过。

在仓库根目录运行（使用本机已有配置，脚本不输出凭据）：

```bash
node --env-file=apps/agentloop-multi-runtime/.env \
  packages/agentloop/scripts/verify-unified-context-live.mjs \
  --config apps/agentloop-multi-runtime/config/llm-providers.json \
  --model deepseek-v4-flash \
  --output /private/tmp/agentloop-unified-context-new-sample
```

只复核纠正场景可加 `--stages 1`。真实调用会产生供应商 Token 使用；失败样本保留，脚本不会重试到通过为止。

早期 Pro 批次在用户指定 Flash 前执行，包含题目歧义、正文过大进入原有读回路径及一次供应商超时，不计入 Flash 统计。HTTP 审计调试中两次失败发生在发送前，不计入真实调用。原始失败记录保留在相邻 verification 目录，不能当作已通过证据。
