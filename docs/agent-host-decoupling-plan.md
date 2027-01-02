# 专业 Agent 与宿主解耦重构方案

2027-01-02 · [本地实施与验证记录](verification/agent-host-decoupling/README.md) · [新任务执行指令](agent-host-decoupling-task.md)

## 1. 目标与成功标准

开发者在仓库根目录的 `agents/<agentId>/` 维护专业 Agent。Desktop 和 Multi Runtime 各自选择、装配并授权同一实现。普通 Skill 仍可单独开发和上传。以三个实际操作验收本次重构。

1. 修改视觉设计师的一项内置能力，只维护一份源码和一份模块构建清单。两端从同一候选模块读取相同的受控内容，宿主附加的适配器和策略可以不同。
2. 在没有 Multi Runtime 应用源码的独立环境中，Desktop 仍能加载和打包视觉设计师。在没有 Desktop 应用源码的环境中，Multi Runtime 仍能装配 Design 和 Report。
3. 开发普通扩展时，仍能用同一 ZIP 导入两端，绑定、执行、解绑或撤权。无需修改内核、Agent 注册或宿主业务代码。

本次只调整源码归属、构建和装配边界。沿用 [AgentModule、AgentContributions、AgentMcpAdapter](../packages/agentloop-agent/src/index.ts) 和 [Skill 绑定契约](../packages/agentloop-agent/src/capability-scope.ts)。不新建 SDK、插件框架、动态扫描器、第二份能力目录、版本切换开关或旧路径回退。不实施在线升级、跨 Agent 调度、模型策略重写或原型生成质量优化。独立仓库 data-agent 保持原位置，通用助手保留既有默认实现。用户创建的个人助手及上传的 Skill 继续作为账号数据管理。

## 2. 当前事实与基线

编写时为 `main`，HEAD 为 `5ebe2d250949f040790dc41e8f1bfd2a42f48e0a`。当前工作树还有大量已修改、未跟踪文件，HEAD 不能单独复原当前功能。以下是定位线索，实施前以当时文件和差异为准。

| 发现 | 迁移要求 |
| --- | --- |
| `apps/agentloop-desktop/src/builtin-agents.ts` 开发态读另一个应用的源码，安装态读包内 `agents/` | 开发态改用独立 Agent 来源，安装态继续只读包内清单。不要把安装目录改成源码相对路径 |
| `apps/agentloop-desktop/scripts/package-agents.mjs` 从 Multi Runtime 取注册、适配器与校验逻辑 | 由 Desktop 自己选择内置项，使用公共构建及校验接口。开发和打包消费同一份 Desktop 选择 |
| `apps/agentloop-multi-runtime/agents/registry.ts` 混合了 Desktop 专有预设、构建函数和云端服务加载；`scripts/local-agents.mjs` 又维护构建选择 | 统一每个 Agent 的构建入口。宿主分别声明启用范围和自身配置，不能借注册决定用户权限 |
| Design 的 `runtime/services.ts`、`runtime/image-jobs.ts` 直接引用 Router、部署和派发类型 | 先拆开宿主依赖。公共 Agent 代码不得反向导入任何应用，类型导入和构建脚本也要检查 |
| `src/platform/module-package.ts` 依赖平台的 `canonicalJson` 和 `PlatformError` | 提取通用模块物化与完整性校验，保持库存编码和错误语义。平台错误到 HTTP 的映射留在平台 |
| `scripts/stage-agent-modules.mjs`、`scripts/verify-agent-delivery.mjs` 依赖旧目录、平台文件和工作树检查 | 同步修改入包清单、来源检查和离线验包。现有五个包及 Design、Report、Data 三个模块的交付范围保持 |
| `.dockerignore` 采用允许清单，Multi Runtime Dockerfile 仅复制指定目录 | 核对标准镜像、overlay、Compose 挂载和发布上下文。按需收录受信文件或候选模块，排除账号、密钥、测试产物与私有配置 |

### 工作树保护

- 开始时记录工作目录、分支、提交、暂存与未暂存差异，以及迁移范围内未跟踪文件。对待移动文件记录相对路径与内容摘要，保留能还原本轮起点的局部副本。包含私有数据的内容留在原环境，不进入文档、Git 或分发包。
- 重点核对 Desktop 的 `builtin-agents.ts`、`package-agents.mjs`，Multi Runtime 的 `registry.ts`、`local-agents.mjs`，Design 的 `prototype-check.mjs`、`agentloop.executors.json`、`scripts/build.cjs`、`plan.cjs`、`ui.js`。这些文件编写时有未跟踪项。另核对 `scripts/pack-skill.ts` 和 `examples/skills/`。
- 若新任务在干净 worktree 中运行，先与原工作树对照。只带入本次依赖的已确认源码与测试差异，记录来源。不要用整仓复制、清空、强制切分支或批量暂存处理并行修改。移动前再次核验摘要，有新改动时合并保留，无法判定只暂停冲突文件。
- 先在隔离临时目录构建当前 Design、Report 候选，记录入口、库存清单、每个文件摘要、Skill 名称和既有失败。迁移后同条件比较。迁移中不要直接修改已安装模块、用户数据、真实运行目录或旧库存。

## 3. 目标布局与依赖

```text
agents/
  design-agent/        module.mjs、模块类型、skills/、业务代码、构建入口、测试
  report-agent/        module.mjs、模块类型、skills/、src/、python/、依赖、构建入口、测试
packages/
  agentloop-agent/     已有接入契约、通用装配、模块库存生成和核验
  agentloop-skills/    各 Agent 可选的公共 Skill
  agentloop/           通用执行内核
apps/
  agentloop-desktop/   本机内置选择、图标、连接预设、打包与本机装配
  agentloop-multi-runtime/  Router、Host、云端服务适配、部署与授权
scripts/               跨模块交付、验证、独立 Skill ZIP 工具
examples/skills/       可上传的独立扩展示例
```

**依赖规则**　宿主通过受信入口选择模块，模块依赖公共契约和声明的运行库。公共包不导入具体 Agent 或应用。各 Agent 不直接导入另一个 Agent。需要真正共享的功能再提取，保留专业代码的归属。共用开发验证脚本可以组合两端检查器，不能被生产模块反向引用。

**目录与发布分开**　根目录 `agents/` 是源码组织方式。优先沿用已有模块清单与打包形式。无需给每个 Agent 强制创建 npm 包或空目录。若迁移改变依赖解析，明确声明 Node、Python、浏览器和原生依赖的安装位置，验证干净构建；不要依赖碰巧存在的宿主 node_modules。保持现有包内相对路径，避免无意义地改变指纹。

### 文件归属

以下短路径以 `apps/agentloop-multi-runtime/` 为迁移起点。

| 现有实现 | 目标归属与约束 |
| --- | --- |
| `agents/design-agent/` | 迁至根目录 `agents/design-agent/`。保留模块类型、Skill、原型检查、图像工具、许可和资源。只依赖通用契约的 `image-action.ts`、`image-mcp.ts` 随模块维护，保留两端共用的受控 MCP 绑定 |
| `agents/runtime-services.ts`、Design 的 `runtime/services.ts` 和 `image-jobs.ts` | 依赖云端模型目录、派发归属、任务存储和网关的代码归 `src/runtime-host/`。如有共用业务操作，沿已有接口注入，禁止让公共模块认识 Router。保留异步生图原请求身份、状态查询、撤权及断线取回 |
| `agents/report-agent/` | 迁至根目录 `agents/report-agent/`。保留提示、规划知识、声明动作、正式 Result 承接、Python 库、requirements 与模板。维持目前宿主支持范围，不能自动为 Desktop 开启 Report |
| `scripts/package-design-agent.ts`、`package-report-agent.ts` | 模块专属构建函数和资源清单随各自源码维护。两端复用同一构建函数。保留已有 npm 命令名称与参数含义，直接指向新入口，核对默认输出位置和工作目录 |
| `agents/registry.ts`、`scripts/local-agents.mjs` | 每个模块只有一个可信构建定义。Desktop 的图标、预设与预装范围归 Desktop，云端节点选择与服务装配归 Multi Runtime。复用既有声明，避免第二份手抄能力表。不得从用户配置导入任意可执行路径 |
| `src/platform/module-package.ts` | 将无关宿主的库存物化与校验放进 `@zhujun/agentloop-agent` 的明确导出。复用精确的规范序列化，保留路径、链接、私有文件、额外文件、篡改和入口校验。不要上移整个平台 contracts |
| `scripts/package-data-agent.ts` | 沿用外部源码与信任边界，改为调用同一公共校验。跨项目交付入口不得要求安装 Multi Runtime 应用源码 |
| `tests/` | 领域算法、原型检查、技能资源与独立包测试随 Agent。装配、认证、数据库、MCP 连接、路由和用户下载留在各宿主。混合测试按实际依赖拆分，保留测试覆盖和原命令可达性 |

## 4. 推荐实施顺序

| 批次 | 动作 | 通过条件 |
| --- | --- | --- |
| P0 基线 | 核对并保护工作树，生成迁移清单与候选包。索引源码、动态 import、脚本、测试、Docker、发布清单和文档。补结构测试，先在旧布局复现耦合 | 已知旧依赖与原有测试结果可复查，未跟踪的功能文件全部有去向 |
| P1 公共打包 | 提取库存生成和校验，同步所有调用方、构建顺序和交付脚本 | 旧库存可以被新实现核验，恶意或损坏库存继续拒绝，纯路径迁移的产物差异有解释 |
| P2 业务与适配拆分 | 先在当前结构分离云端服务，再迁入根目录。每个模块迁移时同时更新生产、测试和构建引用 | Design 与 Report 可脱离两个应用独立构建、加载和 prepare。模块及其类型没有反向引用 |
| P3 双端消费 | 收敛注册与选择，改造 Desktop 开发及打包路径、Multi Runtime 本地构建及受管装配、镜像和独立交付 | 预装范围不变，受管选择含显式空集不被默认项覆盖；两端不依赖对方应用源码 |
| P4 回归与清理 | 验证用户路径、隔离、历史和回退。更新现行指南、npm 命令与架构约定，移除确认已迁完的旧文件 | 不保留旧路径的转发、双读或重复副本。历史记录不改写。证据明确列出失败、未测及原因 |

每批结束检查 diff 与文件清单。批次是验证点，无需逐批等待用户确认。未授权提交时保留工作树变更，无需创建阶段提交。

## 5. 验收矩阵

| 范围 | 最少应获得的证据 |
| --- | --- |
| 依赖边界 | 自动检查静态导入、类型导入、动态加载、构建入口与资源路径。在隔离临时目录验证独立运行，不在原仓重命名或删除宿主来模拟。独立打包与加载能捕获字符串拼接和传递依赖。测试允许比较双端界面，生产路径不例外 |
| 模块与库存 | 构建前后核对入口、文件集、摘要、依赖和许可。没有内容变化时库存保持一致；必要差异逐项解释。旧库存、越界、符号链接、篡改、额外文件、目录同名冲突均覆盖 |
| Desktop | 开发态和打包态均验证通用助手与视觉设计师，个人助手及账号隔离、撤权、重开不回退。原型坏稿拒绝、修订、正式下载及字节一致性，MCP 生图受控取回。区分打包模块测试和完整客户端安装 |
| Multi Runtime | 验证通用池、Design、Report，多实例和同节点隔离、实际绑定、默认与显式空选择、停用撤权、新旧实例及历史任务。验证 Router 与 Host 库存一致、Report 取数与空结果、异步任务断线取回。核对镜像实际包含的文件 |
| 可上传 Skill | `npm run pack:skill` 仍可用；同一个 color-contrast ZIP 在两个临时宿主上走到真实脚本回执。普通文字失败、大字通过；未授权不得执行。上传扩展不触发内置模块改造 |
| 外部应用 | 检查 Data 模块打包、五包交付与离线核验。可访问相邻仓时核对真实消费者类型或候选加载，不改其工作树和已安装版本。不可用时标明哪一段尚未验证 |
| 历史案例 | 保留 `c4361a13` 与 `11034ea7` 对应的拆分操作、断言、重复 ID、失败修订、金额与正式交付回归。使用脱敏测试，不重放旧 Run，不把人工修订算作模型自主完成 |

### 可复用命令

从仓库根目录执行，先核对当前 npm scripts 和本机依赖。下列为迁移前可定位的入口，迁移后让既有命令能覆盖迁出的测试，并补上新的独立模块及边界测试。按组记录前后结果，不用全仓已有失败掩盖新增回归。

```sh
npm run build
npm run typecheck
npm test --workspace @zhujun/agentloop-agent
npm run test:design-agent --workspace agentloop-multi-runtime
npm run test:report-agent --workspace agentloop-multi-runtime
npm run test:local-runtime
npm run test:desktop
npm run test:multi-runtime:contracts
node --test scripts/pack-skill.test.ts
node --test --test-name-pattern='portable Skill ZIP' apps/agentloop-desktop/tests/desktop.test.ts apps/agentloop-multi-runtime/tests/skill-assets.test.ts
(cd apps/agentloop-multi-runtime && node --test tests/module-package.test.ts tests/agent-runtime-factory.test.ts tests/agent-shared-host.test.ts tests/agent-capability-isolation.test.ts tests/agent-skill-inventory-http.test.ts tests/local-agents.test.mjs tests/skill-assets.test.ts)
```

镜像、托盘安装、真实供应商和外部业务数据分别说明验证范围。没有授权时使用本地临时实例和合成数据，不调用付费模型、真实生图或私有账套，不重启用户服务，不发布。涉及共享契约改动时按 [AGENTS.md](../AGENTS.md) 追加真实消费者验证。

## 6. 交付与回退

最终交付源码、自动化边界测试、更新的 [Agent 研发标准](agent-development-standard.md) 和 [Skill 开发指南](skill-development-and-integration.md)，以及 `docs/verification/agent-host-decoupling/README.md`。验证记录包含基线、文件迁移映射、前后库存差异、测试命令和结果、实际运行范围、未验证项及回退说明。

回退以本轮开始时的代码、清单与构建组合为单位。保留旧运行、存储、版本回执与授权事实，不把旧路径重新做成常驻分支。若发现业务行为变化，先定位到对应批次，保留并行修改，只修正本轮造成的差异。
