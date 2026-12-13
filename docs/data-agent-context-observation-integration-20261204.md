# Data Agent 升级与生产者边界（2026-12-04 修订）

本说明取代先前要求配置 `RunService.skillObservationAdapters` 的方案。该宿主入口已删除；Data Agent 不需要编写身份治理代码或注册运行时领域回调。

## 直接升级内核

原业务代码、Skill 参数和调用协议可继续运行。完整小结果不会被零事实 ledger 覆盖；文件读取自动采用内核的依赖捕获与观察契约；所有调用进入统一治理。未声明外部语义的生产者保留原文、Result 与效果，身份明确未知，不再走旧全工作区/回执哈希路径。

本轮没有修改 Data Agent 的代码、已安装 node_modules、连接、数据库配置或历史 Run；也没有安装或重启。

## 谁需要提供什么信息

精确判断外部查询是否同一请求、缓存是否复用原采集，需要查询生产者已有的真实语义。它属于 Tool/Skill 的能力描述，不属于 Agent 的业务规划工作，也不是内核的 Data Agent 特判。

Data Agent 的生产者已经掌握 SQL/参数、实际 query-plan 输入、来源和权限约束、完整 dataset、缓存原 query_id 与 freshness。需要时在 Skill 包的通用执行声明中描述这些信息即可：

- 有效查询参数属于 semanticInputs；真实不可变输入属于 dependencyInputs；明确只负责保存位置的参数属于 publicationInputs。
- 可用 argumentSelections 选择 JSON 参数中的实际计算字段，排除纯调用说明；字符串 JSON 必须显式声明解码。不要使用模型给定的 hash/key。
- 可用 dependencySelections 指定实际读取的 JSON 范围；省略时捕获声明文件的完整内容，属于保守失效。
- 结果选择指向已保存 stdout 中真实存在的值、范围、完整性、状态和 caveat，不新增虚拟空字段。源版本不知道就如实 unknown。
- 缓存复用保持原采集 origin/collectedAt，新文件和发布 ID 不进入观察；新采集与复用分开审计。仅有新时间戳不自动构成业务进展。
- 原生产者继续负责 SQL 解析、绑定验证、缓存/freshness 和新输出物化；内核不接管数据库访问，不解析 SQL，不另建缓存。

没有这些信息时，内核不会猜 `output/path/query_id` 的业务含义，也不能声称外部 SQL 请求已被精确归并。此限制以身份未知显式表达，不再运行旧算法掩盖它。

普通 evidenceInput 仍是溯源，不能因此自动要求 computationInputs 或 computation envelope。导出格式、选列、LIMIT、实体/期间、来源/权限以及真实交付目标都是语义，不能全局剔除。

## 验证阶段

1. 新内核类型兼容与确定性消费路径验证，不修改安装目录。
2. 若生产者补充声明，验证同请求不同输出、62→65 无关文件、真实依赖/参数变化、复用/刷新、空集/NULL/0/大整数及事件重建。
3. 后续另行安装和重启，再执行真实业务 Run。升级、生产者精确契约、真实 Run 和用户验收分阶段记录。

可运行的中性示例位于 `packages/agentloop/examples/observation-producer/`；测试位于 `packages/agentloop/tests/context-observation-identity.test.ts`。示例与内核都不含采购或 SQL 业务特判。

最终验证使用临时 TypeScript paths 和 Node loader 指向新内核 dist，在 `/tmp` 隔离目录执行已有消费测试：Data Agent 类型检查通过，关键路径 38/40 通过；2 个 Skill/Python worker fixture 的失败在任务开始的内核上也复现。JSON 读取、结果复用、饼图复用、产物交接/打包、Runtime 能力及两阶段 Host/context 路径已纳入选择。此验证没有安装新包，也没有运行真实业务数据库或模型。

后续接入时，应用启动代码无需新增身份治理逻辑。要获得查询请求/缓存来源的精确归并，由现有数据 Skill 的生产者补齐上述声明并重新打包；随后单独安排内核/Skill 安装、重启和真实 Run 验证。

本轮源码及最新验证见 [内核统一治理说明](kernel-context-observation-identity-20261204.md) 和 `packages/agentloop/verification/identity-unification-20261204/`。
