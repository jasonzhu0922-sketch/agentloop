# Resolver 稳定目录描述前置：实施与验证

日期：2026-12-22。已在当前源码实现并构建内核；没有重启、部署服务或修改运行配置。真实模型和业务效果由用户手动验证，本次实施没有追加供应商调用。

## 结构与正式来源

改动集中在 `packages/agentloop/src/runtime/conversation-resolution.ts`，使用现有 RuntimePromptSections，不增加布局版本或配置项，不改变 Resolver、Planner、Execution 的决定权。

- `availableSkills`、`availableTools`、`availableSkillOperations` 从本次 Resolver 已选定的类型化阶段输入生成 `resolver.capability-catalog` 稳定段。
- 当前用户条款、输入候选、HIL、偏好、历史状态、时钟、运行能力快照、纠正和修复信息继续动态更新。`contextOrganization` 保留于动态段，标注阶段已选输入，不成为事实或权限来源。
- 使用现有布局编码器将稳定段置于用户/保留历史前；history-prefix-v1/v2 的最新 Runtime 尾部保持原生 system/developer。stable-prefix-v1 仍遵守其原有消息布局；legacy 保持完整原表示。
- 目录每次从当前输入生成，没有冻结或跨请求存储。描述修改、撤权及用户显式提及内部工具名时允许前缀改变。调用 schema 和 Skill 正文不因这次前置而进入 Resolver 目录，执行仍核验当前授权和版本。

完整 legacy 内容和两段表示来自同一份阶段装配。先按类型化字段分组，再分别编码，各 JSON Pointer 只在自己的根内解析，避免跨段悬空引用。当前用户和附件继续使用原生消息载体。

逐项来源声明按所属字段绑定到实际段，source identity、version、scope、selection 保持不变。完整阶段的 needs 与输入测量只登记一次，独立于具体段的位置；这些测量描述全部阶段选择，不是动态尾部的逐字节分项账单。原来 `resolver:selected-context` 的整串聚合凭据已删除，不把旧全文 digest 绑定到新分段。实际选定输入仍按逐项来源核对，整段编码继续由既有 HTTP 边界核对覆盖。

新代理保留 sections；旧代理接收完整 legacy 并报告降级。进程内 WeakMap 来源证明不跨 JSON 代理，本次未新增可序列化的证明字段；代理后的细粒度来源覆盖继续报告 unknown。

## 影响与兼容

| 边界 | 处理 |
| --- | --- |
| 公共 API、类型、导出 | 无变更 |
| Resolver 控制工具与业务参数 | 无变更 |
| 权限、能力选择与版本 | 现有正式拥有者保留，撤权即时更新 |
| 运行配置及默认布局 | 无变更，无新增布局选择 |
| 事件与持久化、旧 Run | 无字段迁移或历史改写；来源聚合计数会少一项便利声明，不能据此推断正文或业务需求减少 |
| 完整 content 消费方 | 保留相同选定事实和原有编码方式 |
| 分段消费方 | 使用新增稳定目录段和现有动态尾部 |
| Multi Runtime、Local Runtime、Desktop | 已做下述类型/构建和相关自动消费路径检查 |

工作树同时存在其他任务修改；本次没有修改这些 Resolver 语义逻辑。data-agent 不在本任务范围。

## 自动验证

日志位于 `verification/resolver-catalog-prefix-implementation/`。

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 内核类型检查 | 通过 | `kernel-types.log` |
| 内核构建 | 通过 | `kernel-build.log` |
| 相关内核回归 | 409/409 | `kernel-regressions.log` |
| Multi Runtime 类型检查 | 通过 | `multi-types.log` |
| Multi Runtime 代理/设置/会话投影 | 73/73 | `multi-tests.log` |
| Local Runtime 类型检查 | 通过 | `local-types.log` |
| Local Runtime 执行/目录/配置与重开 | 31/31 | `local-tests.log` |
| Desktop 类型检查 | 通过 | `desktop-types.log` |
| Desktop 会话与模型设置 | 61/61 | `desktop-tests.log` |

合计 574 项相关自动回归通过，新增内核结构回归 12 项已包含在 409 项中；最后修正测试夹具类型后单独复跑 12/12 通过。消费测试使用本地可控模型/HTTP，不是用户真实业务验收。

新增的结构回归覆盖：真实 Resolver 生产装配、阶段选定值与完整 legacy 的解引用等价、根内引用、用户/时钟/Run 身份变化的稳定前缀、描述更新、撤权后目录及控制 selector 同步删除、用户点名内部名称、HIL/偏好与历史、隐藏 Skill 正文不进入元数据、Chat/Responses 最终发送，以及 RunService 继承首答后正式交付且不增加语义决策。

新增 Multi Runtime 回归通过公开候选包的 RunService 和默认 Resolver/Planner 产生实际请求，再经过 HttpRuntimeControl 协商、invocationFrom 与模型工厂到两种供应商协议。覆盖新旧代理、完整 legacy、尾部权威和来源覆盖 unknown。两处新增回归均加入相应常规测试入口。

## 手动验证

1. 重启需要验证的 Runtime Host，使进程加载已构建的新内核。当前运行进程尚未由本任务重启；仅修改源码或构建成功不表示服务已加载。
2. 使用相同模型与授权目录，新建数个独立会话提出不同普通问题，观察实际 usage。首请求可能冷启动；后续才有比较意义。先排除旧代理降级和目录变化。
3. 再检查真实检索、指定方法不可用、用户纠正/HIL 和历史续接是否保持约束与最终交付；必要时撤销工具，确认下一请求目录与选择控制均已移除。

实际业务正确性、首次决策质量、真实命中率与延迟仍待手动验证。此前研究中的暖请求约 51%→92% 是合成实验结果，不是本实现的生产收益承诺；此前答错样本继续保留，不因结构检查通过而视为解决。

研究记录：`verification/resolver-catalog-prefix-study/README.md`。
