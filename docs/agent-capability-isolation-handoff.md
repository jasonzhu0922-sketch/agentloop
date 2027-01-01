# AgentLoop 新任务交接 · 同一 Runtime 内按 Agent 绑定 MCP 和 Skill

## 任务与起点

请直接实施、测试并分批本地提交。目标是同一个 Runtime 同时托管多个 Agent 时，每个实例只发现、展示和使用自己获准使用的 MCP 操作及 Skill。变更或撤销 A 的授权不能改变 B 的有效能力。适用于所有受信模块，不能针对 General、Report、Design、Data 分别写分支。

- AgentLoop 功能基线为 `codex/agent-adapter-multi-instance` 的 `d01aac372cb9776875e4c720f13f5bfe3971aa8a`。本交接文件随后的提交只增加本文。新任务在独立工作树的 `codex/agent-capability-isolation` 上开发。先检查目录、分支、基线祖先关系、工作树和 AGENTS.md。若新工作树处于 detached HEAD，确认基线后切到新任务分支。不要从 main 重新起步。
- Data 消费方基线为 `116dd5f558b3259bbced1dde61d810811708e507`，可在 `/Users/zhujun/.codex/worktrees/7a2c/data-agent` 查阅。涉及源码、安装或测试写入时，从该提交另建隔离工作树并读其 AGENTS.md。不要改动原始两个主工作区及上一轮交付工作树，尤其不要覆盖或提交 Data 主工作区的并行改动。
- 先读[架构方案](agent-adapter-runtime-design-20270101.md)中的身份、模块、来源及版本约束，[改造方案](agent-adapter-runtime-migration-20270101.md)的 §3 和 §5，以及[前次验收](verification/agent-adapter/P7-P8.md)。长文件先检索再分段读取。已完成的多实例装配、正式派发及恢复归属直接沿用。
- 本轮限本地隔离开发。可用临时账号、合成数据、模拟模型、受控 HTTP MCP、真实本地执行器和临时存储。不要用私人账套、生产凭据、真实计费模型，不推送、不合并、不发布、不重启常驻服务。最后交付可运行的实模验收入口，未获授权时只运行离线模式。

## 已知事实与待证问题

下列路径中的云端文件相对 `apps/agentloop-multi-runtime/`。先复现风险，不把静态代码观察表述成已发生的跨账号数据泄漏。

| 路径 | 已有行为 | 需要收口 |
| --- | --- | --- |
| `src/router/settings/integration-settings-service.ts` 的 forHost、`src/router/composition/runtime-services.ts` | Router 校验完整部署后按 AgentSettings.mcpServerKeys 与已启用服务取交集 | 服务选择与操作映射不同。明确同一服务下两个 Agent 可获不同操作的契约，复用已有操作标识，不能从 capability 标签反推许可 |
| `src/runtime-host/service/router-integrations.ts`、`src/runtime-host/main.ts` | 内存库已验证，中央配置缺失返回 undefined，显式空返回空数组。缺失或部分旧 Router 路径会读公共 MCP 文件。中央 guard 在 execute 前复核 stamp | 复现共享文件向多个实例暴露相同工具的路径。核对撤权后的下一份请求，既有调用被拒不能证明模型目录已更新 |
| `src/platform/registry.ts`、`src/platform/runtime-factory.ts`、`src/platform/skills/` | 云端受管 Release v2 已核验绑定和包摘要，普通目录仍合并内核、Host 和模块来源。默认 skillNames 为通配符，模块可省略 skillSelection | 区分物理发现、发布选择、当前可见、实际可执行。核对同名、不同来源或包版本、用户私有 Skill、旧包清理及共享目录影响 |
| `packages/agentloop-local-runtime/src/service/local-runtime-factory.ts`、`local-run-admission.ts`、`src/contracts/host.ts` | 本机 MCP 在实例装配前加载，同一批 tools 和能力快照注入不同实例。扩展助手独立创建 SkillService，但来源检查与可见性过滤不等价 | 收窄本机按账号提供的 MCP、Skill 和连接候选。核对 Desktop 切换助手、重开、账号迁移及撤权。固定服务连接 serviceConnectionIds 不能当成 MCP 许可 |
| `src/router/admin/service/agent-capability-service.ts`、`web/admin/`、`apps/agentloop-desktop/` | 管理目录可读取实例已发现工具和 Skill | 展示绑定、加载、有效范围及不可用原因，避免把已发现当成已授权。多部署展示完整身份，不能取同节点第一项 |

## 责任和设计约束

1. 完整实例身份沿用协议 2 的 `(runtimeId, agentId, releaseId, storageDomainId)`。Runtime 管物理安装、网络、执行器与凭据。Agent 管业务能力选择，Release 固定模块、Skill 版本及必要依赖。用户、账户和当前 Run 的 grant、admission 在实际使用时独立核验。不能让模型或浏览器补写可信身份。
2. 按一个正式来源生成各阶段视图。复用 AgentSettings、AgentRelease.skillBindings、AgentModule、RuntimeTool、SkillService 和现有 grant。程序完成确定性筛选和绑定，模型仅在合法范围内做业务选择。公共装配不得新增 Planner、状态账本、平行目录、双读双写、兼容开关或重复提示。先盘点每个新增或变更字段的来源、消费者和失效条件。
3. MCP 服务定义和凭据只管理一次。先限定实例可访问的服务，再装配操作。服务内操作授权以受信服务标识和原生操作标识为准。按需复用既有规则，明确未配置、显式空、全部操作、服务新增操作的含义。共享节点不能因缺配置、404、超时或解析失败回退到整份宿主目录。凭据、动态身份头、会话和缓存不得跨授权边界复用。业务服务和普通 Connector 继续按来源分流。
4. Skill 物理包可共享。逻辑目录由正式选择、来源、版本、摘要、当次授权共同限定，目录存在本身不授予权限。确保发现、读取正文、激活、执行入口和只读根范围一致。版本不符、同实例重名或来源冲突明确拒绝。同名不同包允许在不同实例并存。同步、关闭或清理一个实例不能删除其他实例依赖。Data 的 data-analysis 和私有 Worker 继续受原命令边界保护。
5. 按已声明的必需服务、具体操作及能力核对依赖。缺失必需依赖时准确报告受影响的 Skill 或实例，不影响其他实例。可选依赖缺失仍允许独立能力工作。不得从名称、提示词或某个业务样本猜依赖。
6. 撤权后，下一次模型请求立即收窄或在发送前明确拒绝。已生成的调用仍在执行时复核，不能触达已撤销上游。授权恢复或凭据轮换须重新核验，不能复活旧 grant。保持稳定前缀、工具配对、正式 Action/Result、HIL、技术续跑和未知回执保护。
7. 单助手旧配置、个人 MCP 和已有 Skill 目录先调查再迁移。有唯一归属证据的选择一次性明确化。歧义项列出受影响对象和修正方式，不得擅自授权给所有助手或静默丢失原有功能。涉及持久化时提供预演、幂等、冲突回滚和配套快照恢复说明。同步更新现有生产者、消费方、示例和部署脚本。

## 执行顺序与验收

先写失败反例，记录基线结果，再推进下列改动。每批都留测试命令、提交和未验边界，继续完成剩余批次。

| 批次 | 工作 | 必须观察的证据 |
| --- | --- | --- |
| P0 | 云端与本机统一 Agent 的 MCP 和 Skill 有效范围，去掉隐式全目录继承 | 同 Runtime 上 A、B 各有独占和共享服务，另有未绑定服务。未绑定服务不发生发现或调用。共享服务下 A 只读、B 可导出。不同实例同名工具返回各自标记，同实例冲突拒绝 |
| P0 | 核验 Skill 资产、目录和读取路径 | 内核、宿主、模块和私有来源交叉放置，同名异版本、显式空、包替换、缺失目录、重开和清理均有反例。未授权正文、路径、动作不能进入模型、工具执行或授权工作区 |
| P1 | 在模型请求与执行两个时间点处理动态变化，验证依赖 | 在首次请求后、工具调用前、HIL 等待后、恢复前分别撤销 MCP 操作、Skill、Agent 或账户。核对请求体、调用计数和回执，A 收窄时 B 继续。补测端点变化、密钥轮换、必需操作缺失和依赖恢复 |
| P1 | 真实消费链及历史 | R1 同时运行 General 与 Report，R2 部署同一 Report Release。Desktop 切换助手及账号，测试 Design 无生图服务、Data 授权语义服务与 Connector 并存。保持预约幂等，错绑定拒绝，未知派发不能重放。验证旧单助手升级与旧 Run 原绑定 |
| P2 | 管理端、文档、候选包与实模入口 | 通过真实管理 API 和浏览器验证选择、保存、刷新、实例状态及撤权，区分已配置、已加载和当前授权。实际来源缺证据时标未知。更新文档和升级演练，提供离线可跑的同题实模脚本与成本边界 |

在本地 HTTP 测试端接收 Chat Completions 与 Responses 的最终请求，对交错运行的 A/B 核对 Resolver、Planner、Execution 实际发送的目录、schema、Skill 正文标记和授权变化。仅检验该阶段本应出现的内容。继续核对真实工具来源、上游调用、正式结果、最终文件内容与可下载性。禁止只断言服务对象、配置、健康状态或 completed。日志只保存脱敏标识、范围、摘要和计数，不保存正文、秘密、私有推理或完整 SQL。

## 回归和交付

从根目录运行对应组，并将新增测试接入其 workspace 的常规测试入口。先核对 Node 26 和锁文件。Report 使用隔离 Python 环境，设置 REPORT_MODULE_PYTHON 和 REPORT_EXPORT_TEST_PYTHON。不要将跳过项当通过。

```sh
npm run build
npm run typecheck
npm test --workspace @zhujun/agentloop-agent
npm run test:multi-runtime:contracts
npm run test:local-runtime
npm run test:desktop
node --test apps/agentloop-multi-runtime/tests/{platform-integrations,agent-skill-inventory-http,agent-runtime-factory,builtin-general-management,skill-assets,prompt-prefix-proxy,user-management}.test.ts
```

按影响范围补做内核 context-projection、context-presentation、runtime-executor、模型代理、Report 与 Design、临时 Redis 重开测试。公共包变更后从干净提交重新制包，在隔离 Data 工作树用候选包走 stage、安装、类型检查和业务测试，验证授权、场景、来源与全量导出。未接入真实 DataServices 时如实区分模块可加载与实际可查询。

交付到 `docs/verification/agent-capability-isolation/`。列出架构决定和删掉的重复路径、逐项反例前后结果、兼容迁移、实际发送与回执摘要、应用消费验证、各仓提交和剩余风险。原分支 92 项云端契约、145 项本机、Desktop 264 通过 7 跳过、Data 608 通过仅是历史基线。本轮任何跨实例或跨账号串用、撤权后继续暴露或执行、未知效果重放均阻止验收通过。实模、外部服务和生产发布分别报告。
