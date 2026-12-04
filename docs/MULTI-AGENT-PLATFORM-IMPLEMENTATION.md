# 多 Agent 平台实施记录

## 范围与状态（2026-12-04）

目标是在既有 `apps/agentloop-multi-runtime` 上完成显式选择 Agent、统一注册/授权/调度、独立 Host 执行。Assignment 只作分发与投影，Kernel Run 仍是执行权威。本文持续记录实际结果；源码、合成验证、真实业务验收和生产部署分别记录。

## P0：实际基线

- 已先阅读根 AGENTS.md 和 root-cause-engineering 技能。
- `git fetch origin` 后 local main / origin/main 均为 `cb42306604573c1ac695bcc101d024e3340ba15e`。从该 main 创建 `codex/multi-agent-platform`。不修改远端旧 feature 分支。
- AgentLoop 无已跟踪修改；原有未跟踪文件全部保留，不读取其内容、不提交。
- Report 实际 HEAD：`b43d05fcadd6b276bef34a6da2685ee41d96e0f6`；有大量未提交源码和未跟踪文件，HEAD 不能代表迁移输入的完整版本。
- Report 当前 package 指向 `zhujun-agentloop-0.1.0-context-budget-61db397cf895.tgz`；HR 指向 `zhujun-agentloop-0.1.0-local-3e5fbac6f225.tgz`。HR 目录无 Git 元数据。两者均 private、Node >=26。两个源目录只读，不访问配置密钥、数据库、员工数据、历史输出。
- Report 五个 Skill；HR 八个 Skill。保留每用户可见性、规划重新解析授权目录、工具执行前鉴权、HR 可信身份/来源完整性与薪资 revision/HIL。
- Apache-2.0 公共仓库只提交通用平台与合成 fixture。企业模块走本地私有/外部包；用户确认最终形态为标准协议模块或外部包，共用前端与内核。

## P0：验证

- Node `v26.0.0`。
- `npm run typecheck --workspace agentloop-multi-runtime`：通过。
- `npm run typecheck --prefix ../report-agent`、`../hr-agent`：通过，使用各自现有依赖（不代表新内核兼容）。
- 初次完整测试受 sandbox 本地 listen EPERM 影响；随后在允许本地监听的环境重跑，仍有既有失败，结果见后续补充。没有运行生产服务。

## 已确认的首批契约缺口

1. HTTP 恢复/HIL/产物/事件等先调用 Host 再校验归属，必须在持久归属查询后才访问远端。
2. Router 任务幂等只按键取原任务，未比较附件、模型、选项；reservation 过期可重派，存在未知接单重复窗口。
3. Host dispatch ledger 只存 user 和 Run，未绑定 tenant/Agent/Release/存储域或请求摘要。
4. Assignment endpoint 来自可变 runtime node join；需为新协议持久快照，控制调用不得取最新部署猜测。
5. Host composition root 已有 RunService/SkillService/Archive/History/维护，需要公共装配而非第二套内核；Kernel 已提供 action policy、command sandbox、ownerScopedWorkspace，可复用。

## 实施决策

- 新协议显式版本化；旧任务入口只映射 general-agent。
- 首版每个 Host 只装配一个模块/Release；业务模块不启动登录、UI 或业务 server。
- Release 固定内容引用；实时授权和凭据轮换独立于 Release。旧 Run 不迁移，不自动迁移/删除旧业务数据。
- 独立进程的测试只能证明进程边界；生产文件/网络/凭据/资源隔离必须另有容器部署约束和验证。

## 后续阶段

P1 模块/公共装配/注册；P2 持久调度/授权/协议/UI；P3 Report 私有适配；P4 HR 私有适配；P5 管理/审计/排空；P6 跨边界验收。未完成前不标记通过。

## 用户暂停（2026-12-04）

用户要求暂停并切回 main 修内核。当前增量作为 WIP 保存到功能分支，不代表 P1/P2 完成：已起草模块中立契约、SQL 注册/会话/分发绑定、v3 任务入口与 Assignment 前置鉴权。修改后的 Multi Runtime 类型检查通过；新增行为尚无回归验收，Host 新协议/公共工厂/UI/业务迁移均未完成。恢复时必须先审查 WIP 并补齐真实消费路径，不得据此部署。无推送、合并或生产重启。
