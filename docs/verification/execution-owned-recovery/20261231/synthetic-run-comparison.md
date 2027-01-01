# 完整合成 Run 路径与规模对照

固定合成数据、同一脚本模型、相同预算及授权。每组每配置预定 1 次；脚本证明合法路径，不衡量真实模型自主选择能力。原 aa7f1bbe 保持失败，未当作同条件基线。

|配置|基线状态/恢复提案|候选状态/恢复提案|基线→候选执行器调用|基线→候选模型视图总字节|
|---|---|---|---|---|
|correct|completed / 0|completed / 0|5 → 5|445386 → 448782|
|quarantine|failed / 1|completed / 0|2 → 6|285568 → 616241|
|empty|completed / 0|completed / 0|2 → 2|219362 → 221060|
|repeat|failed / 0|failed / 0|4 → 4|386905 → 389744|
|renamed|failed / 1|failed / 0|15 → 15|1459262 → 1417688|
|chat-stable|completed / 0|completed / 0|5 → 5|445386 → 448782|
|chat-history|completed / 0|completed / 0|5 → 5|445386 → 448782|
|responses-stable|completed / 0|completed / 0|5 → 5|445386 → 448782|
|responses-history|completed / 0|completed / 0|5 → 5|445386 → 448782|

直接纠正与正确空集在基线已经通过，不能归为新增质量收益。操作隔离后的纠正由失败变为同 Step 完成；持续重复和改名均有界失败，候选不调用独立恢复模型。独立叶调度反例在基线失败、候选通过。

两次不同来源空匹配故意共享 R 前提，随后沿独立 K 获得 I，并读取合同/主体范围第二分支的更早日期后才给出结果。换表本身未被计作独立验证。

规模为脚本边界 system/runtime/messages/tools 的 UTF-8 序列化字节，含全部 Run 请求；逐次字符数、字节数、工具数、峰值、调用数、状态、停止原因及耗时见 JSON。此值不等于供应商 token 或计费量。Chat/Responses 的实际 SDK body 另由同案例断言核对；无供应商 usage、缓存命中或付费模型证据。失败 Run 的更低成本不能抵消未交付。

A/B/C/D 实模对照未运行；没有宣称总体正确率、费用或 token 收益。

最终候选逐 Run 数据取自 synthetic-candidate-final.log 的相同 9 个配置，包 SHA 绑定见 JSON 的 candidateEvidence。上述视图字节和行为计数与最终候选一致；墙钟逐次值以 JSON 为准。
