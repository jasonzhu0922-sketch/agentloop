# PlanTemplate 模块与规划生命周期插件入口移除

## 结果与范围

移除 `@zhujun/agentloop-plan-template` 整个 workspace，包括模板画像、匹配、实例化、观察、挖掘、评估、存储适配、CLI 及其测试。普通规划继续由当前唯一 Resolver/Planner 与 Runtime 准入、执行、发布链路负责，没有新增模板替代实现或可切换的旧路径。

按用户最新范围要求，data-agent 不在本次适配范围；工作中临时进行的适配已撤回，不升级依赖、不重启服务。

## 内核与应用契约

| 边界 | 本次处理 | 保留事实或职责 |
| --- | --- | --- |
| RunService 插件配置 | 删除 `planningExtensions` 选项、内部集合及调度；JavaScript 仍传该选项时在构造期明确报错 | 不静默忽略旧配置，不执行旧回调 |
| 生命周期与公共导出 | 删除 `PlanningExtension`、输入/决定类型、准入/终态观察类型，删除 beforePlanning、afterPlanAdmission、afterOutcome 的调用与通知逻辑 | 正式 Plan、Action/Result、准入、终态记录和事件查询保持原有拥有者 |
| 只读规划事实 | 保留既有 `PlanningExtensionContext` / `planningExtensionContexts` 数据形状；更新注释限定其用途 | Runtime 能力可用性、工作变更事实及 DecisionHost 的业务知识仍进入同一 Planner；这个数据容器不注册生命周期插件、不直接提交 Plan、不授予权限 |
| Memory | 删除从未有当前生产者的 `plan_template` 新先验来源枚举项 | Memory 插件、经验、知识、偏好与检索路径保留；既有历史记录不改写 |
| Multi Runtime Host | 删除 Observer 装配、启动及关闭调用、模板观察配置文件、部署示例中的模板开关 | Host 工具授权、模型入口、业务模块、报表知识和文件交付照常运行 |
| 构建与打包 | 删除 workspace 依赖、锁文件模板条目、根构建/打包脚本、Docker/overlay 构建项及本机工具预检依赖 | Desktop 和 Local Runtime 不需要模板包即可构建和执行 |
| 验收与文档 | 删除依赖已退役钩子的验收脚本；新测试覆盖正常规划、只读宿主知识及旧 JS 配置拒绝；旧操作手册标记为历史 | 历史设计、验证材料、Run、模板数据库文件及数据库表不删除 |

本次不改变计划草案、正式 Plan、目标、文件登记、工具授权、运行状态或现有数据库表结构。没有双读、双写、兼容插件或新的影子状态。原有 Run 的正式记录继续可查；已准入计划不因删除观察回调而重放动作。

## 验证

- 根 `npm run build` 通过：当前全部 workspace，包括内核、默认 Resolver/Planner、Memory、Local Runtime、Desktop、账号、连接器及 Multi Runtime。
- 规划、正式事实、用户插话、取消与恢复、按需规划及多 Round 回归：99 项通过。
- Multi Runtime 启动/部署契约、模块边界、两条报表导出路径、报表方法选择：21 项通过。
- 模块依赖边界、当前工作、Memory 指引及 Chat/Responses 实际 HTTP 发送体与 Prefix Cache 契约：35 项通过。
- Local Runtime 创建/执行/重开、文件交付、Desktop 工具打包与产物工作区：22 项通过。
- Report 业务知识、实际 Host 集成、当前 MCP 授权与撤权：21 项通过，1 项历史 ledger-directory 草案回放按原有标记跳过。
- Local Runtime、Desktop 和 Multi Runtime 类型检查通过；内核在根构建中编译通过。`git diff --check` 通过。
- 结构检索确认当前生产源码无模板包导入、模板启动开关或模板先验来源。规划生命周期钩子名称仅保留在明确拒绝旧配置的检查及相应负例测试中。

共 198 项回归通过，1 项历史回放跳过。这些是源码、受控模型和本机消费链路验证，不是外部真实模型业务验收或实际缓存收益证明。

## 迁移与运行边界

外部宿主若导入已删除的插件类型或传入 `planningExtensions`，升级本内核前需要移除或迁移相关集成。data-agent 目前仍有这些引用，按用户要求留待其更广泛的接入适配统一处理；本次不宣称它兼容新内核。

模板数据库和历史证据保留，没有执行 DROP、清库或真实 Run 重放。Local Runtime 的当前 Run 重开已验证，历史模板驱动 Run 的完整重开未单独验证。

没有提交、发布包、部署、重建 Docker 镜像或重启现有应用进程。共享工作区中先前及并行的产物契约、Prompt 布局和运行设置修改均保留，不归入本次模板移除。
