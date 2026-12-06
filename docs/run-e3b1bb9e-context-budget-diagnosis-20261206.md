# 文档合并 Run e3b1bb9e 失败诊断

2026-12-06。仅诊断；没有修改内核、配置、原 Run 或交付状态，没有重启服务。

## 对象与证据来源

- Web：localhost:5174，Node PID 17397；工作目录为 `apps/agentloop-multi-runtime`。
- Router：8788；Runtime general-01：8791、PID 17395；general-02：8792。
- Run：`e3b1bb9e-a316-4e7c-868a-02f8b88f806e`，输入“把两个文件合并”，步骤 `merge_two_word_docs`。
- 时间：2026-12-06 07:37:42.645 至 07:38:42.299（北京时间），耗时约 59.65 秒。
- 持久化事件：运行进程实际打开的 `data/platform-local-verification/general-01/runtime.db`；对数据库及 WAL/SHM 制作临时副本后查询，未修改在线记录。
- 文本日志：`apps/agentloop-multi-runtime/data/local-platform-stack.log`。

## 已确认的失败链

1. seq 513：合并命令成功，exitCode=0。合并文件实际存在，大小 28,715 字节。
2. seq 522：最后一次正常执行请求的输入估算为 67,456 Token，可用输入 107,520；供应商随后报告该次请求输入 69,945 Token。
3. seq 543/545：校验脚本运行成功，exitCode=0、timedOut=false、truncated=false；stdout 共 16,046 字符，报告 158 个块、2 张表格、156 个段落，并打印到第 157 块。
4. seq 546：下一轮执行前，ArtifactRepairProgress 发出 `artifact_repair_no_progress` 检查点，累计 10 轮，assessmentRequired=true。历史失败 call_28f305eedc474f22ac004050 仍在检查点中。
5. seq 547–552：创建诊断快照并转入恢复规划，尚未生成新的执行请求。
6. seq 553：恢复规划的输入预算准入拒绝请求：phase=planning、stage=phase_admission，估算输入 188,677，窗口 128,000，输出预留 16,384，安全余量 4,096，可用输入 107,520，超出 81,157。该恢复请求未发送给供应商。
7. seq 554：恢复继续失败；随后单独生成无工具的失败说明，seq 574 将 Run 标记为 MODEL_ERROR。

因此，直接停止原因是恢复规划请求超出本地输入预算。不是校验脚本因模型上下文超限而中断，也没有该次恢复请求被供应商拒绝的证据。

## 上下文膨胀边界

`packages/agentloop/src/runtime/recovery-planning.ts` 的 recoveryRuntimeContext 同时构造 decisionWorkingSet/history、referencedEvidenceEvents、evidenceTimeline，以及按相关 toolCallId 筛选的完整 events。`events` 分支没有对大型 tool.completed.result 做同等有界投影。RunService 在调用规划器前还恢复工具参数引用。

按该 Run 的 reusableEvidenceRefs 和当前源码相同的 events 筛选条件，从持久化事件复算选中 129 条事件，JSON 共 211,172 字符、249,600 UTF-8 字节，其中 tool.completed 占 137,269 字符。完整 stdout 和工具参数会随事件再次内联；同一批证据也出现在其他上下文视图中。当前 dist 中仍存在上述打包分支。

这确认了恢复规划存在大量原始事件内联的膨胀入口。这里没有捕获并逐字段重建当时的完整拒发 invocation，不能把 188,677 Token 的每一部分都归因于 events；该数字来自真实准入事件，而非离线精确 tokenizer 测量。

修复应位于恢复规划的上下文构造／预算内投影边界：保留当前 Plan、失败边界、权限、未决动作效果、结果身份和必要证据；大型历史载荷使用可追溯的有界视图，完整内容继续持久化。不能仅放宽预算、删掉检查或把大段证据静默裁掉。涉及恢复、评估和下游宿主，需要按 AGENTS.md 执行兼容性及 Prompt 分段回归。

## 截图中失败说明的偏差

seq 556 为失败报告投影校验 Result：stdout 从 16,046 字符投影为 800 字符，streams.complete=false，但原始 Result 的 truncated=false 被保留，且提供 resultRef `rr_4082f90a-f3cb-4abd-a5e9-ab0babd9823d`。

失败报告看到的只是前约 15 个块的预览，于是声称“校验脚本的输出被截断”。这混淆了模型可见投影不完整与源命令输出截断。完整校验输出仍然存在，不需要为了取回已保存的输出重新执行命令。

同样，已打印结构不能证明渲染、样式、分页和语义合并质量全部合格；本轮没有执行 PDF 渲染或正式交付验收。

## 仍需分别验证的前置问题

历史失败 call_28f305eedc474f22ac004050 是 `python3 -c` 读取 DOCX XML 的命令，工具返回路径授权 FORBIDDEN，failurePhase=execute。模型随后改用工作区脚本，成功检查、合并并校验，但检查点仍累计 10 轮无交付进展。当前策略只认可指定回执、当前版本检查、交付绑定或相同命令恢复等里程碑，普通成功写入／换脚本不会清除早期失败。

这说明触发恢复的前置原因和恢复输入超限是两个边界。是否存在路径扫描误判，以及进展策略是否过早中断合理流程，还需单独复现；不能直接通过扩大轮数或把任意 exit-0 当作交付进展修补。

## 文件与验证边界

合并文件实际路径：`apps/agentloop-multi-runtime/data/platform-local-verification/workspace/conversations/1e4d86fb-0abe-4d3f-973b-9c52334483f9/合并文档-对质量成本的再认识与成本改善策略.docx`。

已核对实际进程打开的数据库、真实事件顺序、预算细节、完整校验 Result、报告阶段的投影元数据，以及源码/dist 的恢复上下文打包入口。本轮没有修改或回放原 Run，没有真实供应商新请求，没有完成文档验收，也没有实施修复或宣称下游兼容验证通过。
