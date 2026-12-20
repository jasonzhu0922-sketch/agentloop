# 前缀缓存实模效果复验

日期：2026-12-18

本次在 Multi Runtime 当前 Router 模型目录上完成五组 PDF 与路线任务的 baseline/C1/C2 隔离配对，共 30 个真实模型 Run。供应商 usage 显示 C2 的成功交付配对未缓存输入有下降方向，但 PDF 交付不稳定，C1 的结果也混合；各关键比较不足五组双方成功交付。因此**尚未满足收益验收，不宣布缓存收益或实际费用下降**。

## 实验边界

- 使用 deepseek-v4-flash，Router provider model 为 deepseek-v4.1-flash，模型目录 revision 8。三变体交错运行；同一任务组复用相同输入及权限。模型/Router 当时配置、隔离 RunService 而非运行中 Runtime Host 的边界保留在原始摘要中。
- 输入来自正式 Multi Runtime 归档：PDF Run `e77decdf-227c-483d-9223-4ab814930b47` 及其两份原始 PDF；路线 Run `7ca89b63-d046-4f07-a50f-07b0a48a8e48` 及三份已完成前序 Run。原 PDF SHA-256 分别为 `5691c26014d30f94228c825db1bf2660ec8a6603416c57821ac5a8f7b3e1191e` 与 `f6323fb6ac7ebae90a98eef199bec4894f80c4c24bf031054eed3b00f50d9593`。路线历史只读导入每组隔离 SQLite，未恢复或重放历史 Run。
- 执行源码在首个请求前冻结，映射身份 `5dd5125cb055b84f4536a568372ef1522c26aa9f823c78fc9ecdd656dd219f64`。它来自当时主树，包含最近的目标/约束继承修正，因此与前一份集成包不是同一源码身份。逐文件清单见 [candidate-input.json](../verification/prefix-cache-real-effect-20261218/candidate-input.json)。baseline/C1/C2 仅在该快照上重建请求行为，源身份分别为 `4cec68a635ae2e4cdad48f7e6d6504639cb982f718c00cc45b3d707726cd7c6a`、`6488f98b2192ddeffe87876f83a7f9567b85a4060a0d6a79b02a5c01f5d824ff`、`ea62b2292ea29204a5dd521128805022eb5ff9c5e9c83585ea614c7fe51fc31a`。C0 观测在三版本一致；baseline 还原动态排序，C1 稳定排序但保留旧 updates schema 开关，C2 稳定排序并采用稳定可选 updates schema。布局均为 `history-prefix-v1`。
- 使用真实模型解析、工具调用、标准沙箱执行及模型 Assessment/发布。PDF 仅在恰有一个明确拼接选项时自动选择；无唯一选项的 HIL 保持待确认。PDF 成功还须对照两份原始 PDF 的 14+6 页内容顺序和页面几何。路线成功条件检查 Run 完成、提交了用户纠正且最终回答含乌鲁木齐；它不是逐条路线事实审计。

## 全部样本及供应商 usage

| 场景 | 版本 | Run 交付/失败/待确认 | 模型请求 | Usage 明细覆盖 | 输入 Token | 缓存读取 Token | 已覆盖未缓存输入 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| PDF | baseline | 5/0/0 | 49 | 49/49 | 1,170,847 | 422,912 | 747,935 |
| PDF | C1 | 2/1/2 | 34 | 34/34 | 728,378 | 281,600 | 446,778 |
| PDF | C2 | 3/0/2 | 28 | 28/28 | 635,511 | 265,984 | 369,527 |
| 路线 | baseline | 4/1/0 | 38 | 38/38 | 828,197 | 305,408 | 522,789 |
| 路线 | C1 | 4/1/0 | 40 | 39/40 | 839,749 | 334,592 | 505,157 |
| 路线 | C2 | 4/1/0 | 40 | 40/40 | 936,381 | 405,248 | 531,133 |

总计 30 个 Run：22 个通过上述场景交付检查，4 个失败，4 个停在 PDF 人工确认；共有 229 个模型请求，其中 228 个完成请求具有供应商缓存 usage，一个 C1 路线失败请求没有 usage，保持 unknown。已报告总输入 5,139,063 Token、缓存读取 2,015,744 Token、未缓存输入 3,123,319 Token；未核实价格版本，不折算费用。

C1 PDF 的一组失败中，执行器记录 `computer_run_command` 的未知效果重试被阻止。其他失败同样保留在 Run 证据。未将失败或待确认 Run 的较少输入解释为节省。

## 双方成功交付的配对

| 对照 | 场景 | 双方成功组数 | 候选未缓存输入变化 | 未缓存输入下降的配对数 |
| --- | --- | ---: | ---: | ---: |
| baseline → C1 | PDF | 2 | +27.2% | 0/2 |
| baseline → C1 | 路线 | 4 | -19.5% | 3/4 |
| baseline → C2 | PDF | 3 | -31.6% | 3/3 |
| baseline → C2 | 路线 | 3 | -15.9% | 2/3 |
| C1 → C2 | PDF | 0 | 无有效配对 | 0/0 |
| C1 → C2 | 路线 | 3 | +8.0% | 2/3 |

C2 的方向性输入下降值得继续复验，但 PDF 仅完成 3/5，路线每版只有 3 组双方成功配对；这不足以排除输出波动、模型行为差异和共享缓存影响。C1 的 PDF 交付 2/5，C2 交付 3/5，baseline 交付 5/5；不能说候选质量已保持。失败样本与 HIL 待确认均计入交付统计。

结构诊断与实模读数一致：Execution 的 `order_only` 变化由 baseline 的 7 次降到 C1/C2 的 0；同名定义变化由 baseline/C1 的 5 次降为 C2 的 0。真实成员变化仍然保留。缓存 Token 只取供应商 usage，不由共同前缀摘要估计。按成功配对计算的运行时长也有波动，不能据此承诺时延变化。

C0 在这些请求中的 `diagnosticDurationMs` 为 baseline/C1/C2 中位数 0.802/0.785/0.784 ms、p95 1.469/1.216/1.964 ms；Execution 有序 attempt 记录 p95 为 25,883/26,614/26,880 字节。这是已记录诊断字段的单次测量，不等于总 Runtime 装配 CPU、耐久存储增量或完整端到端耗时，也没有配对旧 observer 的此轮样本。

所有 Run 的有界摘要与 Run ID 见 [run-index.json](../verification/prefix-cache-real-effect-20261218/run-index.json)，成对明细见 [matched-pairs.json](../verification/prefix-cache-real-effect-20261218/matched-pairs.json)，全阶段汇总与变化归因见 [analysis.json](../verification/prefix-cache-real-effect-20261218/analysis.json)。原始 Run/事件/PDF 和模型 usage 诊断保存在同一隔离目录 `verification/prefix-cache-real-effect-20261218/live/`。

## 结论

本轮完成实际供应商缓存读取验证，没有满足稳定收益门槛。候选完整性、权限与任务结果评估仍需在更高且相互配对的成功交付样本上复验；当前 PDF pending/失败会先阻止收益验收。未安装包、未重启或发布，未切换正在运行的 Multi Runtime。
