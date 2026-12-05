# Prefix Cache 首期实现与真实供应商试验

日期：2026-12-05。状态：首期源码已实现并验证；默认仍为 legacy，尚未安装到既有下游应用、重启服务或发布。本文覆盖观测与稳定指令前缀，不代表原方案 M0—M5 全部完成。

后续长工具历史优化已另行实现为 opt-in `history-prefix-v1`，参见 [长历史布局实现与试验结果](history-prefix-implementation-results-20261205.md)。本文保留首期实验范围与结论。

## 1. 实现结果

新增可选模型配置 `promptLayout: "legacy" | "stable-prefix-v1"`。缺省保持 legacy，显式 `user-envelope` 与稳定前缀组合在配置准入时拒绝。

`stable-prefix-v1` 的 system / Responses instructions 布局为：

```text
固定系统规则
精确且当前有效的 Skill 正文
动态 system 内容（任务分类、额外指导、Runtime 时间）
Runtime 动态块（snapshot 身份、Skill 激活身份、授权、工作集、摘要、状态、历史元数据）
原有消息历史
```

本次直接解决的是 revision / 激活身份在 Skill 正文之前引发的前缀失效。动态状态仍在历史之前，因此不声称完整工具历史已获得持续前缀复用。工具偏好排序、历史投影、摘要触发、Result 身份和授权策略保持原有职责；没有为缓存冻结旧权限或旧 Skill。

- `RuntimePromptSections` 是可选表示；legacy content 与新分段由同一组类型化区块生成。
- Skill 正文与本轮激活身份分开呈现；动态身份通过 name / bodySha256 关联当前正文。激活顺序沿用现有快照。
- 未分段的旧输入采用 legacy；存在但摘要错配、重复 key、非法 stability 或缺少 Runtime base 的 sections 明确拒绝。
- 执行 system 构造、ContextAssembler、Runtime 时间追加、历史元数据和 bound Result 追加均维护分段配对。
- 估算与发送使用同一个编码器。新布局不再重复发送完整 legacy content。
- Chat Completions 与 Responses 均经过 SDK 和最终 transport 发送体回归。reasoning continuation、无工具收敛等既有模型测试保留。

## 2. 可信观测

`ModelResponse` 和 `model.request.completed` 增加可选 `cacheUsageReporting`；缓存数值仍在既有 usage 中。原始 JSON / SSE usage 的字段存在性决定 reported / unreported，保留明确零值，不把 SDK 自动补零当成供应商报告。

最终 transport 对 tools、instructions / system、history 分别计算摘要和有界分块共同前缀下界。每部分采样上限 256 KiB、块大小 1 KiB；这是字节下界，不是精确 Token 长度，也不表示供应商内部拼接次序或命中。仅保存哈希，无 Prompt 原文。比较状态属于 adapter、Run、phase、protocol、layout 作用域，最多 64 项，10 分钟过期。

诊断按实际 HTTP attempt 记录；能够保留重试中已报告的用量，但不会给未报告失败补造成本。失败诊断通过原错误关联发布，不改变既有错误 details 结构。

流式遥测另外区分首事件与首个非空可见文本。统计脚本：

```sh
node packages/agentloop/scripts/summarize-prefix-cache.mjs /path/to/events.json
```

支持事件数组、`{events: []}` 与 JSONL，按 Run / 模型 / 阶段 / 实际布局统计；旧事件无字段保持 unknown。没有价格配置时不输出金额，缓存比例仅对有可比输入总量和明确读取量的请求计算。

## 3. 配置和代理兼容

模型 registry 的已知键、继承与覆盖、模型编辑 schema、Local 配置类型及持久化链已接入。`promptLayout` 不会作为供应商扩展参数发送。

Multi Runtime 实际模型目录增加可选支持列表；新客户端向未声明支持的旧 Host 发送完整 legacy 表示。目录能力缓存 30 秒，避免每个模型请求额外获取目录。能力声明只表示编码支持，不表示真实供应商缓存能力。

HTTP Host 模型入口实际调用共享校验和 16 MiB 请求限制；鉴权仍由原服务端入口负责。NDJSON 保留 usage 与新增诊断字段。仅因 content + sections 增大而超限时，在发送前采用完整 legacy；非法 sections 不适用降级。实际布局及 `peer_legacy_only` / `proxy_size_limit` 原因进入诊断。旧客户端无 sections 仍可调用新 Host。

## 4. 真实供应商试验

试验使用当前配置中的 `deepseek-v4-pro`，经 OpenAI-compatible 网关、Chat Completions 流式调用。仅发送合成 Skill 和合成对话，关闭 thinking，输出要求严格为 `OK`，没有执行工具或业务查询。

20 组配对样本，每种布局每组 4 轮，共 160 次请求。布局顺序在组间交错；各布局有独立不透明前缀，首轮缓存状态未知，不声称清空供应商全局缓存。以下统计仅包含每种布局各 60 次后续请求。

| 指标 | legacy | stable-prefix-v1 |
| --- | ---: | ---: |
| 缓存明细覆盖率 | 100% | 100% |
| 已报告输入 Token 总数 | 563,922 | 545,196 |
| 缓存读取 Token 总数 | 0 | 491,520 |
| 缓存读取 / 输入 | 0% | 90.15% |
| 每次后续请求缓存读取 | 0 | 8,192 |
| 首个可见文本 p50 | 1,798 ms | 1,562 ms |
| 首个可见文本 p95 | 3,049 ms | 2,793 ms |
| 完成时延 p50 | 1,926 ms | 1,764 ms |
| 合成输出检查失败 | 0 | 0 |

同一组的均值配对后，首个可见文本平均改善约 7.5%；以完整组为单位进行 10,000 次 bootstrap，95% 区间为 -1.4% 至 +15.4%。因此可以确认本样本的供应商缓存复用，尚不能确认稳定的延迟改善，也未达到直接提升默认值的依据。

样本中 legacy 指令组件共同前缀下界为 0 个完整 1 KiB 块；新布局下界为 40,960 字节。0 是分块下界，不表示精确共同前缀为零。

最初未显式请求流式 usage 的探测请求没有返回用量，状态正确记为 unreported。为该网关添加试验参数 `stream_options: { "include_usage": true }` 后得到上述明细；没有改变默认供应商参数。

原始已脱敏请求明细、供应商请求关联和统计：

- `packages/agentloop/verification/prefix-cache-20261205/live-deepseek-v4-pro/requests.jsonl`
- 同目录 `summary.json`、`paired-analysis.json`、`source-hashes.json`。

没有价格版本，因此未计算货币成本。缓存 Token 仍计入窗口。合成 `OK` 检查不能代替多轮业务正确性、工具选择质量或下游真实供应商验收。

复现实验：

```sh
node --env-file-if-exists=apps/agentloop-multi-runtime/.env \
  packages/agentloop/scripts/benchmark-prefix-cache.mjs \
  --config apps/agentloop-multi-runtime/config/llm-providers.json \
  --model deepseek-v4-pro --groups 20 --rounds 4 \
  --thinking disabled --include-usage --output /tmp/prefix-cache-benchmark
```

该命令进行真实付费模型调用。`--include-usage` 仅用于确认支持此参数的 Chat 网关。脚本不输出凭据或完整 Prompt；供应商参数按现有配置加载。

## 5. 回归与下游验证

| 验证 | 结果及边界 |
| --- | --- |
| 相关模型、SDK、分段、ContextAssembler、压缩持久化、decision lifecycle、observation identity | 最终 202 项通过；其中新增前缀契约测试 21 项 |
| Local 配置 / 两协议执行 / 重开及代理兼容 | 20 项通过；包含同时进入工作区的 reasoning 配置测试 |
| 实际 HTTP Host 鉴权、sections 拒绝、NDJSON、大小降级与新旧 Host | 5 项通过 |
| Kernel / Local / Desktop 构建、Multi 类型检查 | 通过 |
| Desktop | 228 项通过 |
| Multi 标准合约入口 | 11 + 5 + 2 项通过 |
| 内核 unit 完整入口 | 捕获运行 581 项：556 通过、25 失败；改动前脏工作区副本相同失败集合 |
| 内核 kernel 完整入口 | 捕获运行 974 项：925 通过、49 失败；旧副本 954 项同样 49 个失败，新增 20 项当时全过，之后新增第 21 项也通过 |
| Local 完整入口 | 129 项：127 通过、2 失败；单独重跑仅保留既有 assessment 调用计数失败，旧内核副本复现；另一个目录清理 ENOTEMPTY 单独重跑通过 |

完整套件不是全绿，不能宣称整体兼容验收通过。工作区本来已有大量改动，实施期间又有其他改动进入；上述完整套件比较是捕获时点的结果，不能当作后续整个工作区的持续保证。已有失败包含 assessment、恢复等流程，应由相应工作单独处理。本次未放宽任何完成判定或删除这些测试。

下游使用 `/tmp/agentloop-prefix-validation-20261205/` 内解包的候选 tgz，覆盖原包引用，不改三个原应用的 vendor、锁文件或服务：

| 应用 | 实际验证 | 未验证 |
| --- | --- | --- |
| Data Agent | 候选包声明类型检查；JSON 精确读取、Result 复用、Skill 授权、产物读取等 23 项通过 | 真实业务库语义查询、多轮真实模型、生产图表交付 |
| HR Agent | 候选包类型检查；8 个 Skill 包校验、上传鉴权和用户隔离、模型配置、预算共 10 项通过；最终包配置 / 预算 7 项再次通过 | 真实业务连接器、DOCX 完整生产流程 |
| Report Agent | 候选包类型检查；预算、HIL、报告 Skill 执行、产物、幂等、重开恢复、绑定旧文件修复等 21 项通过 | 生产 Redis / TiDB、真实供应商长文稿及用户验收 |

验证汇总、候选 tgz SHA-256、失败名称及最终相关源码校验和见 `packages/agentloop/verification/prefix-cache-20261205/validation.json`、`final-source-hashes.json`。实际已安装应用仍使用原 vendor 包。

## 6. 使用与后续边界

可在确认安装候选版本后，针对试验模型设置：

```json
{
  "promptLayout": "stable-prefix-v1",
  "runtimeContextPlacement": "system",
  "stream_options": { "include_usage": true }
}
```

最后一项是本次 Chat 网关已验证的观测参数，不能泛化到所有供应商或 Responses。回滚只需切回 `promptLayout: "legacy"`，不会删除历史、Result 或授权数据。

下一步优先验证长工具历史下的尾部高优先级状态表达，以及目录稳定排序对真实任务选择的影响；随后再决定是否设计有界的历史投影分代。它们均未在本次启用。压缩阈值、跨 Run 历史治理和全阶段预算改造仍按原方案独立推进。
