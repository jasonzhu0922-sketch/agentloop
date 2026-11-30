# 文件交付计划准入的职责调整

日期：2026-11-28（Asia/Shanghai）。状态：源码调整、构建及受控回归完成；未发布、安装或执行真实模型验收。

## 本轮约定

只调整计划准入自动追加验收义务的问题。统一证据入口保持原样：当前文件仍通过既有 `verify_artifact_acceptance` 入口取得可定位回执；当前路径、版本、SHA-256、文件集合、Result 引用及终态提交约束保留。未迁移专业校验实现、改变 Provider、开放其他验收证据入口或更改回执协议。

顶层原则：用户原文和 canonical targets 规定交付目标；任务或 Skill 工作流明确声明专业检查；Runtime 记录证据并推进版本及完成状态。安装了某个检查工具不能自动成为新增的成功条件。

## 链路变化

| 边界 | 本轮调整 | 保留的约束 |
| --- | --- | --- |
| Planner 提示及计划规范化 | 普通文件只补 `artifact_path`、`artifact_non_empty`；删除 `requiredWhenAvailable` 及默认验收、可打开性、格式检查、交付回执成功条件 | 原始目标中的格式、内容、数量；明确声明的 evidenceContract 和成功条件 |
| Admission | 与 Planner 共用 `artifact-delivery-contract.ts` 的最小物理证据规则；取消再次注入验收和可打开性 | 能力、依赖、目标归属、证据生产者及文件存在性；既有统一验收入口仍绑定 |
| 执行提示 | 不再将验收、可打开性、格式检查作为所有文件步骤的默认收尾要求 | 当前任务契约或 Skill 明确要求的检查；统一入口仍可执行并记录实际观察 |
| 执行收敛及评估选择 | 不再从“绑定了验收工具”推导验收义务或评估模式，改用声明的证据契约 | 原始任务语义评估及明确验收要求 |
| 候选、版本及终态提交 | 未改变证据协议及状态提交实现 | 当前版本回执、文件身份、多文件覆盖、已发布 Assessment 和新契约下最终实际字节核对 |

这里取消的是自动增加的检查条件，不是用户要求的格式。用户要 HTML，仍由 canonical target 的 `format=html`、当前文件绑定和原始请求的结果评估共同约束；写出任意非空文件不能替代所请求的结果。

统一证据入口仍使用现有验收工具。其内部格式检查、聚合 verdict 和失败如何影响当前文件回执，是保留的原有机制；本轮不宣称已经把全部专业校验迁出 Runtime，也不把 failed/skipped 伪造成 passed。

## 明确检查、恢复和历史

- 已声明的检查不被删减，也不因为去掉默认注入而放宽。明确阻塞的检查缺少能力或回执，仍不能通过。
- 恢复保留已有目标要求、checksRequired 和版本约束；本轮不清洗历史计划，不重写持久化回执，不迁移历史 Runs。
- 新评估契约开关仍默认关闭；开启时仍需要既有统一证据能力，未引入无校验器的替代验收入口。
- 第二项的工具名、回执 schema、能力引用、精确版本绑定和证据查找机制均未修改。

## 回归证据

新增 `tests/artifact-admission-boundary.test.ts`，6 项测试覆盖：

- 验收工具有无不会改变普通文件的成功条件；自定义 Planner 和 ModelPlanner 使用同一物理证据下限。
- canonical 格式和原始请求语义继续保留；声明的验收条件保持 checks、blocking 和证据生产者绑定。
- 新旧评估路径下完整 Run 均完成，统一入口只生成一次当前文件回执，交付引用与实际文件 SHA-256、版本及 tool call 一致。

其他针对性回归覆盖强检不可豁免、缺证据、错目标、旧版本、文件修改/删除、多文件、恢复、反馈修改、语义不满足及最终交付。日志在 `.workspace/artifact-admission-20261128/`。

| 验证 | 结果 |
| --- | --- |
| Kernel 最终构建 | 通过，`build-final.log` |
| 18 个相关测试文件 | 252/252，`focused-final.log` |
| 执行上下文专项 | 20/20，`execution-context-final.log`，覆盖最后的提示词一致性调整 |
| unit 全量 | 477 项：476 通过、1 失败；TiDB migration fixture 期待 CHECK_CONSTRAINTS，实际为 SHOW CREATE TABLE |
| kernel 全量 | 870 项：865 通过、5 失败；1 个 no_progress 错误码断言，3 个依赖端口的测试文件在沙箱内异常，1 个系统 sandbox-exec 被拒绝 |
| Local Runtime 全量 | 128 项：122 通过、5 失败、1 跳过；失败为监听端口或 sandbox-exec 受限；真实浏览器分支跳过 |
| 最终 LocalFactory 契约专项 | 1 通过、1 跳过，`local-evaluation-final.log`；浏览器不可用路径及持久化通过 |

另一次 271 项扩展回归遇到 work-product-replay 的 2 个空响应旧断言。隔离比较副本恢复本轮前的 Planner/Admission/operation profile 和 RunService 三处行为后，TiDB、no_progress 及这两个 replay 断言仍以同样原因失败（`baseline-failures.log`）。该比较保留工作区其他未提交修改，不是干净 Git HEAD 基线。未修改这些无关失败以获得全绿。

构建与 LocalFactory 专项首次并行执行时，专项碰到 dist 正在重建的模块缺失；待构建完成后串行重跑通过，最终记录采用重跑结果。受控模型测试证明状态链路，不证明真实模型能完成所有专业质量判断。
