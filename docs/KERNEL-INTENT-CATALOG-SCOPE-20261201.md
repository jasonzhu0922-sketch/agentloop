# 能力目录与用户需求边界修复

## 问题与修复

hr-agent Run `c5740dd5-f048-43e1-99e4-428e51121b26` 的用户原话为“请生成我的完整退休材料包”。意图解析器把 Skill 能力描述中并列的辞职、在职证明和意外险加入 effectiveGoal 和交付目标；Plan 再把这些扩写标成用户明确列举的内容，验收据此反复拒绝退休场景已配置的五份文件。

本次在通用内核中明确区分能力与需求：

- Resolver 的 effectiveGoal、每个 deliverable.purpose 和 userConstraints 保留用户所指场景及原有粒度。未枚举包内内容时，不能从能力目录推造清单，包括括号内的示例。完整/全部限定所指场景，不自动选中所有兄弟场景。
- Planner 不得将 Resolver 扩写伪称为用户明示；具体场景的配置材料集交由适用 Skill 在执行时确定。用户明确要求的跨场景内容仍须保留。
- Assessor 复用同一范围约束，并将 canonical intent 中的实际 userInput 作为原生 user 消息传入。此前其 messages 初始为空，原文仅在上下文中，真实模型测试仍会受扩写后的 Step 目标影响。原文现在跨历史读取和结构修复保留；amendments/HIL 继续由 userAuthority 提供。模型擅加条件使用现有 contractCheck=invalid，用户明确加项仍是有效阻断条件。

没有将退休领域词、表单名称、场景清单或字符串过滤规则写进内核，也没有增加第二次语义审核调用。需求判断仍由模型完成，不能据此保证所有未来模型输出都不会扩写。

## 兼容范围

| 边界与消费方 | 影响及兼容措施 |
|---|---|
| 公共 API、类型、导出、工具协议 | 无字段、枚举、工具名或输入输出变化；仅更新模型指令及现有字段说明 |
| 模型调用 | Step Assessor 增加原生用户消息；历史读取仍保留全部 assistant/tool 配对。没有新增工具调用权限 |
| 配置、默认能力可见性 | 不删目录、不屏蔽能力、不改变来源授权；显式跨场景请求保留 |
| 持久化、历史 Run、产物协议 | 无迁移或 schema 版本变化；原失败 Run 未重置或续跑，旧 Skill 快照未修改；历史恢复的 PLAN_NOT_ADMITTED 拒绝不在本次修复范围 |
| Local Runtime / Multi Runtime / Desktop | 均消费共用的 Resolver/Planner/Assessor；完成构建或类型检查，未进行这些产品的真实模型界面验收 |
| hr-agent | 在隔离副本中使用新内核、真实应用来源策略及新 Skill，通过应用测试和模拟员工真实模型交付；现有服务的 vendor/node_modules 未升级 |
| data-agent / report-agent | 针对候选内核声明执行消费方类型检查通过；未升级依赖、重启或验证真实业务 Run |

## hr-agent Skill

已经按 [修改指令](HR-SKILL-SCENARIO-SCOPE-INSTRUCTIONS-20261201.md) 更新 `/Users/zhujun/coding/hr-agent/skills/hr-retirement-approval/` 的 SKILL.md、skill.yaml、agentloop.skill.json、agentloop.executors.json：描述按所选场景生成；规划摘要及正文明确完整性以对应场景 materials 为准。同步声明 description，保持与 SKILL.md 一致。

执行动作的输入输出 schema 和现有材料配置与 Run 使用的旧快照逐项比较一致，脚本与模板未修改。应用实际加载和执行器验证通过。Codex 通用 quick_validate 不识别此应用已有的 `contract` 前置字段，因此不能作为 AgentLoop Skill 声明有效性的判据；保留原字段并使用应用内核验证。

## 实际验证

- 内核构建通过；针对会话能力目录、历史重建、验收契约、文件 Skill 选择、输出范围和运行中用户改意图的 **112 项回归通过**。
- 扩展运行 goal-loop-contract 后 140/141 通过；唯一失败为原有 TiDB profile migration 测试仍期待 information_schema.CHECK_CONSTRAINTS，而实现使用 SHOW CREATE TABLE。抽取 HEAD 的原实现和原测试在临时目录重跑，同样失败；本次未修改相关实现或测试。
- `capability-intent-scope.live.test.ts` 使用 hr-agent 配置的 deepseek-v4-flash（实际提供方模型 deepseek-v4.1-flash），**六项真实模型测试通过**：原宽泛目录下退休包不扩场景、单份在职证明不扩包、显式跨场景保留、发票汇总不扩成财务全套、受污染 Plan 的模型加项不阻断、用户明确加项缺失仍阻断。四个 Plan 的显式要求亦已核对保留。
- 候选内核下隔离 hr-agent：**22 项应用测试和类型检查通过**，包含实际 HTTP 上传、授权和来源身份边界。退休 Skill **124 项 Python 测试通过**。
- 新内核 Local Runtime、Desktop 构建及 Multi Runtime 类型检查通过；data-agent / report-agent 用候选内核 types 路径完成类型检查。
- 最终隔离 hr-agent 真实模型 Run `61b56483-1839-4cfe-aa13-6d405bb2ce68`：用户明确使用模拟本人 MOCK0001，仅供演示；最终 completed，正式登记 **3 DOCX + 1 PDF + 1 XLSX，共五份非空文件**。没有因辞职、在职证明、意外险缺失被拒绝。此验收不包含视觉排版检查。
- 未绑定真实身份的独立隔离请求停止且没有生成文件，没有自动用模拟资料替代本人档案。

证据保存于 `outputs/intent-scope-20261201/`：四个解析/Plan JSON、两项受污染 Plan 验收 JSON、最终 hr-agent-e2e.json、未绑定身份记录及四文件 Skill patch。运行数据和模型配置密钥不进入源代码提交。

真实模型回归为显式启用，普通测试不会发出收费模型请求：

```sh
AGENTLOOP_SCOPE_MODEL_CONFIG=/path/to/llm-providers.json \
AGENTLOOP_SCOPE_MODEL_KEY=deepseek-v4-flash \
AGENTLOOP_SCOPE_REPORT_DIR=/path/to/output \
node --test packages/agentloop/tests/capability-intent-scope.live.test.ts
```

## 生效边界

完成的是内核源码和 hr-agent Skill 源文件修改，以及隔离消费路径验收。未打包发布、升级现有 hr-agent 内核依赖、重启服务、提交或推送代码。当前服务是否已经自动重载 Skill 未验收，不能宣称线上运行已切换到本次实现。
