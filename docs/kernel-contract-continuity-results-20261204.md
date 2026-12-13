# 通用内核契约连续性优化实施记录

日期：2026-12-04。方案来源：`/Users/zhujun/coding/data-agent/docs/kernel-contract-continuity-optimization-plan-20261204.md`。

本轮在 AgentLoop 内核实施调用身份、恢复条件、时间解释、读取覆盖与失败反馈的连续性修复。所有规则围绕 Runtime 的身份、权限、来源、版本和状态转换；没有加入 SQL、表名、业务指标、问数场景或模型名称判断。应用和 Skill 继续解释领域口径。

源码基准为 `main` / `cb42306604573c1ac695bcc101d024e3340ba15e`，包含本轮未提交修改。没有提交、推送、安装消费包、重启应用或发布。初始无关未跟踪文件保留。构建包及 SHA 见 `outputs/contract-continuity-20261204/manifest.json`。

## 1. 首个错误边界与修复

| 边界 | 原问题 | 当前契约 |
|---|---|---|
| named Skill → 执行器 → 历史读取 | `readHistoryAuthorized` 在 early/pending 分支都以名称相等配对，已完成调用读成无回执 | 模型调用名与执行器名分开；使用 Runtime 持久化的 `invokedToolName`。旧映射缺失时，只允许精确 Result 的 canonical producer 恢复关联；不从结果正文猜别名 |
| 恢复 → 既有条件 | 模型重填条件，可能改变原 basis、blocking、verification 或来源 | `retainedCriterionRefs` 引用原步骤和条件，Runtime 复制完整定义；同 ID 的明确语义变化须有 `criterionChanges`，仍经准入和独立评估 |
| 恢复基准/并发 | 条件引用缺少明确计划基准 | 引用式修复要求 `basePlanVersion`；解析、共享展开、提交阶段校验版本。完成步骤的重评许可还必须基于持久化 canonical state 和有效范围修正重新推导，单独传入步骤列表不能豁免。旧完整提案允许省略该字段，但提交仍受当前计划和 canonical revision 的事务围栏约束 |
| 时间解释 → 各阶段 | 已计算范围被当作不能纠正的服务端要求；缺自然年/季度表达 | 保留不变 Run 时钟；增加自然年、季度、滚动一年表达及解释来源/版本，resolver 和恢复使用同一时间 schema。由恢复计划提出范围修正，独立评估后与计划/canonical state 原子采用 |
| 范围改变 → 旧验收 | 旧区间下已批准的结果可能被直接当作新范围的交付 | 实际区间改变时重新打开目标；保留旧 claims 和 Results，只允许重新评估受影响的完成步骤。仅改表达而区间相同，不使旧验收失效 |
| JSON 窗口 → 当前上下文 | 末页 `nextOffset=null` 与全源 `complete=false` 容易混淆 | 新增派生 `readState`，明确值完整性、itemRange、hasMore 和源覆盖；按已验证观察、相同源版本和权限身份合并范围，并按叶和计划版本隔离 |
| 重复观察 → 覆盖视图 | 初版覆盖视图线性积累重复调用 ID | 按既有观察签名合并同一窗口的引用，保留最新精确来源；不增加重复计数来制造进展 |
| 解释纠错 → 工作集 | 模型修正自己对已有事实的解释也被要求新增观察 | 允许有明确引用和已呈现 revision 的 inference/decision 修正；其权限仍为 model，只退休该模型项，不关闭 canonical gap、不伪造外部观察 |
| 恢复失败 → 用户报告 | 旧 candidate 反馈可能覆盖最后实际技术失败 | 报告使用最后持久化失败边界、序号、代码和消息，保留已获取事实；不把旧过程草稿视作最终解释 |
| resolver 拒绝 → 重试传输 | 不可执行的原始参数被重放到供应商原生 function 协议 | resolver 从不执行操作；被拒候选作为带 `operationExecuted=false` 的 Runtime 诊断数据发送，保留原值及类型/长度/摘要，不构造非法原生工具调用 |

相同候选和相同拒绝、且没有变化依据时，现有恢复协调器会报告明确的无进展技术失败，不重复耗尽下一次相同提案，也不会据此生成业务 HIL。独立评估、权限、Result handoff 和未知副作用的 replayPolicy 没有降低。

## 2. 状态归属和接口

- 用户原话、约束和用户修订仍由 canonical intent 保存。时间解释修订不修改用户原话，也不冒充用户确认。
- Run 参考时刻和时区依据保留在 `intent.runtimeClock`；纠错、恢复、重启不使用当前日期重算旧范围。
- 时间计算是可修正的解释：`interpretationVersion`、`provenance.authority=derived_interpretation`、原始 specification、corrections 中的原范围/理由/依据/是否改变区间。
- 已准入条件由持久化 Plan 拥有。模型可以引用其完整定义，或显式提出变化；不能在技术修复时无声重填来源。
- 调用/执行回执/Result 由 Action 与事件拥有；producer_exchange 新增 `execution`，提供真实执行器及实际参数的事件来源。
- 读取状态和覆盖是现有事件的派生视图，不新增事实库、不授权新来源，也不自动验收答案。

引用式一般恢复示意：

```json
{
  "basePlanVersion": 2,
  "retainedStepIds": ["accepted-source"],
  "stepReplacements": [{"stepId": "old-leaf", "replacementStepId": "new-leaf"}],
  "steps": [{
    "id": "new-leaf",
    "objective": "Use the established evidence with a different execution strategy",
    "dependencies": ["accepted-source"],
    "skillIds": [],
    "requiredCapabilities": ["conversation_delivery"],
    "targetIds": ["answer"],
    "retainedCriterionRefs": [{"stepId": "old-leaf", "criterionId": "result-provenance"}],
    "successCriteria": []
  }]
}
```

有意修改同一条件时，新定义放在 `successCriteria`，并声明 `criterionChanges:[{stepId,criterionId,rationale,targetIds}]`。不得同时引用保留并重填同一条件。引用不能改变 target ownership 或跨叶结果权限。

旧完整计划入口保留：未重填的同 ID 字段继承已准入定义；明确不同的字段不能被静默忽略。完整提案的新增和省略对独立评估保持可见；旧条件不是永久正确，允许解释合理的新策略、多步骤、多叶替换以及经评估的条件修正。

时间修正使用既有 `planRevision.temporalScopeRevision`：

```json
{
  "expectedVersion": 1,
  "scope": {
    "expression": "current review period",
    "basis": "runtime_clock",
    "alignment": "calendar_year",
    "startPeriodOffset": 0,
    "endAtReferenceInstant": true
  },
  "reason": "The authorized calendar definition uses a natural year",
  "evidenceRefs": []
}
```

该例仅说明机制。领域日历的依据仍由授权上下文或 Skill 提供；Runtime 不识别具体业务。新 alignment 的语义：自然年/季度用 period offsets，滚动一年用本地日历周年至固定参考时刻；闰日夹到对应月末，DST 缺失时刻向前平移、重复时刻取较早一次。原有日/月偏移、elapsed seconds 和显式日期入口保留。

## 3. 兼容影响与实际调用方

| 消费契约 | 调用方 | 兼容措施 |
|---|---|---|
| 公共 Plan 类型及恢复模型 schema | Runtime、Local Runtime、Desktop、Multi Runtime、data-agent | 可选字段新增；引用式新入口必须带版本。自定义完整提案如修改同 ID 条件，需声明变更，而非继续重新生成来源 |
| 工具名称/参数 | named Skill、普通命令、宿主 commandRunner | 工具不重命名；模型参数和执行器参数各自保存；只信任 Runtime 写入的映射和 canonical producer |
| JSON 工具回执/上下文 | Web/Desktop 展示、Skill、读取/压缩/恢复 | `complete`、`sourceComplete` 不改义；新增 `readState` / `jsonReadCoverage`。sourcePointer/resultPointer、可直接复制的 continuation 保持分离 |
| 观察身份 | 文件读取、当前证据和重建 | 文件读取 implementationVersion 升为 file-read/v2，以区分增加派生回执的实现；旧事件原签名仍按原内容验证，不回填或重写 |
| canonical 持久化 | 活动 Run、恢复、历史读取 | 新字段可缺省，旧时间解释视作版本 1；旧记录读取不补做日期计算、不追认用户确认。无需数据库 DDL |
| 目标验收 | Assessment、Result/产物交付 | 时间范围变化才使目标重新待评估；历史 claims/Result/文件不删除。新的范围不能借旧声明直接变成已交付 |
| 事件与失败 | Runtime 事件、Desktop/Multi Runtime 只读投影 | 新增字段及当前失败边界；不改变 Run completed/failed 的意义，不把局部成功自动变成正式交付 |

检索确认 data-agent、Desktop 和 Local Runtime 没有实现自己的 `recoveryPlannerFactory`；Multi Runtime 的计划评估列表为透传结构。外部未知自定义 RecoveryPlanner 仍需按以上条件修改规则检查。

## 4. 验证证据

日志目录：`packages/agentloop/verification/contract-continuity-20261204/`。所有新回归均放入正常测试文件；`contract-continuity.test.ts` 已加入 kernel 正式清单。

| 实际执行 | 结果 / 日志 |
|---|---|
| `npm run build` | 整仓构建通过；`monorepo-build-final.log` |
| `npm run typecheck` | 工作区类型检查通过；`consumer-typecheck-final.log` |
| 新内核包 + data-agent 临时源码副本 `tsc --noEmit` | 通过；`data-agent-typecheck-final.log` |
| 五个契约相关测试文件组合 | 61/61 通过；`release-focused.log` |
| 实际 named Skill 包装器→command→Action/Result→事件存储→重开 SQLite→公开授权历史读取 | 提前完成与普通顺序均通过；覆盖真实执行参数和来源、越权用户/步骤拒绝 |
| 原始保存事件的只读关联回放 | 未修改基线缺 outcome；本轮可定位 seq 186 的完成回执及 seq 187 的 assistant checkpoint；`replay-baseline.json` / `replay-current.json`。固定授权 anchor，仅证明关联，不宣称生产授权或整题正确 |
| Local Runtime + Desktop 测试 | 355 项中 354 通过，1 项失败；`consumer-tests-network.log`。失败为 standalone 测试预期额外 assessment 调用；未修改基线同断言复现，见 `baseline-local-runtime.log` |
| Multi Runtime 合约 | 首组 11 条通过；其余两个测试文件在本地网络权限下 7/7 通过；`multi-runtime-contracts.log`、`multi-runtime-network.log` |
| data-agent 六个消费测试文件，使用实际最终 tarball | 23/23 通过；`data-agent-release-package-tests.log`。同一临时副本切换回已安装旧包也为 23/23，见 `data-agent-installed-baseline.log` |
| 重复观察有界性 | 100/160 次读取：旧完整历史 326302/546707 字符，当前有效上下文 13531/13532 字符；`coverage-bounded-regression.log`。这是固定夹具上下文指标，不是生产端到端性能结论 |
| 模型/供应商实际请求探测 | 已配置 deepseek-v4-flash：5 类中性夹具×3 次，15/15；593–1239ms/次；`model-probes.json`。含合成无效 resolver 提案的真实出站消息摘要。不是完整 Run/Skill 或业务验收 |

消费方测试固定 `DATA_AGENT_PYTHON=/Users/zhujun/.pyenv/versions/3.12.8/bin/python3`，与可用依赖环境一致。临时目录直接使用的默认 Python 3.14 缺少 pymysql，曾造成三项失败；已通过实际 interpreter/module 检查和 worker 异常补证定位，未修改消费方源码来绕过。原项目 node_modules、配置和服务均未写入。

完整内核套件不是全绿。最终按相同 `--test-concurrency=2` 执行所有文件：未修改 HEAD 1949 项，1844 通过、97 失败、8 跳过；本轮 1961 项，1858 通过、95 失败、8 跳过。失败名称对照没有新增项，见 `suite-comparison-controlled.json`，原始日志为 `baseline-full-controlled.log` / `current-full-controlled.log`。

默认高并发全量执行曾出现 `computer command execution uses an enforced timeout...` 失败：100ms 内子进程尚未输出便超时。隔离复测和相同受控并发全量均通过；`timeout-isolated-current.log` 保留单独复测，ComputerExecutor 的基线/本轮编译文件 SHA 完全相同。没有提高超时、删除测试或修改执行逻辑。基线另有两项依赖临时归档缺少应用自定义 Skill 目录的失败，不记作本轮修复收益。95 项共同失败仍未解决，不能把本轮全量称为通过。

曾有一轮自动审批服务 503 导致网络权限测试没有执行；后来正常审批恢复，所需本地传输及全量测试已执行，不再作为未验证项。

## 5. 仍未证明的边界

1. 原“非法 resolver 参数后供应商 400”的生产第二次请求体仍不存在，不能宣称已经证明原始 400 的唯一原因。本轮证明了新的诊断表示不会把不可执行参数放入原生函数协议，并在一个实际供应商验证被接受。
2. Qwen 未在当前可用模型配置中提供；未运行 Qwen × DeepSeek 的完整 Run/Skill 五类任务三次重复矩阵。15 次探测是通用解释和传输验证，不替代该矩阵。
3. 未使用生产数据，不评价任何业务答案、领域口径或业务 SQL 的正确性；未证明生产总体时延、模型轮数或失败长尾降低。
4. Desktop 测试和构建通过不等于安装后交互验收；未打开或重启正在运行的 Desktop/Runtime，也未验证其他未知下游应用。
5. 全量既有失败和并发启动时序失败仍存在。不能将这批修复表述为整体内核或应用全量验收通过。

## 6. 包与接入

交付目录：`outputs/contract-continuity-20261204/`，包含本地 tarball、`SHA256SUMS`、完整来源 `manifest.json` 及源码文件摘要 `source-manifest.json`。后者覆盖包的 src、package.json 和 tsconfig，包含本轮未提交生产源码；测试和说明可在当前工作区审阅。

最终 tarball SHA-256：`c5bbb87faa2ed374c18229c23d52af59edf7190d4f51504a8a5ee1d56c5f716e`。基准 HEAD 和已安装旧消费包各有 24 个包内文件新增或改变，具体清单在 manifest。没有改包版本号，没有发布到 registry。

data-agent 接入步骤和生产验收边界单列于 `outputs/contract-continuity-20261204/README.md`。安装、重启、真实模型业务回归和生产启用仍需独立执行。
