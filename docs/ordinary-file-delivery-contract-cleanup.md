# 普通文件交付的模型契约清理

## 目标与范围

普通文件交付不再要求模型调用 `verify_artifact_acceptance`。必要文件事实由 Runtime 从正式生产者、登记和版本回执继承或核验；内容、格式和渲染质量由 Execution 使用实际能力检查。

本次仅修改共享内核的转换交接视图及随附 PDF Skill。PlanTemplate 明确排除在本次工作之外。保留显式检查、现有 Runtime 自动检查、工具注册、Action/Result、历史检查回执及正式发布核验，不将文件登记解释为内容质量通过。

## 契约与拥有者

| 阶段或视图 | 正式来源与当前职责 | 本次清理 |
| --- | --- | --- |
| 当前工作与工具投影 | CanonicalRunState、Step executionBinding、当前 grant；普通文件工作既有投影已排除未选择的验收工具 | 复用现有投影，不建立另一套工具目录 |
| 绑定历史 Result 的转换提示 | 当前 Result binding、当前 Step 已绑定的写入及转换工具；Execution 读取精确输入、物化 Markdown 后转换 | `boundOutcomeConversion.requiredWorkflow` 仅保留写入和转换；删除提示中的模型验收调用，也不再依赖验收义务或验收工具才能提供转换提示 |
| 随附 PDF Skill | 当前精确 Skill 正文；Execution 检查最终 PDF 的页数、文本及任务要求的渲染质量 | 删除固定的通用验收调用，保留专业检查 |
| Runtime 与发布 | 当前权限、目标及版本绑定、生产者/登记回执、不可变归档和发布记录 | 继续复用现有拥有者；显式声明的附加检查保持原有证据路径 |

转换提示是按当前绑定生成的派生视图，`requiredWorkflow` 的消费方是 Execution；未发现其他应用代码解析该字段。未新增公共 API、配置、事件、持久化字段或并行协议。历史检查与用户目标不重写；新视图直接生成清理后的工作流，不保留旧提示分支。

## 回归与验证

- 共享内核构建通过。
- 6 个内核回归文件共 98 项通过：执行上下文、工具范围、产物登记、候选版本检查、稳定前缀及历史前缀。绑定 Result 转换覆盖有/无显式检查两种情况，均不再产生模型验收调用指令；显式检查绑定与证据要求仍保持。
- 随附 Skill 包边界回归 3 项通过，逐一检查随附 Skill 正文不再要求通用验收调用。
- Local Runtime 真实 Factory 的受控模型回归 3 项通过：普通 HTML 发布完成且执行请求不暴露验收工具、不产生验收调用或自动调度；独立声明的可选检查仍产生实际 `skipped_unavailable` 记录，并在重开后保持。
- 消费路径与代理回归 31 项通过：Desktop 工作区产物读取及切换、Multi Runtime 两种方法选择路径导出并读取 XLSX、HTTP 模型代理及 Local Runtime 模型配置重开。两种供应商协议的请求体、Skill 更新与撤权、原生工具配对和前缀布局由相关回归覆盖。
- Kernel、Local Runtime、Desktop、Multi Runtime、随附 Skills 类型检查通过。`git diff --check` 通过。

合计 135 项回归通过。上述模型均为受控 fixture，不是外部真实模型业务验收；无真实缓存收益结论。测试期间出现其他线程的上下文与宿主配置修改，包括同一 `execution-context-policy.ts` 中转换函数以外的段落；这些修改不属于本次清理，未修改或回退。随后再次执行 Kernel 类型检查及本次转换契约的 3 项回归，均通过；重复执行不计入上述 135 项。

## 应用与运行边界

Desktop 通过 Local Runtime 消费共享内核，不需要宿主专有修复。Multi Runtime 也消费同一内核；显式验收工具及回执形状未改变。data-agent 当前使用独立安装的内核/Skills tgz，本次未替换其依赖或验证其升级后的业务链路，其他仓库外应用亦未验证。

本次未打包安装、部署、重启现有 Desktop/Runtime，也未改写正在运行的上下文、旧 Run 或已导入的 Skill 包快照。现有进程和独立安装包是否生效须以实际加载版本及更新后的 Skill 包为准。
