# Data Agent 规划与恢复协议适配方案

2026-12-06。供 Data Agent 实施使用。内核源码、构建及验证见[实现记录](kernel-planning-recovery-implementation-results-20261206.md)。本轮未修改 Data Agent 源码、vendor 包或运行进程。

## 1. 适配边界

内核的新边界是：应用声明领域绑定和执行约束，模型决定工作策略，编译器生成执行计划，Runtime 准入、交接、执行和评估。固定问数继续采用确定性 Planner，不增加模型规划调用；多 Skill 路径继续使用 ModelPlanner。

当前公共执行格式仍是 `PlanProposal` / `ExecutionPlan`，旧固定 Planner 可继续运行。新模型草案为 `agentloop.planDraft/v1`，默认由 ModelPlanner 使用，确定性规划器通过 `compilePlanDraft(draft, task)` 使用同一编译入口。编译成功不等于计划获准，也不代表查询或交付成功。

Data Agent 的 SQL、语义来源、指标、字段关系、期间绑定、query_plan/query_spec 和 SQLGlot 仍由应用及 data-analysis Skill/网关负责。不要在内核新增查询字段、场景名称、SQL 修复或模型供应商分支。

## 2. 入口及字段对应

| 当前位置 | 建议调整 | 必须保留 |
| --- | --- | --- |
| `src/fixed-planner.ts` 手写完整 PlanProposal | 改为 PlanDraft → compilePlanDraft；复杂业务验收在编译后由应用追加 | 固定主 Skill、真实目标范围、零模型规划调用 |
| `src/application-planner.ts` 两条 Planner 分支之后补指令 | 两条分支之前统一构造 executionContexts；编译之后统一追加领域验收 | 必需主 Skill 与可选 Skill 的真实执行绑定 |
| `withScenarioBinding` 将场景 JSON 追加到 objective | `HostExecutionContext.kind=execution_constraint` | owner、场景 ID、版本及工具侧校验 |
| `withQueryMemory` 将历史示例追加到每个 objective | `HostExecutionContext.kind=advisory_reference` | 示例来源、版本、失效范围；不得冒充当前查询事实 |
| `withPriorResultInputs` 同时绑定 Result 和追加说明 | 保留正式输入引用；复用纪律放在共享应用/Skill 指导 | Runtime 的跨 Run 授权及当前 Result 内容覆盖 |
| `withAnswerAcceptance`、business-answer | 编译后保留为应用验收条件，显式记录应用来源 | 回答范围、真实语义、NULL/零行/故障区分 |
| skill-contract、semantic-plan-contract | 在 Skill/工具准入真实执行；HostExecutionContext 传递版本化约束 | 同一 plan_seed、签名、semantic_bindings、gap 作用范围与阻断语义 |

不要只删掉旧成功条件。执行约束先在工具/网关路径得到确定性校验，再移除把它当作额外用户交付物的重复描述。回答的业务正确性仍需评估，工具返回成功不能代替答案验收。

## 3. 统一构造宿主执行上下文

新增可选公共接口：

```ts
import type { HostExecutionContext, TaskSpec } from "@zhujun/agentloop";

const scoped: HostExecutionContext = {
  schema: "agentloop.hostExecutionContext/v1",
  namespace: "data-agent",
  key: "scenario-binding",
  revision: scenarioRevision,
  kind: "execution_constraint",
  targetIds: applicableCanonicalTargetIds,
  content: { scenarioId, ownerUserId, sourceRevision },
};

const preparedTask: TaskSpec = {
  ...task,
  executionContexts: [...(task.executionContexts ?? []), scoped],
};
```

这里的场景必须来自应用按 Run owner 解析的可信绑定，不能来自用户提交的任意 JSON、模型输出或同名 planning extension。`revision` 使用应用真实的绑定/目录版本；不要使用每次请求的新时间或随机 ID。相同 namespace/key 在一个 Task 中必须唯一。

上下文总量上限为 100 项、128 KiB；每项需有非空 targetIds。只绑定实际适用的 canonical targets。跨目标共同使用的场景可列出多个目标，不能借此授予其他来源权限。查询记忆建议另设 namespace/key，使用 `advisory_reference`，content 中保留原例子的身份、覆盖和适用条件。

编译器按叶子的目标、requiredFacts 支持目标和 prerequisite Round 支持范围选择上下文。它们进入 `step.executionBinding.executionContexts`，持久化、重开和技术替换继承相同定义；执行模型会在当前步骤绑定中看到它们。新步骤不能由模型编造或改写宿主上下文。

工具可以读取 `context.grant.executionContexts`。这是经过准入的只读快照，不额外授予工具、Skill、场景或数据访问权限。应用工具应按 namespace/key/revision 找到当前绑定，再与当前 owner 授权及来源版本核对；参数中的 scenario-id 不能覆盖这个绑定。执行约束与参考建议必须分开处理，不能因为有 advisory reference 就免除当前查询验证。

同 Run 技术替换继承绑定；如果用户确实改变了场景或原绑定已撤权，不要沿旧快照继续。由应用在正式用户修订/新 Run 路径重新解析、重新授权，并明确原输入失效。当前接口没有“模型修改 executionContexts”的操作。

## 4. 固定 Planner 改用草案编译

建议保留现有事件和预算记录，在确定性分支内替换计划构造部分。示例中的领域判断来自当前应用函数，不需要模型推断：

```ts
import { compilePlanDraft, type PlanDraft } from "@zhujun/agentloop";

const targetIds = Object.values(task.canonicalState.targets)
  .filter(target => target.status !== "accepted")
  .filter(target => task.targetScopeIds === undefined
    || task.targetScopeIds.includes(target.targetId))
  .map(target => target.targetId);
const prior = priorResultInput(task);

const draft: PlanDraft = {
  schema: "agentloop.planDraft/v1",
  leaves: [{
    key: "analysis",
    objective: "核对本题所需事实，按当前目标直接交付。",
    targetIds,
    skillBindings: [{
      skillId: primary.id,
      role: "primary_builder",
      reason: "应用固定的问数工作流。",
    }],
    requiredCapabilities: [
      "skill_instruction_load", "skill_local_script_execution",
      ...(prior ? [] : [`skill_source_provider.database.${primary.id}`]),
      "conversation_delivery",
    ],
    inputs: prior ? [{ kind: "result", id: prior.resultId }] : [],
    receipts: prior ? [] : ["source_summary"],
    ...(prior ? {} : { caveatPolicy: "strict_fail_on_missing_source" }),
  }],
};

const proposal = compilePlanDraft(draft, preparedTask);
return withDomainAcceptance(withAnswerAcceptance(proposal, task), task);
```

`withDomainAcceptance` 是需要在 Data Agent 中整理的应用函数，不是内核新增 API。首期可用现有装饰器保留业务条件，再逐项迁移执行约束；不能直接照抄示例而丢掉 delivery-evidence、answer-scope 或 business-answer 的实质内容。

草案不再填写 goal、持久化 Step id、selectedSkillIds、sourceConstraint 或 evidenceContract。局部 `key` 只用于 dependsOn，编译后是 `outcome.1` 等 Plan 内身份。测试、监控或应用代码若写死 `data-analysis` / `response` Step id，改为读取实际 admitted Step 与 Skill/目标绑定。多 Round 的持久化命名空间仍由 Runtime 管理。

`inputs` 的 kind 为 result/uploaded_source/visible_directory，id 必须来自对应正式目录。`receipts: []` 或省略表示没有新增回执要求，不免除业务验收或 Runtime 交付要求。没有需要额外定义的事实、结果属性或来源时直接省略相关字段，不填空合同对象。

responseOnly 仍保持直接答复语义，不强制绑定 data-analysis，也不新增查询。在该分支可继续使用旧确定性回复计划，或通过同一草案入口编译真实对话目标；不要把过去 activeGoal 拼回一个已被 Resolver 判定为 new_goal 的任务。

## 5. 多 Skill 路径

`applicationPlanner` 在两条分支前准备相同的 TaskSpec.executionContexts，再调用 fixed Planner 或 `new ModelPlanner(model).plan(preparedTask, signal, emit)`。主 Skill 是否必须参与由实际任务和应用策略决定，不能把所有候选 Skill 当作必需执行项。

现有 planningExtensionContexts 可继续传递应用提示。它们仍是规划输入；不能靠模型在草案里复述场景来建立可信绑定。场景和 Query Memory 不应同时在 extension、executionContexts、objective 三处重复出现：保留一个权威来源，分别投影必要内容。

模型采用 `agentloop.planDraft/v1`，旧 v2/v3 的响应解析仅用于迁移兼容。不要在应用 Prompt 中继续要求模型输出旧版 goal、Step id、skillIds、sourceConstraint 或 evidenceContract。不要自行增加一次“先解释再规划”的模型调用。

## 6. 恢复协议变化

内核默认恢复链已处理以下机制，Data Agent 不应再自行扫描工作区、复制完整历史或重写原验收条件：

1. 纯技术替换用 `contractMode=inherit_replacement`、`basePlanVersion`、`stepReplacements` 继承精确合同。
2. 新取得的准备成果通过 `additionalInputResultRefs` 显式增加。编译后合并原输入，继续走 Result 准入、逐叶 handoff、独立评审及事务提交。evidenceRefs 和路径不产生读权限。
3. 下一步骤执行前准备所需 Result。显式声明的输入已不可读时报告缺口，不能让执行模型猜文件路径。
4. 条件解析失败直接提供 diagnostics：path、JSON Pointer、期望、实际类型和允许编辑范围。默认局部纠正工具现在要求 `expectedProposalAttempt`，必须对应 latestRejection.attempt；应用若自定义此模型工具协议，需要同步更新。
5. 初始规划草案保存在原事件日志中，相同决策依据下重开延续候选及预算；用户权威、能力、正文等依据变化时不能沿用旧纠正。
6. 历史 Skill 加载按已提交身份及包摘要选取；新叶仍需在自己的授权范围加载。撤权或更新不能复活旧激活。独立评审后、计划提交前还会核对当前 Skill 身份。

Data Agent 必须继续生成真实、成功提交的准备 Result，保持 query_ref、context_id、来源签名、文件摘要及声明依赖。文件存在不代表授权，Result 成功也不代表最终答案正确。失败观察用于诊断，不能提升为成功准备输入；unknown 外部效果不能因替换步骤而重放。

## 7. 包升级及历史处理

本轮没有替换 Data Agent 的 vendor 包。适配前先记录当前 package.json、锁文件、实际加载包路径和包 hash。已读取的依赖声明是 `local-d565a9c2e7bc`，不能据此推断正在运行的进程版本。

既有脚本 `npm run update:agentloop -- ../agentloop` 会构建、打包并安装内核，且可用 `AGENTLOOP_KERNEL_LABEL` 标记包。它不会替你证明进程已加载新包。AgentLoop 工作区还有其他未提交工作，打包时要明确采用的源码快照及产物 SHA-256；不能仅记 main 的 HEAD。

先完成适配和测试，再按 Data Agent 的正常方式重启。不要改 node_modules 源码，也不要把旧失败 Run 改写成成功。旧 Plan、Result、事件格式仍可读取；旧 Run 缺失的授权或输入不会由升级自动补齐。存在必要缺口时报告原因，在新 Run 中验证，不自动重做未知效果。

当前消费方类型检查还有一个既有问题：`src/agent.ts:193` 传入 `modelStreamRetries: 2`，在原安装包和本次内核类型上都报错。适配时删除这个无效的 RunService 参数，或按现有模型传输重试接口配置；不要在内核补一个不生效的同名选项。

## 8. Data Agent 验证与验收清单

本轮用临时模块映射、未安装新包验证了现有 fixed-planner、planning-guidance、result-reuse、scenarios 测试，23 项通过。这验证旧消费者路径能加载当前内核，不代表上述新适配已经完成。新适配至少覆盖：

| 路径 | 必须证明 |
| --- | --- |
| 固定问数/直接回复 | 固定流程零模型规划调用；responseOnly 不误查库；真实目标与答案验收仍有效 |
| 可选 Skill | 实际执行 Skill 精确绑定；候选不变成强制依赖；无额外发现调用 |
| 场景与记忆 | 按 owner 绑定；工具读取当前 grant.executionContexts 并校验参数；历史示例不当作新观察；objective 不含重复 JSON |
| 技术恢复 | prepare 成功→拒绝→替换→消费同一 Result/文件摘要；不查目录、不猜文件、不重查已有足够输入 |
| 连续恢复/重开 | 两次替换和进程重开后保留原 producer、签名、输入与条件；已完成无关目标不重做 |
| 条件与授权反例 | 空条件无合法引用拒绝；条件删除拒绝；非法 owner/Run、过时依赖、撤权 Skill 拒绝；unknown 效果不重放 |
| 领域语义 | 多来源、关系、时间字段角色、明确/相对期间、HIL 作用域、正确零行、NULL、来源故障分别处理 |
| 文件与正式 Result | 图表、明细、导出和 prior_result/prior_artifact 复用保持正式引用及当前覆盖；遵守当前产物登记/交付协议 |
| Prefix Cache | Runtime 运行设置与两种布局重开；实际 SDK HTTP 体中动态内容正确更新，精确 Skill 正文不重复、更新/撤权即时生效 |

执行 `npm run typecheck`，再运行 fixed-planner、scenarios、planning-guidance、result-reuse、query-observation-integration、skill-action-integration、运行设置及 Query Memory 相关测试；结合真实数据环境补关键业务 Run。最终报告完整任务的正确率、规划/恢复次数、总耗时、全部 Token 和失败样本，单列供应商未报告缓存明细的样本。

本轮合成真实模型对照中，两个模型的首次规划输入均减少约三分之一；完整流程仍有模型偏离及评估问题，不能据此宣布 Data Agent 性能验收。只有完成本应用适配、实际安装/重启和真实业务验证后，才能确认该应用生效。
