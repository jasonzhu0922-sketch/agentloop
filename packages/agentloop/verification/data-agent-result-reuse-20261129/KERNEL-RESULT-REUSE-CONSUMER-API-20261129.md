# Result 复用与消费端接入补充契约（2026-11-29）

本说明补充 KERNEL-FILE-IDENTITY-RECOVERY-HOST-API-20261129.md。此前报告是内核交付时的历史快照；本次用户已授权打包、安装到 data-agent 并修改消费端，尚未授权重启现有服务。

## 已安装包与来源

- 包：zhujun-agentloop-0.1.0-result-reuse-04539c20bef3.tgz。
- SHA-256：04539c20bef3a2a872b13d05807cc6ca6dbfa2e849658e25cdbc3524c12c862b。
- 内核 HEAD：9327a5ea88a7198be5c890cf8090b46429a1bc8e，包含 dirty source，不是纯净 HEAD 构建。
- 源码树 SHA-256：b561c9b8ea466264e845ed157a85011764a9cc55e88e99a23480a3fde269b8c0。
- dist 树 SHA-256：c3077b9539e59e335849ac824d19e7665d10382ee7f67bf93b5a98fc12d246b6。
- 418 个 dist 文件与 tarball、data-agent/node_modules 逐一匹配，package-lock 的 sha512 integrity 也已核对。

完整清单与相对消费端接入前 dirty 工作树的增量差异在 packages/agentloop/verification/data-agent-result-reuse-20261129/。树摘要算法：将按路径排序的 {path,bytes,sha256} 数组紧凑 JSON 编码，再计算 SHA-256。

## 正式 Result 消费与脚本输入

宿主从 Runtime 已解析的 TaskSpec.canonicalState.intent.turnResolution 读取正式 targetResult，将引用加入实际消费 leaf 的 inputResultRefs，交 Plan admission 验证；模型不能凭路径、摘要或自报 Result 获得授权。Kernel 有时会把 prior_result 规范化为 prior_artifact，同时保留 targetResult；消费端应依据正式绑定与新来源需求选择流程，不能仅匹配一个 inputMode 字符串。

1. read_result({resultId}) 消费已提交 Result。文本大结果沿 nextCharacterOffset 继续；JSON 按实际返回导航读取。引用、摘要和 materialize 动作不替代读取完整相关内容。
2. materialize_result_json({resultIds:[resultId],path:"evidence/prior-result.json"}) 将授权输入原样写入新 JSON 文件。
3. computer_run_command 的 computationInputs 引用实际来源文件，脚本 stdout 按既有 agentloop.commandComputation/v1 协议输出 inputRefs/facts，Runtime 核对物理来源后生成 computationReceipt。
4. 当前目标的文件观察、物理检查、语义 Assessment 与正式 Terminal delivery 分别完成；计算成功不自动接受目标。

materialize_result_json 名称与参数不变：resultIds 为 1–32 个唯一的 opaque Result ID；path 必须为新的工作区相对 .json 路径。仍要求 actor/run/plan/step 下的正式读取授权，使用 create 写入，不覆盖来源。返回 agentloop.runtimeResultMaterialization/v2，evidenceBundleSchema 为 agentloop.runtimeResultEvidenceBundle/v1。

本次新增对 text Result 的无损封装。JSON Result 的既有序列化保持不变；text Result 的 sources[n].source.contentFormat 为 text，sources[n].value 是原文字符串，包括换行和 Unicode。即使原文恰好是 JSON 字符串，也不自动解析成结构化事实。没有 contentFormat 的既有 source 按原 JSON 契约处理。

sources[n].source.sha256 摘要原始 Result payload；materialization.artifact.sha256/bytes 摘要整个封装文件的物理字节，两者不能互换。sourceResultRef 保留原 Result 身份，source.kind/toolName/resultSchema 保留可用来源元数据。AssessmentEvidenceBundleVerifier 重新读取每一个授权 Result，重建同一 canonical envelope 并核对大小/摘要；伪造工具返回或仅有路径不能通过。

这项扩展修复 Step/Run Result 实际存储为 text、但旧 materializer 仅允许 JSON 的通用接口断点；不证明文本完整、准确或满足业务范围。数据不足、新鲜度不满足或要求新字段时，消费端仍须取得所需来源。

## 动态工具目录与授权

公开 RunService.toolCatalog(): RuntimeToolCapability[] 包含 bind_delivery_target，scope=step、availability=admitted_artifact_targets。类型与 DELIVERY_BINDING_CAPABILITY 均从包入口导出。宿主管理页从目录展示，不维护动态工具硬编码清单。

bind_delivery_target 参数保持 {targetId,artifacts:[{path,versionId}]}；整组替换目标现有文件集。Kernel 实例只对当前 actor/run/plan/step 创建，验证目标准入、当前观察版本、完整正式文件集、格式以及磁盘当前物理身份。显式宿主排除仍经插件拒绝；目录存在不产生实例或授权；未知名称、未授权工具与跨作用域调用由注册表/Grant fail closed。

## data-agent 已有配置策略与本次迁移

data-agent 本次接入前已经采用 data-agent.capabilities/v3：disabledSkills 与准确名称 excludedTools。本轮保留此策略，不新增待批准清单、不把动态工具写入硬编码例外、不修改运行中的能力配置。

- v3 excludedTools 中的显式排除跨升级、目录刷新和同名恢复继续保留并拒绝执行。
- 旧 v1/v2 enabledTools 缺项无法证明用户明确禁用；既有迁移先备份旧文件，再转 v3，不从缺席反推排除。原 Skill 禁用选择保留。
- host plugin 的 allow 只表示未被宿主排除；Kernel 注册、实例作用域、Grant 和其他策略仍须全部通过。未知工具不会因不在排除名单就被注册或授予权限。
- 仍采用白名单的其他宿主可继续 known && explicitlyEnabled，不应直接复制 data-agent 的排除策略。此前 API 文档的白名单迁移建议针对这类宿主；不要求将已经明确选择 v3 策略的 data-agent 回退。

具体消费端实现与证据见 data-agent/docs/kernel-result-reuse-20261129.md。未声称本包安装已让运行中的现有进程加载新模块；现有服务的重启与全业务验收仍是独立步骤。
