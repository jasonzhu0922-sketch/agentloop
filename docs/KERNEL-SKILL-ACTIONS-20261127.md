# 通用 Skill 动作执行：实现与验证

日期：2026-11-27。任务依据：data-agent 的 `docs/agentloop-skill-action-handoff-20261127.md`；本次用户要求优先：遵循顶层范式，不做兼容、旁路或应用定制。

## 恢复的契约

模型选择当前已授权 Skill 的动作并提交领域参数；内核从已核验包读取确定性映射，在现有执行链提交一次 Action/Result。任务判断仍由模型、Skill 和正式评估负责，manifest 不增加权限，也不成为新的任务状态。

第一处协议损失在 manifest → 可调用工具之间。原 `SkillExecutionAction.inputs` 只提供文字说明；`load_skill` 展示 command/script/args 后，模型仍需重写它们。因此源包已有正确入口时，模型仍能漏 command。原问题 Run 的摘要与工具归档是已安装依赖的证据，不用来推定当前源码；没有连接业务数据库。

## 实现落点

- `skills/skill-execution-manifest.ts`：唯一 v2 声明；显式 typed schema/serialization、effect/replayPolicy、可选固定 timeout；校验重复身份、非法占位、未知字段、schema、参数映射与可选位置参数，并冻结解析结果。v1 返回迁移错误，无兼容解析。
- `tools/skill-action-tools.ts`：按当前步骤创建逐动作 RuntimeTool。绑定包 hash、执行根和 actor/Run/Plan/Step；未绑定动作在模型目录中也不可见。执行前再次核对包完整性，禁止覆盖命令、目录、环境和来源。包不获得比底层命令更宽的 effect/replay 语义。
- `tools/tool-registry.ts`：新增通用执行委托及 Grant 可见性约束，保留原权限检查、HIL 决策约束、Host plugin 与 preflight。策略分别检查调用接口和规范底层操作；HIL 参数按 manifest 模板判断，不再按 `.py` 或 `--action` 猜入口。
- `runtime/run-service.ts`：只从正式步骤的 Skill 集合装配动作，前提仍是原命令工具已授权。沿原 registry、模型调用、调度和 Action tracker 执行，无额外模型判定轮。
- `runtime/agent-loop.ts`、`committed-decision-records.ts`、`recovery-transcript.ts`：模型调用名保留在原 Provider/checkpoint；正式工具事件与执行证据记录底层操作及 `invokedToolName`。原成果/计算/workflow 消费者继续识别同一执行事实，恢复不生成第二次执行。
- `computer/computer-executor.ts`：argv 与 evidenceInput 的 `@workspace/...` 引用指向同一文件，沿用 containment/symlink 和执行前后 hash。原命令在超时/取消后丢输出的问题一起在共享执行边界修复：保存失败回执、输出和变更，启动前取消明确 not_started，启动后外部效果保守未知。
- `runtime/tool-operation-outcome.ts`：timedOut/cancelled 即使 exitCode=0 也为失败，不发成功计算/workflow 证据。Host 断连保留 unknown，不自动重放。
- `runtime/command-result-projection.ts`：复现并修正大 Skill workflow 回执的 JSON Pointer；投影保留动作身份，原 Result 不变。

逐动作工具比统一动作联合 schema 更贴合现有 RuntimeTool 装配；仅注入本步骤绑定的包。工具名稳定、完整身份可查、碰撞明确拒绝。两个包的同名动作、同一包等价 argv 的不同动作均已覆盖：后者由可信动作身份精确绑定，原命令若身份歧义则在启动前拒绝。

本次没有增加业务结果提炼器、SQL 组合器或 Skill/应用专用判断。ResultRef/read_result/contextComposition 和 literal capability-reference 约束继续使用原机制；除已复现的 workflow pointer 外，没有扩展 P1 协议或提示词层。没有用任意 JSON 键名推断“摘要”或领域 rejected 状态。

bundled PPTX 的 execution manifest 同步迁移到 v2，脚本不变。应用业务目录及其 manifest 未修改。

## 验证记录

最终构建 `npm run build:kernel` 通过，TypeScript 编译和声明输出通过；`git diff --check` 通过。

| 范围 | 最终结果 | 说明 |
| --- | --- | --- |
| 本任务相关筛选回归 | 229 通过，0 失败 | 包含动作、RunService、原命令、策略、Result、HIL、恢复和现有决策依据；明确排除了下述已知外部/基线失败及需外层权限的 sandbox 单项 |
| 新动作文件 | 13 个测试组通过 | 最终完整 kernel 套件包含全部组，含 macOS sandbox |
| 完整 kernel 套件 | 818 总计：813 通过、3 失败、2 跳过 | 不是全绿；失败如下 |
| 完整 unit 套件 | 368 总计：367 通过、1 失败 | 不是全绿；失败如下 |
| 独立安装 | 离线安装 50 个包，smoke 通过 | 全新临时目录，禁用安装脚本；只从安装后的导出 API 运行 typed action |
| 包一致性 | 402 个 dist 文件逐字节一致 | tgz 内容与本次构建目录逐一核对 |

kernel 的一个失败是 `failure-report` 的 no_progress 错误码预期差异：实际 STEP_NOT_COMPLETED，预期 RUN_LIMIT_EXCEEDED。unit 的一个失败是 TiDB profile migration 旧断言：实际 SHOW CREATE TABLE，预期 information_schema.CHECK_CONSTRAINTS。二者均在 HEAD 的临时源码快照复现，并保存基线日志，未在本任务修改。

kernel 另两个失败使用应用真实 data-analysis v1 包做规划 fixture。v2 明确拒绝它们是本次协议切换带来的迁移阻塞；应用所有者尚未迁移，不应宣称消费应用可直接无改动安装。另一个非默认 catalog 测试也依赖该 v1 包，保留原验收断言，没有改成跳过 manifest 校验。

非默认 `computer-tools` 广泛回归中的三个旧失败（missing append target、visible directory 越界拒绝、aggregate table 预期）在 HEAD 快照同样复现。一个完整 catalog 测试还引用已不存在的 `apps/agentloop-app/custom-skills`。这些排除项均未静默修复或取消原断言。

外层执行沙箱不允许嵌套 macOS sandbox-exec/部分 localhost 测试；因此完整最终套件在已批准的外层权限下运行，OS sandbox 动作实际成功且 Host runner 调用数为零。受限环境初次出现的 Node 26 原生崩溃没有在最终外层权限运行中复现，不作为最终通过项目之外的额外验证结论。

最终 kernel 覆盖原有 Redis 事件/SQL 投影 fixture，以及 SQLite 流式并发、重启、HIL、Action fencing、过期 worker、stale commit 与持久化 Result。没有启动共享服务或真实业务查询；这不等于真实 Redis 集群、所有 Provider 或生产多用户验收。

未跑真实模型成本对照，不宣称原 825 事件 Run 提速；字符变化、工具成功或 Run completed 也不作为业务计算正确性的证明。

## 安装包与构建身份

目录：`outputs/skill-actions-20261127/`。

- `zhujun-agentloop-0.1.0.tgz`：可独立安装的内核包。
- `SHA256SUMS`：包 SHA-256。
- `build-state.json`：源 HEAD、dirty 状态、所有 kernel src 文件 hash、源码树 hash 和 402 个已核对 dist 文件。
- `installed-package-smoke.mjs/.json`：独立安装通用调用样例与结果。
- `kernel-suite.log`、`unit-suite.log`、`related-regressions.log`、`baseline-*.log`、`offline-install.log`：验证原始记录。

包 SHA-256：`087f5c7ea39f41acf6c931ec341cbd2863c564c0263a6f5e25bbe8c17fcbccff`。

源 HEAD：`1f00fc44020b83f549ad324875f0e2ad83504ab2`。构建基于当前 dirty 工作区，其中包括任务开始前已存在的 assessor、decision working set 和 storage 等未提交改动；不是纯 HEAD 或独立已提交发布。原有改动及无关未跟踪文件均保留。没有提交、推送、发布、替应用换包或重启共享服务。

接入和迁移细节见 [Skill 动作接口说明](SKILL-EXECUTION-MANIFEST-AUTHORING-GUIDE.md)。data-agent 继续拥有 SharedPython transport、产品授权与装配；Skill 继续拥有参数结构、查询组合、来源口径和业务证据。
