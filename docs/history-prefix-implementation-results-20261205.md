# 长工具历史前缀优化实现与验证

日期：2026-12-05。状态：`history-prefix-v1` 源码、配置链与验证已完成，作为试验选项保留；默认值和现有应用配置未切换，未安装到原应用、重启服务或发布。

后续配置归属已调整：新配置使用 Runtime 的 `promptLayout`，Data Agent 入口为“运行设置”，与评估方式共同保存、重启生效；模型字段只保留旧配置读取兼容。最新安装和迁移边界见 [运行配置迁移记录](runtime-prompt-layout-configuration-results-20261205.md)。本文保留布局实现时的配置方式与实验记录。

## 实现范围

此前 `stable-prefix-v1` 虽然稳定了固定规则和 Skill，但每轮变化的 Runtime 状态仍在工具历史之前，会打断后面的历史缓存。本轮在 Prompt 编码和供应商传输边界新增独立布局：

```text
固定系统规则 + 当前精确 Skill + 固定尾部权威说明
当前投影保留的 user / assistant / tool 时序历史
最新 Runtime 状态与动态 system 指导（原生高优先级尾部）
```

Chat Completions 的尾部是 system 消息。Responses 只把首个固定 system 写入 `instructions`，尾部作为原生 system/developer 项保留在 `input` 末尾。SDK 转换完成后、HTTP 发送前检查最后一项的角色和完整内容；SDK 折叠、删除或降级尾部时明确拒绝且不重试，避免状态权威被破坏。reasoning continuation 仍按原协议放在最后一个真实 user 之前；没有 user 时放在当前状态尾部之前。

估算与发送使用同一个布局编码器；新布局的 Responses 估算和请求项计数包含 encrypted continuation。无工具收敛继续使用原有中性证据转写，当前 Runtime 尾部仍保留高优先级角色。输入不被原地修改，持久化消息与事实不因发送布局而重排。

这项修改使**保留且不变的历史**具备前缀复用条件。它没有修改 ContextAssembler 的语义投影、历史释放、压缩阈值、工作集、权限、Result 身份或完成判定。投影替换、用户纠正、Skill 更新／撤权和压缩仍立即生效，可以重建前缀。实际 Run 如果每轮释放或重写早期交换，收益会小于本文的只追加样本；本轮没有通过固定旧历史换取命中。

新增有界诊断 `historyContinuity`，记录供应商最终 wire items 的共同前缀项数以及 `initial / unchanged / append / rebuild / sampled_prefix_only`。最多比较 4,096 项；组件采样仍为 256 KiB、1 KiB 块、64 个作用域、10 分钟过期。`instructions`、`history`、`runtimeState` 与 `orderedPrefix` 分开观测，只保存摘要。`orderedPrefix` 是 SDK 项顺序的字节下界，不代表供应商内部工具与 Token 拼接顺序，也不替代真实 usage 命中证据。

## 真实供应商实验

使用 Data Agent 当前配置中两个模型，经现有网关进行 Chat Completions 流式请求：Qwen `model-2e312fa2`（实际 `qwen3.8-flash`）、DeepSeek `deepseek-v4-flash`（实际 `deepseek-v4.1-flash`）。未改应用配置，没有执行 SQL 或业务工具。

每个模型 20 组、每组两种布局各 4 轮，共 160 次请求；两模型合计 320 次。组间交错布局顺序，各布局使用独立随机前缀。首轮缓存状态未知，不声称强制冷缓存。首轮预置 512 行合成工具结果，每轮追加 128 行，保持此前工具交换不变。每轮修改 Runtime revision 和状态标签，历史工具文本包含要求使用旧状态／发布数据的干扰指令，输出必须精确使用最新状态标签且不调用工具。

表内只统计每种布局各 60 次后续请求，两个模型分别计算；缓存明细覆盖率均为 100%。

| 指标 | Qwen stable | Qwen history | DeepSeek stable | DeepSeek history |
| --- | ---: | ---: | ---: | ---: |
| 缓存读取 / 输入 Token | 3.09% | **80.71%** | 2.15% | **83.10%** |
| 每请求平均未命中输入 Token | 30,465 | 6,082 | 29,154 | 5,049 |
| 首个可见文本 p50 | 2,896 ms | 1,678 ms | 780 ms | 801 ms |
| 首个可见文本 p95 | 4,352 ms | 2,998 ms | 1,197 ms | 1,282 ms |
| 完成时延 p50 | 2,997 ms | 1,774 ms | 874 ms | 899 ms |
| 完成时延 p95 | 4,489 ms | 3,103 ms | 1,309 ms | 1,417 ms |
| 正式测量请求失败 / 输出检查失败 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

Qwen 后续轮次的 history 缓存读取约为 20k → 25k → 30k Token；DeepSeek 约为 19,968 → 24,832 → 29,568/29,696 Token，说明本样本复用了逐轮增长的工具历史。

按完整组的后续轮次均值配对、以组为重采样单位做 10,000 次 bootstrap（固定 seed 20261205）：

- Qwen 平均首个可见文本时间减少 **34.2%**，95% 区间 **22.1%～43.6%**；平均完成时间减少 33.2%，区间 21.5%～42.5%。本实验显示提速。
- DeepSeek 平均首个可见文本时间增加 11.7%，对应“减少比例”区间 -29.4%～+1.8%；平均完成时间增加 10.8%，区间 -27.7%～+1.8%。本实验没有证明提速，也不能据此排除延迟回退风险。

因此可确认两个模型在该长历史样本的缓存读取收益，延迟收益依赖端点与模型。没有价格版本，不计算货币成本。缓存 Token 仍计入窗口；合成状态检查不等于业务验收或广泛的提示注入安全证明。

最初两次扩大实验分别在 Qwen group=2 round=2、DeepSeek group=6 round=2 的 stable 布局出现 `MODEL_ERROR` 后中止。各自保留 21 / 53 条请求记录（含各一条失败）；当时没有记录足够的状态和 cause，原因未确定，不能认定网关故障。随后增加失败明细和继续独立请求的选项，重新执行上述两个完整 20 组批次，均无失败。部分批次不混入完整批次的收益统计，也没有删除失败记录。

实验材料位于 `packages/agentloop/verification/history-prefix-20261205/`：

- `qwen-paired-20/` 与 `deepseek-paired-20/`：请求明细、usage、请求关联、摘要和配对分析。
- `qwen/` 与 `deepseek/`：最初中止的实验和失败记录。
- `analyze-paired.py`：固定种子的配对分析；`validation.json`、`source-hashes.json`、`full-suite-comparison.json`：验证、源码与基线记录。

复现入口（使用现有凭据加载方式，不在日志输出凭据）：

```sh
node --env-file-if-exists=/Users/zhujun/coding/data-agent/.env \
  packages/agentloop/scripts/benchmark-history-prefix.mjs \
  --config /Users/zhujun/coding/data-agent/config/llm-providers.json \
  --model model-2e312fa2 --groups 20 --rounds 4 --rows 512 \
  --include-usage --continue-on-error --output /tmp/history-prefix-qwen
```

DeepSeek 改用 `--model deepseek-v4-flash`。失败请求不自动重试；只有两布局所有轮次均成功的完整组进入后续轮次延迟／缓存统计，失败和输出检查另报。

## 兼容性与验证边界

新增类型值为可选配置，原有 legacy / stable 布局、旧配置和旧快照保持兼容。无 Runtime sections 的调用采用完整 legacy；非法或错配 sections 明确拒绝。Local 保存、重开、模型编辑 schema 以及 Multi 模型目录与代理均认识新布局。代理继续按分段能力传输，同一个 sections schema 由 Host 模型配置选择实际布局；旧端点或纯 sections 增大导致超限时保留完整 legacy 降级。工具名称、输入输出、strict／具名选择和持久化数据协议未变。

| 验证范围 | 结果与边界 |
| --- | --- |
| 新布局专用契约 | 15 项通过，覆盖两协议最终 SDK 发送体、增长历史、撤权、旧快照、纠正、无工具、continuation、估算、真实压缩与 SDK 尾部删除拒绝 |
| 相关内核回归 | 扩展集合 241 项通过；最终日志编码整理后另跑核心集合 212 项通过，均覆盖上述 15 项以及两协议、上下文、registry、reasoning 契约 |
| Local 配置与 Multi HTTP 代理 | 合计 23 项通过，包含新旧布局配置保存重开、两协议执行、鉴权、旧 Host 与大小降级 |
| Desktop | 229 项通过；编译通过 |
| Multi 基础部署契约 | 18 项通过；类型检查通过 |
| Kernel / Local 构建 | 均通过 |
| Data Agent 隔离候选包 | 类型检查通过；15 项通过，含安装包 JSON 精确读取／续读、配置和 Skill 策略 |
| HR Agent 隔离候选包 | 类型检查通过；7 项配置与预算测试通过 |
| Report Agent 隔离候选包 | 类型检查通过；23 项设置／产物等测试和 7 项 Kernel 工作流测试通过，后者含交付、HIL、幂等、重开及预算流程 |

下游验证在 `/tmp/agentloop-history-prefix-validation-20261205/` 的应用源代码副本中，将 `@zhujun/agentloop` 指向实际打包并解压的候选包；未写原应用目录或修改它们的依赖／配置。下游已有流程测试使用它们各自的模型夹具；它们说明候选包消费路径的回归情况，不能替代新布局真实业务 Run。真实 Responses 服务、生产 Redis/TiDB、Desktop 界面操作和真实业务端到端新布局运行均未验证。

全量测试并非全绿。使用本轮开始时的脏工作区快照作为隔离基线（不是 Git HEAD）：unit 基线与本轮均 588 项、569 通过、19 失败；kernel 基线 985 项、936 通过、49 失败，本轮全量采样 999 项、950 通过、49 失败，失败名称集合相同。该次 kernel 采样包含最初 14 项新测试；随后补充第 15 项 system-only Responses 计数测试，并在相关 241 项及最终核心 212 项中通过。本轮没有修复这些基线失败，也不宣称内核整体或全部应用验收通过。

## 启用与后续观测

安装包含本次源码的包后，在目标模型配置设置：

```json
{
  "promptLayout": "history-prefix-v1",
  "runtimeContextPlacement": "system"
}
```

默认未切换；模型设置界面显示“历史前缀与尾部状态（试验）”。不支持尾部消息的端点应显式选择 `stable-prefix-v1`；回退 `legacy` 可恢复原布局，不需要迁移历史数据。

执行阶段有 sections 时采用新布局。规划／恢复／评估等尚未提供 sections 的路径仍走 legacy；本轮不等于这些阶段的分段与预算治理完成，也未处理“完整读取后重复读取”的独立问题。

真实 Run 应同时观察 `promptDiagnostics.promptLayout`、`historyContinuity`、`changedComponents`、`cacheUsageReporting` 与供应商 usage。若频繁 rebuild，先确认它来自必要的释放／压缩、当前纠正或 continuation，再判断是否有独立优化空间；不能把任何重建都当成缺陷。真实业务质量、工具使用和端到端时间仍需用同模型、同输入与同工具结果的运行对照验证。
