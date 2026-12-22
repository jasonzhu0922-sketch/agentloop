# AgentLoop 模块调用图

本图按 2026-12-22 工作树中的当前入口整理。原参考应用目录已退出当前装配。与本次收口相关的反例和实测结果见[实施记录](single-owner-followup-20261222.md)。

## 1. 宿主与任务入口

```mermaid
flowchart TB
  Desktop["Desktop"] --> Local["LocalRuntimeFactory"]
  Multi["Multi Runtime"] --> Factory["platform/runtime-factory"]
  Report["Report 模块与 Skill 声明"] --> Factory
  Local --> Runs["RunService"]
  Factory --> Runs
  Data["data-agent 旧版应用"] -.->|固定 vendor 依赖，候选未适配| Vendor["已安装内核"]
  Resolver["agentloop-resolver-default"] --> Runs
  Planner["agentloop-planner-default"] --> Runs
  Runs --> Decision["首次决定或运行中修订"]
  Decision --> Bind["Runtime 绑定输入、约束和正式目标"]
  Bind --> State[("CanonicalRunState")]
  State --> Work{"当前工作是否已确定"}
  Work -->|是| Admission["Admission"]
  Work -->|需要方法或工作图| Propose["Planner 选择方法或 planDraft/v2"]
  Propose --> Admission
  Admission --> Step["当前 Step 与实时 grant"]
  Step --> Loop["runAgentLoop"]
  Loop --> Tool["ToolRegistry 与执行器"]
  Tool --> Receipt[("Action、Result 和执行回执")]
  Receipt --> Loop
```

| 入口 | 生产者与消费方 |
|---|---|
| [Local](../packages/agentloop-local-runtime/src/service/local-runtime-factory.ts) | Desktop 经 Local Runtime 管理实例。Factory 注入决策模块、执行器、模型和注册工具 |
| [Multi](../apps/agentloop-multi-runtime/src/platform/runtime-factory.ts) | 运行实例按宿主配置装配 RunService。应用可以声明固定工作、工具、专项核验和 Skill |
| [Report](../apps/agentloop-multi-runtime/agents/report-agent/module.mjs) | 应用解释业务输出槽。执行器把实际成员与文件观察配对，通用内核消费回执 |
| [内核](../packages/agentloop/src/runtime/run-service.ts) | RunService 管理当前工作和事务。默认 [Resolver](../packages/agentloop-resolver-default/src/index.ts) 与 [Planner](../packages/agentloop-planner-default/src/index.ts) 通过模块契约接入 |
| [公共入口](../packages/agentloop/src/index.ts) | 外部应用通过发布包消费。模型配置、业务权限、UI 和部署由各宿主拥有 |

## 2. 文件选择、审阅与交付

```mermaid
flowchart TB
  Producer["生产工具或命名动作"] --> Obs["WorkProductContext 按正式回执还原版本"]
  Obs --> Sem["deriveReceiptSelections"]
  Sem -->|完整且唯一| Bound["Runtime 绑定目标、成员和版本"]
  Bound -->|待登记| Register["register_artifacts 核验并存档"]
  Path["仅有路径的导出"] -->|Execution 选择要登记的文件| Register
  Register -->|登记回执| Obs
  Sem -->|多个合法候选| Choice["Execution 在 submit_step_candidate.deliveries 选择"]
  Choice --> Resolve["resolveCandidateDeliveries 解析句柄，保留有效选择"]
  Bound --> Candidate["buildRuntimeDeliveryCandidate"]
  Resolve --> Candidate
  Candidate --> Checks["文件集合、版本、当前授权、来源和应用检查"]
  Checks -->|未通过| Gap["按缺口修正或恢复"]
  Checks -->|可交付且符合审阅条件| Budget["RuntimeActionRepository.reviewBudget"]
  Budget -->|有预算| Reviewer["ModelResultReviewer 只提供建议"]
  Reviewer --> Author["Execution 定稿"]
  Author --> Candidate
  Checks -->|通过且无需再审阅| Commit["recordCanonicalAssessment"]
  Budget -->|无建议或无需再审阅| Commit
  Commit --> StepResult["StepResultCommitter 核验 Plan 版本和发布凭据"]
  StepResult --> Terminal["TerminalCommitter 核验目标和实际登记快照"]
  Terminal --> Download["授权查询及按版本下载"]
```

普通文件的可读性和非空等基础事实来自登记回执。用户、应用或 Skill 指定的专项检查按契约执行。历史绑定工具的记录可读，当前工具目录不再暴露该工具。选定文件不代表内容通过检查，Step Result 与终态发布有各自的正式记录。

## 3. 内核内部关系

`RunService` 组织一次 Run，但具体职责由内核的独立模块承担。应用只在构造时注入数据库、Skill 服务、模型工厂、工作区和扩展 Tool。

```mermaid
flowchart TB
  RunService["RunService"]

  subgraph Kernel["@zhujun/agentloop"]
    Runtime["runtime/\nAgent Loop · Context · Provider\nEvent Hub · Recovery · Terminal Commit"]
    Planning["planning/\nTask Profile · Admission\nScheduler · Assessor"]
    Tools["tools/\nTool Registry · Core Tools\nSource · Skill Loader · Web"]
    Skills["skills/\nDiscovery · Package Inspection\nSkillService · Identity"]
    Storage["storage/\nSqlConnection · Database\nRepositories · SkillStore"]
    Computer["computer/\nCommand / File Executor"]
    Acceptance["acceptance/\nArtifact Acceptance"]
    Batch["batch/\nBatchService"]
  end

  RunService --> Runtime
  Runtime --> Planning
  Runtime --> Tools
  Runtime --> Skills
  Runtime --> Storage
  Tools --> Computer
  Runtime --> Acceptance
  Batch --> RunService

  Model["应用注入的 ModelAdapter\nLlmProviderRegistry"] <-->|模型调用| Runtime
  UserTools["应用注入的业务 Tool"] --> Tools
  SkillRoots["内置 / 应用 / 外部 Skill 目录"] --> Skills
  Sql["SQLite 或注入的 SqlConnection"] --> Storage
```

## 4. 修正与恢复

```mermaid
flowchart LR
  Candidate["候选拒绝"] --> Basis["候选缺口及已拒绝依据"]
  Basis -->|局部可补| Exec["Execution 修正"]
  Exec -->|确需变更| Transition["工作变更"]
  Basis -->|越出当前工作或停滞| Recovery["Recovery 重建剩余工作"]
  Transition --> Progress["requireNewRevisionBasis"]
  Recovery --> Progress
  Progress -->|相同图且无进展| Reject["记录拒绝依据，停止重复修订"]
  Reject --> History[("Run 事件")]
  History --> Basis
  History --> Progress
  Progress -->|新工作或实质证据| Commit["commitPlanRevision"]
  Amend["已绑定的用户修订"] --> Commit
  Commit --> Transfer["同一事务转移退役 Step 的开放 Gap，继承修正次数"]
  Transfer --> New["当前 Plan、正式授权及 Result 承接"]
  New --> Exec
  Recovery -->|必须由用户决定| HIL["正式 HIL 请求"]
  HIL -->|回答已提交| New
```

[进展判据](../packages/agentloop/src/runtime/plan-revision-progress.ts)只决定能否再提交相同修订。当前 grant、Skill 版本、Plan 版本与 Result 读取资格仍在使用边界核验。候选、工具失败、修订提案和正式停止保留各自的诊断。历史事件恢复不重放生产动作。

## 5. 模型请求

Resolver、Planner、Execution、审阅和 Recovery 分别选取当前正式事实。统一上下文维护来源和精度，Runtime 布局负责稳定前缀与动态内容，模型适配器负责编码。请求发送、收到响应、Action 提交和最终交付分别记录。详见[五阶段清单](single-owner-followup-20261222.md#五阶段发送清单)。
