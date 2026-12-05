# Run c2792afd：实际缓存与调用链分析

分析日期：2026-12-05。Run：`c2792afd-2f79-4556-8114-358a936a4d8d`。本次只做只读诊断，未重新执行模型或 SQL，未更改模型配置、安装包或重启服务。

## 结论

任务成功完成，但本次 **21 次模型调用全部采用 legacy**，没有启用 `stable-prefix-v1`。因此该案例可作为实际业务的 legacy 基线，不能用来认定新布局无效，也不能把之前 DeepSeek 合成试验的 90.15% 缓存比例套用到本次 Qwen 业务请求。

Data Agent 当前安装的 `zhujun-agentloop-0.1.0-local-757919218955.tgz` 已有新布局能力；安装目录 dist 的 460 个文件与当前仓库构建逐一比较，新增、缺失、内容差异均为 0。**无需重新打包安装。** 当前模型 `model-2e312fa2`（`qwen3.8-flash`、OpenAI-compatible Chat Completions）没有显式 `promptLayout`，按缺省采用 legacy。当前配置核查是事后证据，Run 当时实际采用布局由持久事件独立证明。

## 1. 业务结果与总体开销

用户问题：“今年的营收多少”。2026-12-05 北京时间约 08:40:50 至 08:43:03，运行约 132.7 秒。读取全部 545 条归档事件，seq 1—545 连续。最终按 demo 会计口径回答 21,787,485.28 元，持久执行回执的单行 dataset 与此一致；本次没有独立重查数据库。

| 阶段 | 模型调用 | 输入 Token 累计 | 缓存读取 Token | 缓存读取 / 输入 | 模型请求累计耗时 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 对话意图解析（事件标记 planning） | 2 | 23,734 | 6,144 | 25.9% | 7.24 秒 |
| 执行 | 15 | 835,246 | 279,552 | 33.5% | 91.65 秒 |
| 评估 | 4 | 294,748 | 174,080 | 59.1% | 27.85 秒 |
| 合计 | 21 | 1,153,728 | 459,776 | 39.9% | 126.74 秒 |

这是多次请求的累计输入，不是单次窗口大小。缓存明细覆盖率 100%，没有把未报告当零。全部请求均为一个 HTTP attempt，没有 `model.retry` 或供应商请求失败。14 次执行工具从 planned 至 completed 累计约 4.35 秒；模型请求累计约占总墙钟 95.5%，此处只做时间分布描述，不将包含 SDK/Runtime 等待的请求时长当成纯供应商计算时间。

## 2. 执行缓存为何停在 21,504 Token

- 第一轮加载 Skill，第二轮工具目录随 Skill 激活发生真实变化；这部分失效有业务原因。
- 第 3—15 个执行请求：每次缓存读取都为 21,504 Token，共 13 次。
- 这些轮次工具目录的最终发送摘要相同，完整目录组件为 69,921 字节；没有证据表明本轮主要问题是偏好重排。
- instructions 每轮变化，共同前缀下界始终为 15,360 字节。固定 Skill 正文保持同一 bodySha256、13,651 字符；snapshot / revision 继续变化。
- 每次输入从 48,310 增到 74,441 Token，缓存读取不增长，后续可见复用占比从约 44.5% 降到 28.9%。历史组件有时存在更长共同前缀，但不能跨越前面已变化的指令部分宣称供应商可复用。

结合已安装 legacy 编码器把 snapshot 身份放在完整 Runtime content 之前的事实，这与“固定工具目录和 system 前段能复用，其后的 Skill / 状态 / 历史被动态身份挡住”的机制一致。归档没有保留完整原始 wire，不能从组件哈希逐字重建第一处分叉，或断言 21,504 Token 的供应商内部组成。

没有发生摘要：所有执行 contextEpoch=0，hasSummary=false，可用输入 107,520 Token，本轮估算未触及该预算。**不能将此案例的缓存限制归因于摘要频繁重写。** 不宜据此直接调低压缩阈值。

## 3. 多轮开销也来自语义准备和引用修复

14 次执行工具中包含：5 次 retrieve-knowledge、4 次 get-query-context、3 次文件读取、1 次 load_skill、1 次 execute。实际业务 SQL 只执行一次。

关键链路：

1. seq 90 首次 retrieve 返回 `constraint / term:demo:term:revenue`；seq 123 使用它成功获得 ctx_3a5eb… 和 qref_eb23…。
2. 后续较窄检索返回 `attribute / term:journal_lines:营收`。不能把最初 constraint 引用一概认定为模型捏造；它确实由当时检索回执提供。
3. seq 206 改用 `term / demo:term:revenue`，却仍将之前 constraint 留在 required_refs。seq 217 报错：`query_contract.required_refs must belong to selected semantic_refs`。
4. seq 236 把两种引用一起提交，seq 247 报 `semantic_ref_not_found`，指出 `term / demo:term:revenue` 不在该版本目录。定义对象的 id 不等于可提交的 ref。
5. seq 310 重新准备了第二个 context，之后又检索、读取不存在的 selected_terms / source_semantics 路径，并再次检索；最后一次检索已报告 `preparation_reuse.status=reused`、`state_changed=false`。
6. seq 459 最终 SQL 实际沿用的是第一次成功获得的 ctx_3a5eb… / qref_eb23…，且使用保存的原 query-plan。

因此优化不能只看缓存比例：已成功绑定的 context、query_ref、字段关系和时间编码需要在修复中延续，模型应复制回执中的完整 ref，不能从 definition.id 重新拼 kind/id。确认无新增缺口时重复检索会增加模型轮数和动态状态，即使底层准备缓存返回 reused，仍有一整次模型调用成本。

以上是该案例的具体证据；是否每次额外检索都不必要仍需逐项对照当时可见的读取窗口，不能一律删除这些步骤或绕过语义校验。

## 4. 评估阶段既展示了缓存能力，也暴露读取协议混淆

评估缓存读取依次为 0、72,704、72,704、28,672 Token。

第二、三次请求的 tools 和 instructions 完全相同，仅 history 变化；供应商分别只报告 221、399 个未缓存输入 Token。这是在真实业务链中“长前缀保持一致即可大量复用”的直接证据，并不要求新布局才能出现命中。

评估读取记录和持久 Action 参数可复原：

| 事件 | 实际 read_result 参数 | 结果 |
| --- | --- | --- |
| seq 505 | view=result，pointer=/dataset | BAD_REQUEST；`pointer does not exist: /dataset` |
| seq 518 | view=producer_exchange，pointer=/stdout | BAD_REQUEST；`pointer does not exist: /stdout` |
| seq 531 | view=result，省略 pointer，characterLimit=4000 | 成功返回窗口 |

两条错误 JSON 与 context.history.read 的字符数及 SHA-256 完全匹配，错误原因不是猜测。第一处混淆了业务 dataset 与所读 Runtime Result 外层，第二处将命令结果路径用到了 producer_exchange 历史结构。应向评估模型提供匹配当前 Result view 的形状与读取示例；不能将不同外层按业务字段硬编码展开。

成功读取后，下一请求 instructions 摘要变化，共同前缀下界降到 89,088 字节，缓存读取降到 28,672 Token；完整输出本次结构化评估用了 1,568 Token、18.83 秒。代码会依据当前读取状态重建评估上下文，这解释了失效机制，但没有原始 wire，不能逐字断言具体哪一条 evidence 引用了新状态。

两个错误读取后产生的两个后续模型请求累计约 4.97 秒、146,028 输入 Token（其中 145,408 为缓存读取）。命中缓存没有消除多余请求与输出成本，不能按总输入量把这两轮全部视作未缓存费用。

## 5. 建议推进顺序

1. 对这个已有新包能力的 Qwen 模型显式设置 `promptLayout: "stable-prefix-v1"`，保持 system placement，按应用正常流程使新配置生效。本文未修改配置或重启；不能报告“已启用”。
2. 用同一题、当前语义目录和同一模型做实际业务对照，先确认执行请求的实际布局和稳定 Skill 前缀，再比较 usage、轮数、结果与时间口径。单个 legacy Run 无法估算新布局的因果收益。
3. 另行修复语义 ref / query_context 的延续及评估读取形状，减少无进展轮次；保留第一次已验证的绑定，按新增缺口读取，不再次发明引用。
4. 如启用固定前缀后长历史收益仍不足，再单独验证尾部高优先级状态和历史投影稳定边界。该案例工具 schema 在激活后已稳定，不应优先重做工具排序或压缩阈值。

## 证据位置

原始归档目录：

`/Users/zhujun/coding/data-agent/data/files/runtime-archives/7de8f704ade9e8767bb3990117bbc59be5b55bb494fe09689134653d1b9ef79c/8d1d780f0c80ffec8455f4300cde82331ee448e06b891b545992b765b47cad23/`

本仓库保留精简证据与模型请求统计：`packages/agentloop/verification/run-c2792afd-20261205/summary.json`、`model-requests.json`、`evidence-events.json`。未复制用户历史或完整 Prompt。当前模型配置文件为 Data Agent 的 `config/llm-providers.json`，当前包引用为其 `package.json`；实际发送状态以本 Run 持久事件优先。
