# AgentLoop / data-agent 执行自主恢复 Handoff

**后续状态更新**：用户随后已授权本机测试安装；data-agent 原项目已安装本候选并重启至 http://127.0.0.1:8810。原项目类型检查及 17 项回归通过，标准隔离执行器和首页已就绪。下文“未安装/未重启”描述原交接时点，当前安装证据及回退备份见 [本机安装记录](../../data-agent/docs/verification/execution-owned-recovery-local-install-20261231.md)。仍未替用户进行业务实模或发布生产。

本文件交接本轮已经实施的代码、候选包和验证证据，供后续任务直接继续。方案阶段已经结束；不要从头重新制定相同方案，也不要把本轮离线验证当作真实模型或生产验收。

## 1. 当前结论与授权边界

本轮已完成 W0–W6 的本地实施、公共接口迁移和隔离候选验证。Execution 在当前有效工作与授权内消费正式 Action/Result，自主修正参数、关联前提、操作和候选。独立 Recovery Planner 的业务接管已退役，工作变化使用现有 `request_work_transition` 和 Planner v2。Runtime 继续拥有技术中断续跑、调度、版本、授权、HIL、预算、回执与正式交付核验。

- 两个仓库的本轮改动均未提交、未推送。
- 候选只安装在 `/tmp/data-agent-execution-owned-recovery`。原 data-agent 的安装包、vendor、锁文件和运行服务未被本轮替换。
- 未调用付费外部模型，未用私有业务数据做实模对照，未重启应用、变更运行服务、执行生产迁移或发布。
- W7 的 A/B/C/D 实模、真实业务验收、真实浏览器/账户、多机故障以及生产升级/回退演练未完成；依赖适用授权和环境。
- 历史 Run `aa7f1bbe` 未重跑，仍保留失败状态。本机采购语义迁移先前已应用并独立读回，本轮没有重放，后续也不要将其作为待执行迁移。

## 2. 先读这些材料

按顺序阅读两个仓库各自的 `AGENTS.md`，然后阅读：

1. [执行与自主恢复方案](execution-owned-recovery-design.md)。
2. [实施指令 W0–W7](execution-owned-recovery-implementation.md)，实际完成状态以验证记录为准。
3. [AgentLoop 验证与迁移记录](verification/execution-owned-recovery/20261231/README.md)。
4. [data-agent 接入验证](../../data-agent/docs/verification/execution-owned-recovery-20261231.md)。
5. [完整合成 Run 对照](verification/execution-owned-recovery/20261231/synthetic-run-comparison.md)。

历史问题的证据入口是 [aa7f1bbe 上下文取证](verification/data-agent-context-aa7f1bbe-20261231.md) 和 [data-agent 采购语义核验](../../data-agent/docs/verification/procurement-settlement-contract-20261231.md)。这些用于理解首次失真和验证边界，不是向通用内核写入业务特例的依据。

## 3. 工作树和基线：不能直接按 HEAD 判断本轮改动

| 仓库 | 路径 | 当前分支 | 本轮基线 HEAD |
| --- | --- | --- | --- |
| AgentLoop | `/Users/zhujun/coding/agentloop` | `codex/context-compression-engine` | `a652ee7d559aeb6f084e13d78c9b55bab7c5fa17` |
| data-agent | `/Users/zhujun/coding/data-agent` | `main` | `4d5f4c1a1ea5189e779d2960762b6a12cfb3f99d` |

交接时上述 HEAD 未变化，但两仓库都有大量未提交和未跟踪材料。AgentLoop 已有压缩引擎等改动，data-agent 已有领域投影、查询契约和包依赖等改动。它们在本轮开始前就存在；特别是 data-agent 的 `package.json` / `package-lock.json` 虽然相对 HEAD 有差异，本轮没有改写它们。两仓库锁文件与本轮基线的摘要相同。

证据目录内的 `agentloop-baseline.json/.patch`、`data-agent-baseline.json/.patch` 保存本轮开始状态；`task-source-inventory.json` 是本轮源码影响索引，`candidate-source-manifest.json` 是最终候选源码和安装归档的指纹清单。后续先核对实时工作树与这些记录的差异。不要 reset/checkout 覆盖原有工作，不要把全部脏文件一次性当作本轮改动提交。

冻结对照副本曾位于 `/tmp/agentloop-execution-recovery-baseline`，隔离消费方位于 `/tmp/data-agent-execution-owned-recovery`。`/tmp` 不是持久交付，下一任务应先确认是否存在；若需重建，应核对保存的基线和依赖，不能只检出旧 HEAD 就声称复现了本轮基线。

## 4. AgentLoop 已做的工作

### 4.1 执行循环与有界修正

主要入口是 `packages/agentloop/src/runtime/agent-loop.ts`、`execution-failure-guard.ts`、`step-lifecycle.ts` 和 `execution-context-policy.ts`。

- 参数预检拒绝不再在两次后直接把整个工作交给恢复模型；原操作/失败族、Step 和 Run 硬预算仍生效。
- 单项操作隔离反馈给原 Execution，其他合法操作可继续。第六次实际失败后保留既有半开探测机会，第七次无进展失败停止；没有提高阈值。无关成功不解除原操作隔离。
- 重复成功观察沿既有综合机会反馈，不再一律推导业务 fail。相同正式目标、观察和失败消耗沿事件重建，换名、换叶或改 Plan 不重置预算。
- 执行职责在原有权威入口维护：核查未证实前提、利用独立线索、保持有效约束；未写 SQL、采购字段或失败题号特例。

### 4.2 去掉业务恢复接管，保留技术恢复

主要入口是 `runtime/run-service.ts`、`recovery-planning.ts`、`recovery-transcript.ts` 和 `src/index.ts`。

- 已删除 `coordinateRecoveryDecision`、`applyAssessmentRepair`、`applyPlanRevisionRecovery` 等旧业务接管路径，以及独立恢复模型和专用 schema。`runtime/recovery-context.ts` 已删除。
- `ModelRecoveryPlanner`、`RecoveryPlanner`、`RecoveryPlannerFactory` 和 `RunService.recoveryPlannerFactory` 已退役；JavaScript 传入旧选项会明确拒绝，不能靠空工厂或回退恢复旧路径。
- `RecoveryDecision*` 的历史记录类型/Repository 仍服务审计；`recoveryForRun`、`advanceRecovery`、`resumeRecovery` 保留真实技术 checkpoint 语义。保留初始规划事务、租约/fence、Result 交接和 HIL；未知工具提交边界不盲重放。
- 恢复准入在事务内重新检查 Run、恢复状态、Canonical revision 与 Plan version。两个宿主争抢同一 SQLite checkpoint 已验证只有一次准入成功。
- 当前叶停止后，依赖已满足的独立叶仍可完成；依赖失败叶不会执行。其他叶的成功不能覆盖未完成义务，Run 仍如实失败。

### 4.3 目标继承、HIL 与失败说明

- `canonical-run-state.ts` 直接继承已有有效 accepted realization，修正另一目标不重复声明；真实绑定/时间版本失效仍会重开受影响目标。
- `finalPlanOutput` 按正式 publication 身份合并同一正文，避免修正另一目标后重复交付正文。
- 真实工具 HIL 请求创建时，在同一事务将恢复状态写为 `waiting_user`；回答前不能显示可继续。
- 报告/装配/模型故障保留原执行失败原因。报告模型不可用时，只输出正式成功/失败记录计数和已知边界，不将草稿或部分进展提升为完成。

### 4.4 时间解释纠正已迁移，不能误读为遗留缺口

这一项在本轮收尾时已补齐。旧交接中若写“执行中时间纠正尚未等价迁移”，已被当前实现和证据取代。

- Execution 使用现有 `request_work_transition` 的 `report_semantic_conflict`，选择 `pointers: ["/temporalScope"]`；不提交日期、版本或新目标。
- `runtime/input-conflict.ts` 调用原 Resolver 的 `input_conflict`。Resolver 只决定时间解释，Runtime 使用既定 Run 时钟生成边界并绑定版本，再由既有 Planner 重建受影响工作。
- 沿用 Resolver 尝试预算和冲突依据。保留决定不会因换叶反复重审；禁止改图的策略不会开放这条需重建工作的入口。
- 只重开时间失效的已接受目标，历史 claims、真实 Result 和无关完成事实保留。失效时间范围下的草稿产物不自动进入新候选。
- 默认 Resolver 模块版本由 14 升为 **15**。时间选择器使用单项普通数组 schema，已核对 Execution 与 Resolver 的 Chat Completions / Responses × stable/history 最终 SDK 请求体。

## 5. data-agent 已做的工作

本轮对 data-agent 的增量集中在以下六个已有文件，另外新增验证文档。本轮没有把语义探索下沉为内核规则。

| 文件 | 本轮用途 |
| --- | --- |
| `skills/data-analysis/SKILL.md` | 零行只有在总体、字段、筛选依据已确认且执行覆盖完整时才支持空结论；未验证映射的空查只否定本次匹配 |
| `skills/data-analysis/references/recovery-cases.md` | 在既有按需诊断入口补充独立线索、歧义与覆盖边界，不写采购特例 |
| `src/run-recovery.ts` | 正在执行的非 `waiting_user` checkpoint 不显示可继续 |
| `src/agent.ts` | 继续操作对齐技术 checkpoint 职责，使用既有 advance/resume API |
| `tests/planning-recovery-adaptation.test.ts` | 同步恢复状态和按钮语义 |
| `tests/model-stream-retry.test.ts` | 去掉等待恢复模型的旧测试；以真实技术续跑暂停测试并发占用，再由 Execution 发正式 HIL，回答后续原工作 |

既有 `domain_outcome`、`query_observation`、`result_scope`、原请求和完整性事实已覆盖 planned SQL 首次执行及复用链路，因此没有新增 `scope_review` 影子状态、自动选键、自动扩大范围或新的语义迁移。主 Skill 为 1287→1342 字符，全部 Skill 文档为 5345→5524；详见证据目录的 `skill-size.json`。字节/字符不是供应商 token，不能据此宣称费用收益。

data-agent 工作树里其他领域上下文、MCP 契约、过滤器、handoff 和依赖改动需要继续保护，不能因本轮六文件清单而删除它们。完整候选验证包含了本轮开始时已有的工作树改动。

## 6. 最终候选和可核对证据

证据根目录：`/Users/zhujun/coding/agentloop/docs/verification/execution-owned-recovery/20261231/`。

| 候选 | 文件 | SHA-256 |
| --- | --- | --- |
| 内核 | `zhujun-agentloop-0.1.0.tgz` | `3da5cc938b91f40415d53ee19fc3a90ebb73182f4e927ac2cd99bffe17e86554` |
| 默认 Resolver，模块版本 15 | `zhujun-agentloop-resolver-default-0.1.0.tgz` | `be18be89b42e81b2f9f601965e4812ba34b049c4a23a1aff4ccf8fb0c390aaa2` |

`candidate.json` 记录候选身份；`candidate-source-manifest.json` 记录源码 hash，并核对隔离安装包逐文件等于归档。两个包的软件包版本仍为 0.1.0，必须使用 SHA 区分本轮候选，不能只按包版本号判断。目录里的 pre-temporal / first / accepted 等历史包或日志不代表最终候选。

| 检查 | 结果 | 最终证据 |
| --- | --- | --- |
| 全工作区构建 / 类型检查 | 通过 | `build-all-temporal.log`、`build-kernel-temporal-final.log`、`types-temporal-final.log` |
| 内核单元 | 762 通过 | `unit-temporal.log` |
| 内核契约 | 1968 通过、0 失败、2 跳过 | `kernel-temporal-final.log` |
| 时间冲突 / 工作变更 / 产物 / HIL 定向 | 79 通过 | `temporal-conflict-contracts.log` |
| checkpoint / HIL / kernel-drive 定向 | 46 通过 | `hil-waiting-final.log` |
| 默认 Resolver / Planner | 4 / 2 通过 | `resolver-temporal.log`、`planner.log` |
| Local Runtime | 143 通过 | `local-runtime-temporal.log` |
| Multi Runtime | 73 通过 | `multi-runtime-temporal.log`，五组 10+5+2+47+9 |
| Desktop | 262 通过、7 跳过 | `desktop-temporal.log` |
| 隔离 data-agent | 类型检查通过，617/617 通过 | `data-agent-types-temporal.log`、`data-agent-tests-temporal.log` |

定向与完整套件存在重叠，不加总为独立用例数。内核 2 项跳过是 DNS/HTTPS 网络沙箱场景，Desktop 7 项是未配置 `AGENT_BROWSER_TEST_CHROME` 的真实浏览器/账户重连场景；跳过不计通过。源码与候选验证、应用业务实模、原应用安装、服务重启、生产发布是不同事实。

新增/迁移的关键回归入口：

- `packages/agentloop/tests/execution-owned-recovery.test.ts`：合成 R（业务引用）、I（内部身份）、K（独立线索），两个空匹配共享错误前提后沿 K 核实 I；第二分支完整覆盖后才给最早日期；正确空集、隔离后纠正、重复和改名耗尽、独立叶调度、实际 SDK 编码。
- `packages/agentloop/tests/execution-checkpoint.test.ts`：持久化重开、并发、撤权、取消、旧提案拒绝、未知回执与不重采集。
- `packages/agentloop/tests/literal-temporal-replan.test.ts`：时间冲突交回原 Resolver，保留、伪造、过期、撤权、取消、事务回滚、已完成事实继承及 SDK 发送。
- 三份均已登记默认套件。旧恢复模型专属测试的退役原因在 `retired-model-tests.json`；不能通过恢复旧协议来使旧测试重新通过。

完整合成 Run 对照有 9 个配置，每配置脚本模型预定运行 1 次。基线已能通过直接纠正和正确空集，不能将它们宣称为新增收益。操作隔离后纠正在候选中由失败变为原 Step 完成，且不创建独立恢复提案；持续重复和改名均有界失败。正常路径视图字节略增。逐 Run 行为、失败分母、请求数、字节及耗时见 `synthetic-run-comparison.json`；没有供应商 usage、缓存命中或真实模型自主选择能力证据。

## 7. 复验环境与命令

使用仓库支持的 Node 26 及锁定依赖。下一任务若没有改代码，不必无理由重复已通过的全部检查；源码、候选或环境变化后，按实际影响复验。

AgentLoop 定向入口（在 AgentLoop 根目录）：

```sh
node --test --test-isolation=process packages/agentloop/tests/execution-owned-recovery.test.ts packages/agentloop/tests/execution-checkpoint.test.ts packages/agentloop/tests/literal-temporal-replan.test.ts packages/agentloop/tests/work-transition.test.ts
```

全量检查命令见实施指令 W6。变更公共接口时继续验证 Resolver、Planner、Local Runtime、Desktop、Multi Runtime 和隔离 data-agent，不能只跑内核。

隔离 data-agent 的 617 项最终命令：

```sh
cd /tmp/data-agent-execution-owned-recovery
PATH=/Users/zhujun/.pyenv/versions/3.12.8/bin:$PATH DATA_AGENT_PYTHON=/Users/zhujun/.pyenv/versions/3.12.8/bin/python3 npm test
npm run typecheck
```

该 Python 是原应用已配置且依赖完整的解释器。不能只设置 `DATA_AGENT_PYTHON`，因为部分测试直接执行 `python3`，也需要对应 PATH。无需复制原应用 `.env` 或 `.runtime`。未指定解释器的 44 项失败和只指定变量的 18 项失败已保留在 `data-agent-tests-temporal-python-missing.log` / `data-agent-tests-temporal-python-path.log`，最终 617 项全过；它们不是内核业务回归，也不能删除失败记录来美化结果。

## 8. 后续工作建议与发布门槛

1. **先核对版本和审阅增量。** 比较当前源码与候选 manifest，区分本轮恢复改造、原有压缩/领域投影工作和交接后的新改动。重点复核原 Step 内修正、跨叶预算继承、HIL 同事务状态、时间失效范围和旧提案拒绝。后续若改源码，重新打包并记录新 SHA，不能继续用本轮证据冒充新包验证。
2. **整理可提交变更。** 本轮尚未 commit。提交时按实际依赖处理两个仓库及原有并行工作；不能把不完整内核、旧默认 Resolver 和新宿主混成一个“已验证版本”。是否提交、推送、安装和部署按后续任务实际授权执行。
3. **有授权后做 W7 实模对照。** 先固定合成数据、目录、模型、推理配置、预算、授权与每组重复次数，按 A（基线内核/宿主/固定当前语义）、B（候选内核+必需宿主迁移）、C（候选内核/宿主/Skill）、D（只读隔离旧语义快照）控制变量。B 如需功能性宿主改动，要记录混杂因素；旧语义快照缺失则 D 保持未验证，不能回退生效库。
4. **保留反例及完整 Run 成本。** 同时覆盖可恢复错误、正确空集、无进展、授权/覆盖限制、正常简单任务及非问数任务。核对首次空查后的真实动作、独立证据、完整范围、实际远端执行/复用、最终交付和停止原因。供应商 token、费用与缓存必须另取真实 usage，不能拿字符数替代。
5. **有授权后验证实际宿主和上线。** 真实浏览器、账户、后端与多机故障仍待验证。升级前清点活动 Run，技术等待态先在副本验证，旧未提交业务恢复提案明确拒绝，不能无损转换者保留成果后新开 Run。候选内核、默认模块、Runtime 和应用应按已验证依赖整组切换。
6. **回退不能重放未知效果。** 回退前排空候选工作或隔离新写状态；旧服务不得接管不识别的新状态。保留历史 Result、HIL、Action 和回执。不得通过重新启用旧恢复工厂或重复执行原工具“恢复”业务。

## 9. 可直接交给下一任务的指令

> 继续 AgentLoop 与 data-agent 的执行自主恢复后续工作。先读两个仓库的 AGENTS.md 和本 handoff，核对当前工作树、candidate.json、candidate-source-manifest.json 及 verification-summary.json。本轮已完成本地编码与隔离验证，不要从头重做方案，也不要重启独立 Recovery Planner。
>
> Execution 在当前准入范围内自主修正；方法集合变化走 select_methods，结构变化走现有 Planner v2；已采用时间解释的冲突回原 Resolver，这条能力已经实现。技术 checkpoint、Result、授权、版本、HIL、预算、止损及正式交付继续保留。不要增加采购特例、影子状态、固定反思调用或提高预算来绕过问题。
>
> 两仓库均有既存未提交改动，包含压缩引擎、领域上下文和依赖更新。先审阅与记录差异，保护原工作；若改源码，再按影响复验和生成新候选 SHA。原 aa7f1bbe 仍失败且未重跑，既有采购语义迁移不得重放。
>
> 后续重点是核对增量与版本、整理交付，并在取得适用授权后执行 W7 的受控实模和宿主验证。当前任务的历史授权不自动扩展到付费外部模型、私有业务数据实模、原应用安装/重启、运行服务变更、生产迁移或部署。缺少条件时继续能独立完成的工作，明确报告剩余边界，不宣称生产生效或全面验收。
