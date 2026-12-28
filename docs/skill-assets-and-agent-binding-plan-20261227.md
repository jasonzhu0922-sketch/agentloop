# 统一 Skill 资产、版本与 Agent 绑定开发方案

日期：2026-12-27
状态：首期管理端与本机受管部署已实施，具体结果和验证边界见 [实施记录](skill-assets-and-agent-binding-results-20261227.md)。本文件仍保留完整设计目标，不代表生产已经迁移。

## 1. 本期交付目标

管理员能在统一入口导入 Skill、确认元数据、发布不可变版本，将精确版本绑定到指定 Agent，并从真实 Runtime 回执确认生效。替换版本、解除绑定和回退均能追溯；已有 Run 不会被偷偷切换到另一份 Skill 内容。

本期包括：

- 管理端“Skill 管理”：资产列表、上传草稿、元数据编辑、版本发布、版本停用与撤销、引用查询。
- Agent 详情“Skills”：查看正式绑定、编辑绑定草稿、检查依赖、准备并应用到该 Agent、回退。
- 系统内置、平台上传、Agent 随包 Skill 的统一登记与精确绑定。
- 通用助手与 Report Agent 的真实接入，以及旧数据的一次性迁移。
- 目标 Agent 的发布与实例准备能力；不能以“数据库已保存”代替真正可用。

后续另做：个人 Skill 库、用户 Web 上传、Desktop 云端同步、Skill 市场、社区投稿及商业分发。本期保留稳定资产身份与来源，不预建上述业务的权限和状态体系。Desktop 本机库暂不迁入云端。

## 2. 已核对的现状与缺口

| 当前来源 | 当前行为 | 本期处理 |
| --- | --- | --- |
| `packages/agentloop/src/skills/skill-declaration.ts` | 已有声明解析与编辑 schema，包含用途、依赖 Skill、工具能力和环境要求 | 继续作为执行元数据契约；前后端同源派生 |
| `packages/agentloop-local-runtime/src/service/skill-metadata-generator.ts` | 能优先使用包内声明，对缺失项生成带来源证据的建议 | 提取环境无关的识别逻辑供两端复用；建议需核对，不能产生权限 |
| `SkillService.skillPackageRoots / skillPackageDeclarations` | 已支持精确目录、包 hash 与声明绑定 | 作为 Runtime 接入点；不另建模型加载工具 |
| Multi Runtime `skill-catalog.ts / runtime-factory.ts` | Host、内核、模块目录合并发现；同名包会冲突；模块还可限制选择 | 改为管理型 Host 从 Release 精确物化所选包，不扫描全平台共享目录 |
| `AgentSettings.skillNames` | Agent 级动态允许范围，支持 `*`；用户只另行获得 Agent 访问权 | 迁移为明确部署绑定与独立的实时停用策略；不将其误称为逐用户 Skill 授权 |
| `registry.registerRuntimeSkills` | 按 Release 保存名称与描述，多个副本须一致 | 只保留实际准备结果投影；增加精确版本校验，不把上报目录当资产源 |
| `AgentRelease / AgentDeployment / executionScope` | 已有不可变 Release、实例绑定与历史运行作用域 | 复用为正式绑定和 Run 版本的承载机制 |
| `web/admin/cloud-skills.js` 与 runtime-control | 运维 Token 上传，替换 custom-skills 目录，重建全部 Runtime | 管理上传改走资产服务；逐 Agent 准备与应用替代全局替换 |
| `agents/report-agent/module.mjs` | 扫描模块内 skills；continuation 回调按模块路径读取包 | 目录和回调共同消费 Runtime 准备后的正式绑定，不保留两个路径来源 |
| `scripts/local-report-hosts.mjs`、`registerLocalLatestRelease` | 本地可在同一 releaseId 下刷新模块 hash 和目录 | 内容变化生成新 Release；删除本次触及的原地刷新与目录重置路径 |
| `registerPlatformConfig.currentReleases` | 启动注册可更新当前 Release | 改为一次性引导；已有当前版本由正式发布操作拥有，重启不得覆盖管理端结果 |
| builtin general-agent | 兼容池缺少 v2 Skill 策略执行能力，修改会报 unsupported | 新任务迁入受管 general-agent；旧 Run 只保留可验证的历史执行绑定 |

本轮核对的是源码，未据此断言运行中服务或生产环境已经具备这些行为。

## 3. 正式事实与职责

### 3.1 决定权

1. 资产管理者决定 Skill 身份、发布内容和生命周期。
2. Agent 管理者在合法候选中选择具体版本。此选择只在绑定草稿中编辑，应用后成为不可变 Agent Release 的正式内容。
3. Runtime 从正式 Release 推导包路径、依赖闭包、版本核验和实例就绪情况，不要求模型填写这些事实。
4. 现有内核规划器决定当前任务是否使用已绑定的 Skill，Admission 与执行器继续核验当前权限和实际调用。
5. Runtime 回执证明实际准备和加载；管理页面与目录均是派生视图。

“平台已发布”“Agent 已绑定”“实例已准备”“当前任务已选择”“实际已加载”必须分别取证，不合并为一个 enabled 字段。

### 3.2 为什么绑定放在 Agent Release

当前 Host 在创建时发现包并注册目录，Run 的执行作用域已经包含 agentId、releaseId、storageDomainId。因此本期将正式 Skill 绑定加入 Agent Release，复用既有版本与路由，不再增加独立的运行环境版本号或第二份 Run 版本快照。

只更新 Skill 时可以复用相同模块、内核和执行环境，创建新的组合 Release；不要求重新开发或重新打包无变化的业务模块。未来如果部署频率证明需要独立环境版本，再单独设计，不能在本期先并行建立。

绑定草稿是尚未生效的管理员提案；Release 是已冻结的部署事实，两者用途和生效点明确。不存在另一份可在运行时独立修改的正式绑定列表。

## 4. 数据与身份

### 4.1 最小记录

| 记录 | 关键字段 | 可变边界与拥有者 |
| --- | --- | --- |
| SkillAsset | skillId、publisherNamespace、skillKey、displayName、来源、创建审计 | skillId 为稳定不透明 ID；命名空间与 key 发布后固定；资产说明和归档可修订 |
| SkillDraft | draftId、目标 skillId、源包 hash、声明草稿、字段来源证据、revision | 管理员编辑；每次保存做并发校验；不是可运行版本 |
| SkillVersion | versionId、skillId、version、packageHash、blobKey、publishedAt、publishedBy、来源追溯 | 发布后整条不可变；同一 skillId + version 不可覆盖 |
| SkillVersionPolicy | versionId、status、reason、revision、审计 | 生命周期独立可变：available / retired / revoked |
| AgentSkillBindingDraft | agentId、baseReleaseId、bindings、revision、检查结果引用 | 管理员提案；基线变化需重新检查；检查结果不授予执行许可 |
| AgentRelease v2 | 现有模块、内核、Python、执行配置引用，加 skillBindings | 正式配置唯一拥有者；每次绑定变化生成新 releaseId |
| AgentSettings v2 | 现有 MCP/存储设置与 revision，加 suspendedSkillIds | 只收窄实时权限；不负责选择安装什么包；去掉 skillNames 与 `*` |
| Runtime 准备回执 | 既有 runtimeId / executionBinding，加各 versionId、实际 packageHash、检查结果 | 实际执行器产生；复用服务身份、心跳与就绪体系 |

第一期元数据放在现有 Router 管理数据库，由类型化 repository 统一操作，可扩展 `mr_platform_records` 的记录 kind；不新建独立 Skill 服务或数据库。查询规模需要索引时再增加派生索引，不维护第二套事实。

可变记录使用真实条件更新/CAS，检查受影响行数；不能只做“先读 revision、再无条件 put”。所有后端覆盖唯一性与并发测试，失败返回结构化冲突。

### 4.2 身份规则

- 资产身份与包内 `identity.name` 分开。发布者命名空间可区分平台、官方、各 Agent 所有者；禁止浏览器任意冒用系统命名空间。
- `version` 为管理员确认的 SemVer 标签；执行依赖精确 versionId 和包 hash，不解析 latest、不运行浮动范围。
- `packageHash` 使用现有规范化包内容算法，不以 ZIP 文件二进制 hash 代替；ZIP 重新压缩不应产生新内容。
- 初期同一 Agent Release 内只允许一个包内 name 对应一个 versionId。不同资产同名可以同时存在于注册库，但绑定到同一 Agent 时必须明确报冲突。
- 不为市场预先修改内核 `discovered:<name>` 身份。Runtime 将其确定性映射到该 Release 内唯一的 versionId；旧正式 Plan/Result 身份不改写。

### 4.3 元数据随版本冻结

导入的路径、普通文件类型和包结构校验复用同一规则；Desktop 与云端已有的上传字节上限作为显式入口策略参数保留，不能因复用代码而静默扩大或缩小限制。

上传后的声明可在草稿里编辑。发布时在 staging 中写入最终确认的 `agentloop.skill.json`，重新检查包并计算最终 packageHash，然后冻结整包。

因此执行元数据、SKILL.md、执行 manifest、脚本及引用文件属于同一个不可变版本。数据库里的名称、依赖摘要是从版本包提取的投影，不是另一份可修改的执行声明。任何执行元数据修改都形成新版本。

原上传包 hash、字段来源、人工修订与发布者留在 provenance 中；不将原包声明和人工确认声明同时当作有效事实。缺少声明时可以人工补齐，不强制模型调用。

发布后不再运行会清理/改写原目录的检查：现有 `inspectSkillPackage` 包含临时文件清理，导入适配器须把规范化放在 staging；冻结存储和服务读路径保持只读校验。

### 4.4 包存储

复用现有包复制、hash 校验和只读物化能力，新增平台包仓储端口，首个实现使用持久化受管文件目录。数据库只存受管 blobKey，不存用户提供的绝对路径。

多实例部署必须给 Router 包服务和发布控制端提供明确的持久化存储接入；Host 通过服务身份按精确版本获取包，在本机按内容寻址缓存。不能假定 Web 上传目录对全部 Host 可见。

上传包先写 staging，校验完整后原子发布 blob，最后事务提交版本与审计。中途失败不得留下可绑定的半版本；幂等重试读回已提交结果。同字节允许复用存储，资产身份、来源和授权仍独立。

本期不提供已发布版本的物理删除；草稿可删除，版本可退役/撤销。清理孤立 staging 与历史包回收分别设计，禁止影响 Run 读回。

## 5. Agent 绑定契约

建议结构：

```ts
interface AgentSkillBinding {
  versionId: string;
}

// agentloop.agentRelease/v2 的一部分
interface ReleaseSkillBindings {
  skillBindings: readonly AgentSkillBinding[];
}
```

versionId 在版本仓储中唯一解析出 skillId、包 hash 与声明；绑定记录只保存 versionId，skillId 和展示字段由 Runtime/查询服务推导，不要求管理员重复提交。界面传版本引用，不传可信路径、声明副本或授权身份。Release 的摘要 hash 从正式 bindings 派生，不另让管理员填写一个 skills 字符串作为第二来源。

绑定检查应一次提供：

- 版本存在且允许新绑定；name 不冲突；所需 Skill 无缺失、无循环、无多版本冲突。
- `workflow.requiredSkills` 继续来自当前声明。本期在已显式选择的绑定集合内按唯一 name 解析成精确依赖；缺项返回候选，不能自动挑 latest。所选依赖同样写入 Release。
- 所需工具能力来自现有 RuntimeTool 注册声明；当前可配置能力与当前授权独立检查。可选能力缺失可提示，不强制新增用户义务。
- Python、命令、MCP 等需求有目标执行器的检查结果；声明存在不等于依赖已安装或连接已授权。
- 业务模块声明调用方式及 ABI 限制，平台校验其与所选 Skill 的契约关系。Report 的 named-actions 边界不能被普通绑定表单放宽为自由脚本执行。

检查返回可定位的 `bindings[i]` / `workflow.requiredSkills` / `requirements.*` 诊断。环境安装属于执行器/部署控制，本期不把 Desktop 的本机 pip 安装流程直接搬到生产 Host。

AgentSettings 的 suspendedSkillIds 仅用于即时暂停该 Agent 对某资产所有版本的后续使用，不能新增绑定或授予权限。暂停后，含该依赖的工作不得继续执行；解除暂停仍需通过当前授权与准入。该字段与 Release 的部署内容分别表达权限和内容，不复制绑定清单。

## 6. 发布、生效、回退与撤销

### 6.1 正常应用流程

1. 管理员保存绑定草稿，以 baseReleaseId 和草稿 revision 进行并发校验。
2. 服务解析精确版本、依赖和模块约束，形成候选 AgentRelease v2。
3. 可信部署控制端为目标 Agent 创建候选实例；复用未变化模块，物化所选包，绑定标准执行器。实例未通过检查前不接受新任务。
4. Host 上报精确 binding、packageHash、执行器检查与就绪状态；Router 与候选 Release 对比，拒绝副本漂移。
5. 根据部署策略确认所需副本与容量就绪，以 expectedCurrentReleaseId 做 CAS，原子更新现有 active 记录，并记录正式审计。
6. 新的 Agent 会话/新建执行绑定使用新 Release。旧会话续跑、已有 Run、等待用户输入和 Recovery 继续使用原正式作用域；不得把旧会话偷偷搬到新 Release。
7. 界面显示“已生效”以及实际版本、实例与时间。草稿保存、版本发布和实例准备分别显示，不提前成功。

复用/扩展现有 runtime-control 控制端，增加逐 Agent 操作、持久化 operationId 与幂等恢复；这是部署作业，不进入内核任务规划，也不新增 Action/Result 拥有者。旧的单文件“最近一次全局 reload”不能继续冒充多项发布的状态来源。

本期支持先保留旧实例再启动新实例的目标发布。不同 Release 使用现有独立 runtimeId、lease/fence 与真实存储作用域；不得并发接管同一 Run。若某部署不具备必要容量或隔离能力，就明确要求目标 Agent 排空后应用，不以重启全平台兜底。

### 6.2 失败与重试

- 校验/物化/就绪失败：保留当前 active；草稿与候选失败证据可见，不影响其他 Agent。
- 基线或当前版本变化：提交冲突，不自动覆盖他人的发布。
- 响应丢失：按 operationId 和 active/审计正式记录确认结果，禁止盲目再次部署或激活。
- 发布操作中断：恢复时只继续未完成的部署阶段；不触发任务工具重放。
- currentReleases 配置迁移为初始引导后，进程重启不得把管理端已生效版本改回配置里的旧值。

### 6.3 三种不同操作

| 操作 | 新绑定/新执行绑定 | 已有正式运行 |
| --- | --- | --- |
| 新 Release 替换/解除某绑定 | 使用新的明确集合 | 保留原版本与正式事实 |
| retired（停止新增绑定） | 不再接受新引用 | 已绑定 Release 继续按当前权限运行 |
| revoked / Agent 内暂停 | 禁止后续使用 | 下个受控边界拒绝该 Skill 的后续使用，保留证据并返回明确原因 |

回退是把新执行绑定切回一个仍然完整、当前允许且实例已准备的历史 Release。操作须经当前基线校验和审计；回退不覆盖版本、不搬移已有 Run，也不能恢复已撤销权限。候选尚未生效时直接失败；已经生效后的回退必须作为新的明确操作。

实时检查复用现有 decisionHost、工具准入、grant 与执行器路径。当前 runtime-factory 对 computer_run_command 有提前返回，接入时必须检查该分支和所有脚本/包读取路径：已撤销 Skill 不得通过旧 grant 或脚本路径继续使用。不要增加 Action 的 unsafe/replayPolicy 分类。

下一次模型请求中的 Skill 正文、候选与工具投影也须反映撤权；复用既有生命周期和 Prefix Cache 规则。不能只屏蔽 load_skill 而继续提供已撤销正文。

当前权限与 policy 查询不可用时，受影响的后续调用返回可定位的授权不可核验错误，不回退到本机旧目录或无限期使用旧缓存。内容缓存只证明同版本字节存在，不能证明当前授权仍有效。

## 7. 管理端页面与接口

### 7.1 页面

- `/admin/skills`：资产列表，按来源、发布状态搜索；显示名称、发布者、可选版本、被绑定 Agent 数量。数量从正式引用推导。
- `/admin/skills/:skillId`：概览、版本、文件、依赖与使用情况。文件预览作为不可信内容渲染，不执行 HTML/脚本或包内指令。
- 上传向导：上传 ZIP → 包检查 → 元数据确认 → 发布版本。支持批量 ZIP，但逐 Skill 显示检查结果；不整体替换目录。
- Agent 详情 Skills 页：区分“当前生效”和“待应用草稿”，逐行选择精确版本，展示依赖、当前暂停状态和实际实例结果。
- 应用弹窗：显示变更版本、受影响 Agent/实例、缺口及生效范围；提交后按 operationId 查询，不用页面上的乐观状态证明完成。
- builtin 通用助手迁移完成后提供相同入口；未完成时显示真实阻塞，不提供会报 unsupported 的保存按钮。

### 7.2 提议 API

统一使用 `/v1/platform/admin` 的现有管理员身份校验；Web 服务只代理，不持有第二套资产数据库或额外运维密码。

| 方法与路径（相对管理前缀） | 职责 |
| --- | --- |
| GET `/skills`、`/skills/:skillId` | 查询资产与来源 |
| POST `/skill-drafts` | 流式上传/导入受管包，返回逐包草稿与诊断 |
| GET/PATCH `/skill-drafts/:draftId` | 获取/修改声明草稿；PATCH 要求 expectedRevision |
| POST `/skill-drafts/:draftId/publish` | 发布不可变版本；要求草稿 revision 与 idempotencyKey |
| GET `/skills/:skillId/versions`、`/skill-versions/:versionId` | 查询精确版本及文件清单 |
| GET `/skill-versions/:versionId/files?path=...` | 有界预览包内相对路径，不接受任意宿主路径 |
| PATCH `/skill-versions/:versionId/policy` | available/retired/revoked 状态与原因；CAS 与审计 |
| GET `/skills/:skillId/references` | 查询当前及历史 Release 引用，区分实例观测 |
| GET/PUT `/agents/:agentId/skill-draft` | 读取/保存完整绑定提案，要求 baseReleaseId、expectedRevision |
| POST `/agents/:agentId/skill-draft/check` | 返回字段诊断和目标环境检查；不视为执行授权 |
| POST `/agents/:agentId/skill-draft/apply` | 创建候选 Release 和部署操作；要求基线与幂等键 |
| POST `/agents/:agentId/release-rollback` | 对精确历史 Release 发起受控准备与回退 |
| GET `/operations/:operationId` | 获取部署控制端的正式状态投影 |

Agent 内即时暂停通过现有 agent-settings 更新 suspendedSkillIds；version policy 为全平台版本生命周期。内部包下载/准备回执使用现有服务身份和精确部署绑定，独立于管理员接口，不将服务凭据发给浏览器。

错误至少覆盖：version_conflict、draft_revision_conflict、binding_baseline_changed、skill_name_conflict、skill_dependency_missing/cycle、skill_version_revoked、module_contract_mismatch、runtime_requirements_unsatisfied、runtime_package_hash_mismatch、release_readiness_failed。每个错误只由负责层产生一次，附字段路径和可用修正项。

## 8. 代码划分与复用边界

| 模块 | 主要改动 |
| --- | --- |
| `packages/agentloop/src/skills/skill-declaration.ts`、包检查与编辑 schema | 优先复用现有契约；若需导出纯识别逻辑，作为环境无关公共能力，验证两端消费 |
| `packages/agentloop-local-runtime/src/service/skill-metadata-generator.ts` | 拆出纯包识别/证据建议，保留本机配置与模型选择适配；不让 Multi Runtime 依赖整个 Local Runtime 服务 |
| `apps/agentloop-multi-runtime/src/platform/skills/`（新增目录） | 资产、草稿、版本 repository，包仓储端口与文件实现，版本发布、绑定校验与迁移 |
| `src/platform/contracts.ts / registry.ts / deployment-config.ts` | AgentRelease v2、CAS 激活、一次性引导、停用策略与版本引用查询；删除触及的旧技能配置执行路径 |
| `src/platform/agent-module.ts / module-contributions.ts` | 管理型模块通过受信上下文取得已准备的 Skill 版本；删除其目录扫描/自行选择来源，保留真实模块调用约束 |
| `src/platform/runtime-factory.ts / src/runtime-host/main.ts` | 精确物化绑定，版本与依赖核验、即时授权及命令分支覆盖；复用 SkillService、RunService、标准执行器 |
| `src/runtime-host/service/router-skill-catalog.ts`、能力查询服务 | 上报实际精确版本并校验与 Release 一致；只读目录为投影 |
| `src/router/admin/`、Router persistence migrations | 管理 API、管理员权限、审计与元数据事务 |
| `web/server/admin/`、`web/admin/` | 上传代理、管理导航、元数据表单和 Agent Skills 页；替代旧全局 ZIP 配置入口 |
| `deploy/production/runtime-control.py` 及对应 helper/开发控制端 | 逐 Agent 部署、操作幂等与真实就绪，不再全局替换技能目录 |
| Report module、打包脚本与本地启动器 | 按正式绑定路径执行回调；内置 Skill 导入为资产；每次内容变化产生新 Release |

新 Report 模块包在完成资产抽取后去掉被注册库接管的 skills/ 副本及其目录发现代码，保留模块自己的 Python 支持库；构建时从同一来源登记版本，运行时只读取正式绑定。

Report 模块仍拥有领域知识、continuation、Python 支持库与业务验收；这些不是仅凭上传一个 Skill 就能获得的通用能力。绑定检查和执行器准备必须验证该依赖。管理型模块上下文中的 packageRoot 是 Runtime 推导出的受管路径，不由浏览器填写。

## 9. 一次性迁移与切换

1. **只读盘点**：枚举内核包、custom-skills、Agent 随包目录、现有 skillNames、模块选择、各 Release 和非终态 Run。当前只含名称描述的上报不足以证明旧包内容，必须取实际包与正式版本证据。输出逐项迁移清单与歧义。
2. **登记资产**：按受信来源分配命名空间；导入可核验包，缺少版本标签时生成 `0.0.0-import.<hash前缀>`。遇到同名不同内容不选边；遇到 `.env`/私有文件不直接入库，先迁到原有受管环境配置，再重建无凭据包并记录 lineage。
3. **冻结有效元数据**：仅采用包内有效声明、已确认的现有 metadata revision 或显式人工确认；不能仅因模型建议存在就当作正式版本。
4. **形成基线绑定**：以“实际存在包 ∩ 现有模块选择 ∩ 当前 Agent 授权”生成精确集合。把 `*` 展开为当时可核验集合，不授权未来新增。既有暂停/不允许关系迁成即时收窄策略，确保旧 Run 不因迁移重新获权。
5. **通用助手接入**：为新任务建立真实 general-agent 受管 Release/Deployment。保留原账号访问效果，包括当前通用助手默认可访问的人群；不改变既有 actor、工作区和旧 Run 回执。旧协议只保留历史检查；旧运行如需继续，必须先证明可在原作用域下核验版本和权限，否则明确提示不可恢复，不静默转投新版本。
6. **目标切换**：先登记并准备候选版本，校验实际包与执行器，再提交正式 active。迁移前冻结目标 Agent 的管理写入并备份；不得在仍使用旧 Skill 协议的 Host 上开放新写入口。无法安全转换的历史事实原样保留，执行入口明确报协议退役。
7. **删除旧写/执行路径**：清理 AgentSettings.skillNames、全局 custom-skills 替换入口、受管 Host 的全目录合并、模块内重复选择、同 releaseId 原地刷新、本次触及的旧 catalog 写协议。包声明解析中与本期无关的历史格式能力不顺带删除。
8. **重开核验**：重启 Router/Host 后正式绑定、当前 Release、暂停状态与历史 Run 保持一致；静态配置不反向覆盖。

迁移脚本支持 dry-run、逐项报告与幂等执行；无依据的历史版本保持未知，不补造可运行版本。元数据升级记入现有 migration ledger，历史正式记录不重写。

## 10. 分阶段开发与退出条件

| 阶段 | 交付 | 退出条件 |
| --- | --- | --- |
| P0 契约与盘点 | 类型、正式拥有者、迁移 dry-run、实例发布能力清单 | 内核包/Report/通用助手各有样本；明确全部受影响生产者与消费者；不能只确认页面 |
| P1 资产与版本 | repository、包仓储、上传草稿、元数据确认、版本与 policy API | 同版本不可覆盖、并发/幂等/中断一致性通过；共享表单和识别逻辑有真实消费验证 |
| P2 Agent 正式绑定与部署 | Release v2、绑定草稿、精确物化、逐 Agent 控制、实际回执与撤权 | 上传→发布→绑定→目标实例就绪→新任务加载形成真实闭环；失败不影响当前 Release |
| P3 应用迁移与页面完成 | 通用助手与 Report 迁移、管理页面、旧入口删除、本地启动器更新 | 两类 Agent 都能用统一入口管理；模块回调、重开和历史运行边界通过 |
| P4 业务验收与发布 | 消费方构建、真实模型/业务案例、迁移演练、实施记录 | 源码测试、真实模型、安装重启、业务验收、生产发布分别记录，缺项不得标整体完成 |

P1 可以先展示资产和版本，但不能宣称本期完成；P2/P3 的实际应用是本期必要交付。开发环境无法运行生产部署控制端时，用同一控制契约验证开发实现，并明确生产控制端仍待验收。

## 11. 验收矩阵

| 验收场景 | 必须成立的结果 |
| --- | --- |
| 上传有声明/无声明包、Finder ZIP、非法路径/符号链接/超限包 | 合法包进入草稿；坏包逐字段拒绝；不执行包内内容；两端约束同源 |
| 元数据修改、同版本重复发布、同内容重复上传、并发发布 | 执行元数据变化产生新 hash/新版本；无覆盖；幂等可读回；冲突不丢更新 |
| 平台同名资产、同 Agent 绑定同名/多版本、依赖缺失/循环 | 注册库身份分开；冲突在绑定时定位；不静默覆盖或自动选最新 |
| 同一版本绑定两个 Agent、其中一个更新 | 另一 Agent 及其实际实例内容不变 |
| 所需 MCP/Python/业务模块缺失 | 不标就绪；不扩大授权；返回真实缺口 |
| 发布准备失败、超时丢响应、并发应用、控制端重启 | 旧 active 保持；正式操作可恢复；不会重复生效或覆盖较新版本 |
| Release 1 的 Run 等待 HIL 时发布 Release 2，再恢复 | 原 Run 继续精确版本或明确报告无法恢复；不转用 Release 2 |
| retired / 全局 revoked / 单 Agent 暂停 / 用户 Agent 访问撤销 | 四者语义可区分；后续模型请求、Skill 读取、声明动作和命令执行路径均正确核验 |
| Report named-actions、空结果条件交付、continuation 的输入/输出绑定 | 采用新物化路径；业务验收、Result 来源和交付不退化 |
| 通用助手新任务与历史访问 | 新任务走受管协议；默认可访问范围不丢失；旧事实与产物可检查 |
| Router/Host 重启、回退、local source refresh | 正式版本不漂移；新内容必须新 releaseId；静态配置不能覆盖当前状态 |
| Chat Completions / Responses 与 Prefix Cache | 精确 Skill 内容正确、无重复；动态版本信息不提前破坏稳定前缀；撤权立即反映 |

优先扩展真实边界测试：`agent-skill-inventory-http.test.ts`、`agent-capabilities.test.ts`、`builtin-general-management.test.ts`、`report-agent-module.test.ts`、`report-skill-dependencies.test.ts`、`runtime-control.test.ts`、`dev-runtime-control.test.ts`。新增资产/版本事务、绑定应用与迁移用例，避免只验证内部对象形状。

涉及公共导出或 SkillService 行为时，补跑内核包/声明/加载隔离/生命周期、runtime-executor、context projection/presentation、Prefix Cache 与代理的相关回归；做 Multi Runtime、Desktop、Local Runtime 与 data-agent 的类型检查/构建及受影响关键消费路径验证。data-agent 本轮不接入云端资产库，其既有本机 Skill 行为必须保留。

真实模型验收至少覆盖：通用助手组合两个 Skill；Report 一个声明动作到正式交付；版本替换后的新任务；旧版本 Run 的恢复；撤权后的明确拒绝。使用有权访问的验收数据。不能以页面显示成功、健康检查或模型最后一句回答代替 Action/Result、加载回执和真实文件交付。

## 12. 实施记录要求

后续每阶段追加独立实施记录，列明实际变更、迁移统计、旧路径删除、失败样本、测试证据、下游消费验证、真实模型与部署边界。当前文档仅确定开发目标和契约，未执行数据迁移、依赖安装、服务重启或生产发布。
