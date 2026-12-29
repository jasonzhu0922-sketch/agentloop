# 已存交互记忆读取与 Resolver 范围纠正（2026-12-28）

## 问题与契约

原始两轮请求是“你好，告诉我你记得什么”和“你不记得我让你记住的偏好了？”。

持久化记录中已有正式偏好。原实现把同一个记忆整理模型用于在线相关性筛选；模型不可达时，旧偏好没有进入 response 投影。Runtime 虽记录 semanticStatus=unavailable，却只把空的 priorPreferences 交给 Resolver，导致模型把读取缺口说成没有保存过记忆。

后续追问被提交为 challenge_prior + refresh + 上轮 Result + evidenceStrategy=none。校验只诊断 inputs 和 evidenceStrategy，未开放 scopeChanges 修正，因此无法撤销导致冲突的范围判断。最后还被错误归类为历史来源绑定失败。此时尚未进入 Plan。

本次恢复的契约是：已保存事实的读取不依赖后台学习；读取状态与覆盖范围如实传递；范围矛盾回到 Resolver 的对应决定，成功绑定后再由当前 Plan/Execution 路径继承。

## 目标结构与消费方

| 阶段 | 正式来源与生产者 | 必须保留 / Runtime 派生 | 模型的判断与消费者 |
| --- | --- | --- | --- |
| 本地读取 | MemoryStore 的当前偏好、事实修订；memory plugin | owner、target、激活、有效时间、精确 selector、修订、适用条件及预算缺口 | 不调用整理模型决定是否提供已存交互记录 |
| Resolver | 当前用户原文、priorPreferences、priorFacts；RunService 装配 | 从 recall diagnostic 派生 memoryReadState：available / partial / unavailable / unknown / disabled；计数只覆盖当前授权 target | 判断当前用户要求和适用性，不把空投影当成全库不存在 |
| Plan / admission | 已绑定的 CanonicalRunState 与用户目标 | 继承有效语义；范围冲突先修正后完整复验 | 不增设新的“记忆规划”阶段或第二套状态 |
| Execution / resume | 重新读取的正式投影；RunService 装配 | 同样传递读取状态；重建 local_memory 动态块 | 在当前任务中使用适用的已存记录，保留读取限制 |
| 首轮候选复用 | 首轮与准入前的 memory epoch、revision IDs、read state | 正式依据变化则丢弃尚未发布的旧候选 | 依据更新后的事实定稿；依据不变时继续复用首次回答 |
| 后台整理 / 方法候选 | 既有 settlement worker、方法召回 | 原记录、学习状态和失败证据 | 保持既有学习及方法候选契约；方法建议不成为执行证据或授权 |

memoryReadState 是当前读取回执的派生视图，不是新的持久化账本，不存正文，不改 Memory SPI、数据库协议或用户授权。没有 diagnostic 的宿主明确保持 unknown；不通过默认值制造“读取成功”。

## 实现

- response / human_loop 直接读取授权范围内的偏好和事实，不调用 recallModel，也不要求旧记录补上新的 global_interaction 标记。自然语言条件、排除条件和 exact selectors 均保留；读取不等于全局应用。experience 不混入交互事实视图。
- 方法、artifact 等投影保持原有相关性规则。recallModel 仍可用于方法候选排序；本次不扩大其用途，也不以方法记忆证明当前任务执行过。
- Resolver 同时获得 priorFacts 与 priorPreferences，避免“事实已读回但解析阶段遗漏”的传递缺口。
- 读取失败、预算排除、无回执等状态传到 Resolver、初次执行及恢复执行；空投影不再作为“用户从未保存过”的依据。读取状态只代表当前授权 target，不证明全库完整。
- 范围冲突的诊断同时包含 scopeChanges、inputs 和 evidenceStrategy，允许撤销误判的 refresh。真实范围变化仍需额外观察；不放宽旧 Result 的适用性校验。此类矛盾不再标为 prior_work_binding。
- 首轮候选只在正式记忆依据和读取状态未变化时复用，避免替换或撤销后交付旧答案。
- 新增测试加入内核常规 unit 入口。记忆包原有跨 Run 测试迁移为当前字段修正协议，并故意使用不可用的后台模型。

## 验证

| 验证 | 结果 |
| --- | --- |
| 最终内核 build | 通过 |
| Memory build | 通过 |
| 最终内核 unit | 715 通过，0 失败 |
| 最终内核 kernel | 1883 通过，2 跳过，0 失败 |
| Memory 全量 | 246 通过；最终精简测试后又定向复验 memory-runtime 通过 |
| Resolver 修正、历史输入、字段连续性 | 27 通过（含新增读状态测试的初版）；最终首轮候选及状态专题 59 通过 |
| 来源投影、呈现、稳定前缀、长历史、Resolver 两协议最终发送体 | 80 通过 |
| Local Runtime / Desktop 记忆消费与 Multi Runtime 模型代理 | 68 通过 |
| Local Runtime、Desktop、Multi Runtime 类型检查 | 通过，使用本次构建的内核 |
| data-agent 候选内核类型检查 | 通过；临时 tsconfig 显式将 agentloop 声明映射到本次候选 dist，未改 data-agent 的依赖 |

新增回归具体覆盖：
- 旧偏好没有 global_interaction 标记、跨会话、SQLite 重开、整理模型离线时仍可读，整理模型调用为 0。
- owner、有效时间、exact context、预算排除及适用条件保留。
- unavailable / unknown / partial / available 经 Resolver、Plan admission 和执行传递。
- Chat Completions / Responses 最终请求保留精确事实和动态读取状态。
- refresh 误判可就地删除；真实 refresh 仍保留新证据要求；有效输入与目标不被重写。
- 记忆版本在首轮候选生成后变化时，不发布旧候选；普通首轮回答继续单次复用。

## 真实模型验收

使用当前可用主模型 local:deepseek4.1，在隔离的临时工作区和内存数据库中植入合成称呼“测试读者”。未向模型发送真实记忆；整理模型显式设置为故障模型。

两轮均完成：每轮 Resolver 请求 1 次，拒绝修正 0 次，plan.admitted 与 terminal.delivery_committed 均有正式事件，输出包含已保存的合成偏好。最终整理模型调用次数为 0。摘要见相邻 JSON。

这是隔离内核及真实主模型验收，不是正在运行的 Desktop 端到端验收。新事实来源只来自合成正式记忆，没有靠重放历史动作补取证据。

## 生效与剩余边界

- 已修改源码并完成本地构建，未重启 Desktop、未提交、未推送、未发布。已有运行进程是否加载新包未验证。
- 用户真实记忆、模型配置及已失败 Run 均未修改；未自动重排后台死信任务。
- 整理模型仍不可达。后台经验整理以及依赖该模型的跨语言方法候选排序仍可能失败；已有显式交互偏好和事实的读取已独立。
- Desktop 浏览器交互、生产运行及 data-agent 的真实业务任务未重新验收；类型检查和模拟消费测试不能代替这些验收。
