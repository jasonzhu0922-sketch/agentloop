# 普通答复的最小充分上下文：实施与验证

## 结果与边界

本次修复的是“交付模式决定描述性目录需要”的投影错误。Resolver 在现有同一次决策中声明可选 `catalogNeeds`，Runtime 按 CanonicalRunState 中的正式选择提供目录；Execution 与 Assessment 消费同一选择。没有新增分类模型、关键词路由、场景白名单、需求账本、控制工具或回合预算。

`reply` 继续支持读取文档、查询资料和精确读回 Result。工具 schema、当前 grant/admission、工作变更方法候选、必要输入和真实执行回执继续按既有契约提供。本次没有调整前缀编码、布局配置或首决分支顺序；首决 schema 仅增加用户已确认允许的可选目录选择，并在现有 methods 分支和修正检查点传递它。

范围限于 AgentLoop 内核与 Local Runtime、Desktop、Multi Runtime 消费路径，不涉及 data-agent。已构建候选，未重启正在运行的宿主、未发布、未重放原 Run；真实模型业务由用户手动验收。

## 原 Run 的正式证据

只读核对本机 Redis 中 `2a7832c4-2a09-45f8-a941-a33c9cba9ac6` 的 Run 和事件：

- 用户输入为“你好”，Run 为 completed。
- 正式解析：`mode=reply`、`evidenceDemand=none`、`inputs=[]`、`requiredCapabilityReferences=[]`。
- 首决 inputTokens=13,740；执行 inputTokens=19,808，执行工具数为 8，布局为 `history-prefix-v2`。
- Run 库存包含 2 个来源、21 项操作，快照 JSON 为 14,024 字节。用该正式快照和修改前原渲染器重建的 `<runtime_capability_inventory>` 块为 **14,870 字节**（14.87 kB 十进制，14.52 KiB），含说明文字，不含 HTTP 转义开销。
- `prompt_augmentation.activated` 另确认 `runtime:available-skill-catalog` 与工作变更目录均被激活。未把当前 Skill 清单冒充原 Run 的历史正文，也未单独估计历史 Skill 目录字节数。

这是原始供应商 usage 与正式库存的统计；修改后没有真实供应商 usage，不据此宣称具体 Token 降幅或缓存收益。原 Run 的两次请求事实、历史库存与回执没有被改写。

证据：[有界统计](verification/reply-context-projection-20261222/original-run-summary.json)。

## 首个失真边界与目标视图

原 `run-service.ts` 对任意 `mode=reply` 设置 `replyNeedsCapabilityInventory`；没有识别到特定作用域时，又给 `responseOnly && reply` 默认附带整个 Run 库存。Skill 元数据则对所有 responseOnly 附加。另一个关键词函数从原始用户句子重新判断目录作用域。这些条件都不能证明当前答复需要目录。

| 阶段/载体 | 正式来源与独立用途 | 本次处理 |
| --- | --- | --- |
| Resolver 的短能力与 Skill 候选、库存作用域/来源状态 | 当前授权目录和宿主快照；判断本轮任务与方法 | 保留，首决仍在原调用内完成 |
| `ConversationTurnResolution.catalogNeeds` | Resolver 的本轮目录输入选择；随正式解析进入 CanonicalRunState | 可选 `capabilities` 作用域和 `skills=true`；省略表示没有声明描述性目录需要 |
| 执行当前工作、有效约束、grant/admission、精确输入与允许的 schema | 既有正式拥有者；决定和执行当前工作 | 保留，不按 reply 降权或删掉读证据路径 |
| `runtime.capabilityInventory` / `<runtime_capability_inventory>` | 相应作用域的正式快照；目录问答的准确证据 | 只在正式选择能力目录时附加；不选则删除整个块及其说明 |
| `runtime:available-skill-catalog` / `<available_skill_catalog>` | 当前可用 Skill 元数据；回答 Skill 名称、用途或能力问题 | 只在 `skills=true` 时附加；不选则删除整个块及其说明，不加载 Skill 正文 |
| `runtime:capability-availability` | 宿主记录的配置/加载失败；解释实际能力限制 | 普通无证据答复不附带无关失败目录；明确目录请求只提供对应作用域，证据工作保留原有失败事实 |
| Assessment 的 `runtimeCapabilitySnapshot`、`runtimeCapabilityInventory`、`runtimeSkillCatalog` 与签名输入 | 执行所用同一来源选择；核对候选依据 | 与执行一起按需省略；需要时保留原精确元数据与作用域 |
| 工作变更方法候选与工具 schema | 当前合法方法选择及执行契约；用途不同于目录答复证据 | 保留，不将本次优化扩大为方法准入或工具权限改造 |
| 历史正式快照、Action/Result 与事件 | 审计、恢复和来源回执 | 保留，不因未进入当前视图而物理删除 |

执行按当前 CanonicalRunState 的选择投影，不缓存第二份需求状态。工作变更后重新从正式选择生成视图。重开/恢复从原 `runtime.capability_snapshot.created` 事件取得知识来源；不重放获取动作，不用其他作用域代替请求作用域。目录从不授予工具执行权，当前授权检查继续独立生效。

## 契约与消费方迁移

新增字段形状：

```json
{"catalogNeeds":{"capabilities":"run_authorized","skills":true}}
```

`capabilities` 可选择 `run_authorized`、`runtime_configured`、`platform_catalog`，`skills` 可独立选择；两项均可省略。作用域类型和 schema 使用同一列表，schema 与解析使用同一 Zod 定义。不再从输入措辞推断作用域。

- `resolver-control.ts` 提供唯一字段契约，`resolver-binding.ts` 校验并持久化；非法值沿字段路径就地修正。
- `first-decision.ts` 的既有 constraints/methods 路径消费该可选字段；方法修正保留已确认的目录选择。`conversation-resolution.ts` 在语义修正转回方法修正时继承已校验值。
- `conversationTurnResolutionFromEvents` 保留该字段，未知旧记录没有字段时不自动重新推断目录需要。历史记录本身继续可读。
- 删除 `requestedRuntimeCapabilityScope`、`requestsCurrentCapabilityInventory` 及根导出，清除关键词作用域分支。仓内检索没有其他当前消费方引用这两个函数；外部未知消费者不在已验证范围。
- 内核目录问答、Skill 目录发现和 Local Runtime Factory 测试的模型响应同步迁移为显式目录选择。新增回归已接入标准 kernel 测试套件。
- 没有增加持久化表、双写、兼容回退、另一份工具定义或正文释放策略。

已有未提交修改和并行工作的首决说明、前缀拆分、PDF 等修改均保留；这些不计入本次优化。审阅本次增量请使用[独立补丁](verification/reply-context-projection-20261222/task-changes.patch)和[源码指纹](verification/reply-context-projection-20261222/source-manifest.json)。

## 验证

新增 16 项投影回归覆盖：普通问候/致谢、含目录词汇但无目录需要的答复、两种协议与三种现有布局、目录证据与执行权限分离、产品目录有/无元数据、局部目录修正、methods 同次传递和语义/方法连续修正、撤权后阻止后续执行请求。修改前隔离副本的问候用例失败，修改后通过。

既有读证据回归继续验证：reply 选择并准入 Skill 后读取文档；调用授权服务读取工具、读取可见文件、精确读回已提交 Result；保留真实来源、版本、覆盖和发布回执。没有通过删工具来换取目录块消失。库存为空与库存未提供分别表达；配置目录、当前授权与产品目录不互相替代。

最终发送体验证通过真正的 Chat Completions/Responses 适配器和 SDK，到 mock HTTP 边界捕获请求；分别覆盖 `stable-prefix-v1`、`history-prefix-v1`、`history-prefix-v2`。相同工具授权下，普通答复与目录答复的工具定义完全相同，静态 system 分段相同，历史布局尾部仍保留原生高优先级角色，每个正常答复一条执行请求。在该合成夹具中，省略两个描述性目录的序列化请求减少 16,239 字节；这不是原 Run 的 Token 节省估计。

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| 最终内核全量，仓库根目录、process isolation、concurrency=4 | 3,087 通过，8 跳过，0 失败 | [日志](verification/reply-context-projection-20261222/kernel.log) |
| Local Runtime 全量 | 138 通过 | [日志](verification/reply-context-projection-20261222/local-runtime.log) |
| Desktop 全量 | 255 通过 | [日志](verification/reply-context-projection-20261222/desktop.log) |
| 最终 Local Factory/设置重开、Multi 模块/打包/代理相关检查 | 50 通过 | [日志](verification/reply-context-projection-20261222/consumers.log) |
| 内核构建；Local、Desktop、Multi 类型检查；默认 Resolver/Planner 类型检查 | 通过 | 同目录 build/type 日志 |
| 补丁空白检查与源码指纹核对 | 通过 | `git diff --check` 与 manifest |

复现完整内核验证：在仓库根目录运行 `node --test --test-isolation=process --test-concurrency=4 packages/agentloop/tests/*.test.ts`。中途从包目录启动时曾因 `python3` 指向缺少 pypdf 的解释器而失败；仓库根目录使用已有 pypdf 的解释器，全量通过。本次未安装依赖、修改 PDF 实现或调整 Runtime 执行器。

这些是源码、合成模型响应、真实本地读取/回执路径和消费方契约验证，不代表真实模型选择 `catalogNeeds` 的准确率、端到端业务质量、生产加载或实际缓存收益已经验收。相关宿主须加载当前构建后再由用户手工验证。

## 用户手工验收建议

1. 输入“你好”或普通解释问题，核对执行请求没有两个描述性目录块；工具读取能力仍在当前授权范围内。
2. 询问当前授权能力、所有已配置 MCP、可安装产品、某个 Skill 的用途，分别核对正式目录选择、准确来源状态与作用域；配置元数据未提供不能回答成“系统没有配置”。
3. 要求基于文档/授权资料答复，核对实际读取、精确 Result、来源版本与回执，不能仅凭目录声明业务事实。
4. 在目录选择后撤权，或在多次读取之间撤销工具/来源权限，核对后续请求和实际调用没有恢复旧权限。历史库存本身不构成许可。
