# 前缀缓存候选集成验证记录

日期：2026-12-18

已完成前缀缓存候选与当前能力归属、单入口及阶段工具筛选的隔离集成。冻结候选的内核执行回归为 2,599 通过、8 跳过、0 失败，Multi、Local、Desktop、Connector 和 Data Agent 的下述消费方检查通过。没有安装依赖、重启服务或发布；没有新增实模收益样本。此前“不稳定改善”的缓存实验结论保持。

这不是“当前主树所有检查通过”：冻结后主树继续修改 `run-service.ts` 的目标/约束继承；该变化未纳入候选。附加的全测试夹具静态类型检查也未通过，见后文。

## 本轮修复及契约边界

1. Recovery 和 Multi 夹具迁移到操作拥有能力的契约，不恢复 `source.capabilities` 或工具名称推断。Multi 普通任务不调用 Planner，需要 replan 时使用 v2；不恢复 Plan-first。
2. 公共入口导出三项正式能力投影函数：`planningCapabilitiesFromTools`、`planningCapabilitiesFromSkills`、`planningCapabilitiesForSelectedSkills`。Data Agent 相关规划测试改从公开入口导入，避免安装版本的内部模块与候选内核混用。
3. Skill 加载能力不再把指令正文声明为 `workspace_file` 业务来源；数据库 Skill 的来源绑定断言继续保持。
4. 当前工作明确指定的操作先于默认相关性筛选判断。这修复了“用户要求保存过程文件，但因最终仅交付对话而排除 register_artifacts”的边界。只筛选本次已授权候选；引用不能恢复已撤权操作，grant、操作策略及正式准入仍独立执行。
5. 全量执行回归补齐裸工具名、缺少能力声明的测试夹具，使用真实注册或夹具操作本身的声明；文件工具字段约束检查迁到 schema，实际写入、分块、补丁、哈希、stdout 保留和授权测试继续执行。

这些变更中，能力归属与工具范围属于并行上下文契约迁移的集成修复，不能计作 C1/C2 独立缓存收益。缓存布局定义、默认值、角色和历史释放协议没有改变。

## Data Agent 同步迁移

实际仓库为 `/Users/zhujun/coding/data-agent`，修改保持业务 SQL、目录版本、只读执行、Run 归属及结果完整性边界。

- 原生操作定义拥有 capability，server operationMappings 从它派生；MCP tools/list 不发送宿主能力元数据。查询、准备和结果处理分组：只有实际查询/概览操作声明查询证据，准备及保留结果处理不冒充新查询。
- `semantic_retrieval.result` 消费 `generated_artifact`：inspect/compute/export 处理当前 Run 保存并校验的结果文件，不是新数据库读取。跨仓验证确认纯结果文件转换保留三个操作、排除数据库查询，改名不改变相关性，移出候选的导出操作不会恢复。
- 删除原生 MCP 的 `_agentloopContext` 剥离和字符串参数尾部修复。Runtime 封装由内核适配器拥有；原生服务接受声明的对象参数，未声明字段按原生 schema 路径报错。保留异常输入作为拒绝回归，并检查准备动作没有执行；合法原生对象走正常链路。
- 规划夹具按真实 Skill loader 和查询操作派生能力；原生调用结果按 tool_call_id 配对，避免从正文中猜测工具身份。0、false、null、行数、查询证据、完整结果导出与 Run 越权断言继续保留。
- 已更新 vendor 候选及 package.json/package-lock.json；仅执行离线 `--package-lock-only --ignore-scripts`，未改安装的 node_modules。后续运行新源码前仍需同步安装候选，不能把声明更新当作已安装验证。

## 冻结身份与装配方式

候选位于 [隔离内核目录](../verification/prefix-cache-integration-20261218/workspace/packages/agentloop/)，复制了源码、测试、脚本、examples 和包文件，使用既有依赖及宿主资源。包内 dist 已逐文件核对为实际测试构建，两个正式迁移/状态 CLI 均包含在包中。

| 项目 | SHA-256 |
| --- | --- |
| 源码文件映射 | `dc47e6c854844c551591a47d5a03c66da59894697617eed953df93577bc93cc1` |
| 构建文件映射 | `cffc803a786a83c828c9e98960bdeb964d1da5bcec508299db669524d4c657d6` |
| tgz | `490c80772c571314792e725f9136ea62d1bf4985570c0a19f2cbbfa30d9f6779` |

映射算法、逐文件哈希和主树差异见 [candidate-final.json](../verification/prefix-cache-integration-20261218/candidate-final.json)；包内容校验见 [candidate-package.json](../verification/prefix-cache-integration-20261218/candidate-package.json)。源码映射算法与旧实验不同，不将摘要值作跨实验性能证据。

[候选包](../verification/prefix-cache-integration-20261218/zhujun-agentloop-0.1.0.tgz)为 12,515,745 字节。Data Agent 声明指向 `vendor/zhujun-agentloop-0.1.0-prefix-integration-dc47e6c85484.tgz`。此前 `58946…` 候选及日志保留，不能用它替代本次身份。

执行测试用加载器把公开入口和内核内部路径统一绑定到冻结候选。Multi 类型检查包含旧测试的内部相对 dist 导入，为避免同名私有类型混用，将相同候选 dist 镜像到仓库构建目录并核对一致；这不是安装或服务切换。其他消费者的类型配置直接指向候选声明。

## 已执行验证

| 边界 | 结果与证据 |
| --- | --- |
| 冻结内核源码构建 | 通过：[构建日志](../verification/prefix-cache-integration-20261218/kernel-build-final.log) |
| 完整内核 `test:full` | 2,607 项，2,599 通过、8 跳过、0 失败：[日志](../verification/prefix-cache-integration-20261218/kernel-full-final.log) |
| Multi Router/Host contracts | 11 + 5 + 2 + 24 = 42 通过：[日志](../verification/prefix-cache-integration-20261218/multi-contracts-final.log) |
| Local 配置重开 / Multi 前缀代理 | 25 通过：[日志](../verification/prefix-cache-integration-20261218/local-proxy-final.log) |
| Multi / Desktop / Local / Connector SDK、Feishu、126 Mail、WPS 类型 | 全部通过：[Multi 日志](../verification/prefix-cache-integration-20261218/multi-types-final.log)、[其余消费者结果](../verification/prefix-cache-integration-20261218/consumer-types-final.json) |
| Data Agent 全量源码与测试类型 | 通过：[日志](../verification/prefix-cache-integration-20261218/data-agent-types-final.log) |
| Data Agent 15 组受影响套件 | 117 项，116 通过、1 跳过、0 失败：[日志](../verification/prefix-cache-integration-20261218/data-agent-tests-final.log) |
| Data Agent 真实声明 → 内核结果工具筛选 | 1 通过：[跨仓回归](../verification/prefix-cache-integration-20261218/data-agent-result-scope.test.ts)、[日志](../verification/prefix-cache-integration-20261218/data-agent-result-scope.log) |
| 内核源码 + 新增筛选回归静态类型 | 通过：[日志](../verification/prefix-cache-integration-20261218/scope-types.log) |
| 内核全体测试夹具静态类型 | **未通过**，472 项诊断均位于 tests，src 为 0：[摘要](../verification/prefix-cache-integration-20261218/kernel-types-summary.json)、[完整日志](../verification/prefix-cache-integration-20261218/kernel-types-final.log) |

内核跳过项是六项未启用的 live catalog/assessment 和两项沙箱 DNS/HTTPS 检查；没有计为通过。Data Agent 跳过安装旧内核兼容夹具，本轮没有安装切换。测试夹具静态诊断包括缺少执行模式/重放标识、旧 assessment/Plan/模型输入形状等；没有通过弱化生产类型消除它们，仍需单独迁移，不能宣称所有静态检查通过。

首次扩展全量套件的 23 项失败、早期混合版本类型失败和修复过程日志均保留。最终结果不能覆盖或删除此前的失败证据。Data Agent 受测文件摘要见 [消费者文件身份](../verification/prefix-cache-integration-20261218/data-agent-consumer-files.json)。

## 未验证及后续门槛

源码执行回归、候选打包、依赖声明、实际安装、重启、真实模型请求和业务验收分别记录。此次 Data Agent 使用真实应用代码与本地测试数据/模型夹具；不是远端数据库问数业务验收，也不是安装后用户流程验收。Desktop/Connector 本轮做消费类型检查，未进行安装后 UI/真实外部服务验收。

冻结后的目标/约束继承改动须按其正式上下文契约单独复验并形成新候选；本包仍可能表现出此前路线首决沿用旧目标的问题。完成该交付正确性门槛后再做受控实模配对；不能把本次集成测试当作新的缓存成本改善证据。完整装配 CPU 配对、价格核实和稳定业务成功配对仍未补齐。

本轮不改变正在运行的 Multi Runtime 集成映射、安装依赖或重启服务。当前只交付可审查候选与明确验证边界。
