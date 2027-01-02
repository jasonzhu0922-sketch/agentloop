# 专业 Agent 与宿主解耦验证记录

[提交后实模认证](live.md) · [重构方案](../../agent-host-decoupling-plan.md) · [执行指令](../../agent-host-decoupling-task.md) · [逐文件迁移清单](migration.tsv) · [Agent 研发标准](../../agent-development-standard.md) · [Skill 开发指南](../../skill-development-and-integration.md)

P0–P4 在本地工作树和隔离环境实施。Design、Report 可脱离应用构建，Desktop 与 Multi Runtime 分别只带自身源码即可装配所需模块。双端专项通过。额外内核回归有一项失败，平台专项有一项 PostgreSQL 跳过，详情见下文。此处为首次离线验证时的状态。后续已本地提交并执行实模认证，详见上方链接。未发布或重启常驻服务。

## P0　现场与迁移范围

起点为 main 的 `5ebe2d250949f040790dc41e8f1bfd2a42f48e0a`，macOS、Node 26.0.0、npm 11.12.1。启动时暂存区为空，按文件展开有 106 项修改、3 项删除、51,429 个未跟踪文件。先保存工作树状态、差异、摘要和迁移源文件，再按移动时实际内容核对。工作树存在并行修改，HEAD 无法独立还原启动现场。原有标准打包工具和示例的七份文件摘要不变。没有清理其他任务的文件、缓存或原有验证记录。

清单记录 223 个原路径、主要去向及启动时与验收时的文件 SHA-256，其中 204 个字节不变。涵盖原 Multi Runtime 的 217 个 Agent 文件、3 个打包脚本、公共库存实现和 2 个整文件迁移的 Report 测试。原未跟踪的原型检查、Skill 执行器、计划、构建和界面脚本均包含在内。清单按文件移动统计，拆分和原地修改另列如下。

| 阶段 | 代码与责任归属 |
| --- | --- |
| P1 公共库存 | [module-package.ts](../../../packages/agentloop-agent/src/module-package.ts) 与公共包 index 导出 `canonicalJson`、`materializeExternalModule`、`verifyExternalModule`。保留 v1 规范编码和契约错误语义。平台继续处理发布策略和 HTTP 映射。公共包测试承接通用库存检查。 |
| P2 专业模块 | [Design](../../../agents/design-agent/package.ts) 与 [Report](../../../agents/report-agent/package.ts) 各一份构建定义，连同模块、类型、资源、许可、专业 Skill 和 Report Python 迁至根目录。Design 的 image-action 和 image-mcp 随模块，公共 Skill 仍来自 agentloop-skills。根依赖、锁文件、agents/tsconfig.json 和 npm 脚本同步更新。 |
| P3 Desktop | 原混合 registry 的本机部分归 [builtin-agents.ts](../../../apps/agentloop-desktop/scripts/builtin-agents.ts)。开发加载和 package-agents 共用内置选择、图标与连接预设。安装态只读包内 agents/registry.mjs。保留通用助手和视觉设计师，未给 Desktop 开启 Report。 |
| P3 Multi Runtime | [workspace-agents.ts](../../../apps/agentloop-multi-runtime/src/runtime-host/workspace-agents.ts) 选择受信构建来源，local-agents 先验库存再加载。runtime-host/runtime-services.ts 和 design 下的 services、image-jobs 负责云端服务、派发与网关任务。选择与实际授权分开，显式空集保持为空。 |
| P3 交付 | [Data 打包器](../../../scripts/package-data-agent.ts)、stage-agent-modules 与 verify-agent-delivery 脱离应用源码。保留外仓边界和正式交付的洁净检查。两个 Dockerfile、.dockerignore、宿主脚本、示例和现行文档同步更新。 |
| P4 测试 | 两个宿主混合模块测试中的领域部分拆至 agents 下各自的 tests/module.test.ts，Design 共用用例数据在 tests/fixture.ts。装配、授权、MCP、路由、数据库、下载留在宿主。原 test:design-agent、test:report-agent、test:full 继续覆盖迁出测试。新增 [依赖与隔离测试](../../../scripts/agent-boundaries.test.mjs)。 |

旧结构运行边界测试能复现 Desktop 和交付脚本依赖 Multi Runtime。迁移后检查源码、类型、动态路径、资源、构建入口和公共包依赖。四个临时目录分别模拟无应用、只有 Desktop、仅打包产物和只有 Multi Runtime。仅在临时 Design Skill 追加同一标记，验证构建、核验、加载、prepare、两端库存一致、打包后可见性、显式空选择以及非法来源拒绝。没有增加旧路径转发、目录扫描注册、切换开关或额外状态。通用助手、个人助手和外部 data-agent 的归属不变。

## P1–P3　库存与可复现性

两模块入口均为 `module.mjs`。以下为库存文件 SHA-256，区别于清单中的单文件摘要。旧候选经过公共实现核验，移动前后相同输入的库存逐字节相同，原 workspace CLI 复验一致。最终两个候选的 206 个文件逐个对照源码摘要。

| 模块与取样点 | 文件数 | 库存 SHA-256 |
| --- | ---: | --- |
| Design 启动 | 27 | `ad29307383ed2a6495d9ecae91aed00418c3b6ebb3dc5dc11d0bdaf59be5b481` |
| Design 移动前及刚迁移后 | 27 | `3343db99e1f5a8a98b92491774ce57d357515b753854e205b18c387513562907` |
| Design 最后复验 | 27 | `e50905fc35cdc1c5e418174ee865ee426838c93730194931188380243d251d7d` |
| Report 启动至最后复验 | 179 | `a0d86d63b6e254928d670b4feef33052efb35ef9d2b20e4a749a81d66260b4da` |
| 外仓 Data 离线候选 | — | `e41befbd4ba520f83441c44398c605664739822010169c264303539860a1638f` |

- Design 自带 ui-ux-pro-max、canvas-design、vector-illustration、design-export，另选内核 frontend-design。移动前并行更新了 prototype-check.mjs 及 ui-ux-pro-max 的 SKILL.md、scripts/ui.js，故补取移动前基线。移动后该 Skill 的 SKILL.md、agentloop.executors.json、agentloop.skill.json、scripts/build.cjs、scripts/ui.js 再次更新，保留并重验新版本。并行测试和说明文件变动不进入模块库存。历史实模说明不计作本次验证。
- Report 自带 banned-supplier-report、company-accounts-export、enterprise-info-query、hr-report、prepay-overdue-report。Python、requirements、模板和 Skill 内容保持一致。原 package:design-agent 与 package:report-agent 从 Multi Runtime workspace 执行时，默认输出仍为该工作区的 data/<agentId>/releases/。
- 库存回归覆盖入口、越界、符号链接、目录冲突、额外文件、私有状态、篡改、错误清单及依赖变化。模块可装配不授予用户执行权限。

## P4　命令与结果

以仓库根目录为起点。各组有交叉，不能累加。基线未指定 Chrome 和 Report Python 时有条件跳过。最终复验使用本机 Chrome 和已有专用 Python 环境。

| 命令 | 迁移前 | 迁移后 |
| --- | --- | --- |
| `npm run build`、`npm run typecheck` | 通过 | 通过，包含独立 Agent 类型检查 |
| `npm test --workspace @zhujun/agentloop-agent` | 6/6 | 9/9 |
| `npm run test:agents` | 旧结构边界检测失败 | 19/19 |
| `npm run test:design-agent --workspace agentloop-multi-runtime` | 首次 19/20，重新构建后 20/20 | 20/20 |
| `npm run test:report-agent --workspace agentloop-multi-runtime` | 18/18 | 26/26 |
| `npm run test:local-runtime` | 149/149 | 149/149 |
| `npm run test:desktop` | 271 通过，8 跳过 | 279/279 |
| `npm run test:multi-runtime:contracts` | 107 通过，2 跳过 | 109/109 |
| 下方 Multi Runtime 七文件专项 | 41 通过，1 跳过 | 41/41，通用库存检查迁入公共包 |
| `node --test scripts/pack-skill.test.ts` 及下方 ZIP 专项 | 各 2/2 | 各 2/2 |

Design 首轮基线出现两次额外自动登记，重新构建后原断言通过。没有为此更改内核登记策略。以下为环境和其他专项命令，按顺序对应 ZIP 2/2、Multi Runtime 41/41、管理与注册 23/23、平台 37 通过且 1 跳过、Python 18/18 和 22/22、内核 57/58。

```sh
export AGENT_BROWSER_TEST_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export REPORT_MODULE_PYTHON="$PWD/apps/agentloop-multi-runtime/data/report-runtime-python/bin/python"
node --test --test-name-pattern='portable Skill ZIP' apps/agentloop-desktop/tests/desktop.test.ts apps/agentloop-multi-runtime/tests/skill-assets.test.ts
(cd apps/agentloop-multi-runtime && node --test tests/module-package.test.ts tests/agent-runtime-factory.test.ts tests/agent-shared-host.test.ts tests/agent-capability-isolation.test.ts tests/agent-skill-inventory-http.test.ts tests/local-agents.test.mjs tests/skill-assets.test.ts)
(cd apps/agentloop-multi-runtime && node --test tests/{agent-runtime-factory,builtin-general-management,agent-skill-inventory-http,agent-platform,agent-config-migration,platform-directory-registration}.test.ts)
(cd apps/agentloop-multi-runtime && node --test tests/{agent-platform,agent-authorization,platform-model-catalog,agent-platform-http,agent-platform-process,prompt-prefix-proxy}.test.ts)
"$REPORT_MODULE_PYTHON" -B agents/report-agent/tests/report_mcp_client_test.py
"$REPORT_MODULE_PYTHON" -B -m unittest discover -s agents/report-agent/skills/hr-report/tests
node --test packages/agentloop/tests/{goal-driven-contract,prefix-cache-contract,history-prefix-contract,runtime-executor}.test.ts
```

**未通过项。** [goal-driven-contract.test.ts 第 43 行](../../../packages/agentloop/tests/goal-driven-contract.test.ts#L43) 期望“写简单一点”与空 fileRequests 触发 `/taskIntent/deliveryChangeQuote` 诊断。用 `git show HEAD:packages/agentloop/tests/goal-driven-contract.test.ts` 取原测试针对同一当前内核复验，原断言同样失败。本次只改该文件第 51 行 Report 资源路径，对应测试通过。未放宽断言或调整用户意图语义。该对照不能证明干净 HEAD 的内核结果。平台目录并发更新和加密旧版本重开用例因无独立 PostgreSQL 环境跳过。未运行全仓所有测试。

### 实际业务覆盖

- Desktop 验证开发和包内装配、默认与个人助手、账号隔离、撤权和重开。原型使用真实浏览器、沙箱、登记与下载，核对长度、SHA-256 和 registration.versionId。脱敏用例覆盖 c4361a13 与 11034ea7 的操作拆分、34 项检查、重复 ID、错误金额、坏稿拒绝和修订。未重放历史 Run，测试修订不计作实模自主完成。
- Multi Runtime 验证通用池、Design、Report、同节点和多实例隔离、Router 与 Host 库存、默认与显式空选择、停用撤权及历史绑定。生图用模拟 MCP 与网关验证授权、同一任务断线取回、重开、错误范围、非法图像拒绝和正式交付。没有真实付费生图。
- Report 使用合成数据和真实 Python 执行器，覆盖已准入 Result 直接承接和工作变更承接、XLSX 可读性、空结果、明确空 CSV 与 DOCX。检查 Chat Completions 和 Responses 请求、前缀布局和授权变化。模型决策采用测试替身。
- `npm run pack:skill -- examples/skills/color-contrast <新路径.zip>` 两次打包后 cmp 一致，SHA-256 为 `d5d6dcff153f72ed2079b5501841e469dcf366fe81d51a669d9c412014db014c`。同一示例 ZIP 在两个临时宿主绑定并执行真实脚本，回执对比度 4.4781，普通文字 AA 未通过，大字通过。覆盖未授权拒绝与解绑、撤权。

### 外部 Data 与五包离线验证

相邻 data-agent 主工作树有未提交变更且缺少 src/data-agent-module.ts。只读使用其已有干净适配工作树，版本 `116dd5f558b3259bbced1dde61d810811708e507`。执行 `node scripts/package-data-agent.ts <适配仓> <临时输出>`。在临时目录用 `npm pack --ignore-scripts` 制作 agentloop、agentloop-agent、agentloop-resolver-default、agentloop-planner-default 和 agentloop-skills 的验证包，配合候选清单执行以下命令。

```sh
npm install --package-lock-only --offline --ignore-scripts
npm ci --offline --ignore-scripts --no-audit --no-fund
npm ls --depth=0
npm test
```

实际调用 scripts/verify-agent-delivery.mjs，最后一版 Design、Report、Data 均通过，含 Data 授权、错账号和撤权。适配仓源码隔离副本绑定五包，`tsc -p tsconfig.json` 通过，`node --test tests/planning-guidance.test.ts` 4/4。没有修改外仓工作树或已有安装。保留 pack-agent-delivery 与 stage-agent-modules 的正式来源洁净检查。当前工作树未提交，未制作正式交付版本，未验证相邻主工作树。

### 镜像和部署边界

在隔离白名单构建上下文加入无敏感内容的排除测试文件。执行以下构建，并用 `docker run --rm --network none` 分别检查最终文件系统、构建、库存核验、动态导入、prepare 与云端适配加载。

```sh
docker build --target application -f apps/agentloop-multi-runtime/Dockerfile --build-arg NPM_REGISTRY=https://registry.npmjs.org .
docker build --build-arg RUNTIME_HOST_BASE_IMAGE=agentloop-multi-runtime:runtime-baseline-local -f apps/agentloop-multi-runtime/Dockerfile.runtime-host-overlay .
```

标准 application 阶段 `5a2080d6a643` 和本机 overlay `aea47da7d5c2` 均通过。容器可见路径没有 Desktop 源码、旧模块目录、私有配置和测试占位文件，库存与最终候选一致。补齐 Local Runtime 与共享会话界面依赖。Compose 仅核对挂载，发布脚本使用 git archive，应在所有迁移文件进入同一版本后重新验证。未启动 Compose、从零重建完整系统工具层或安装完整 Desktop 客户端。

**旧基底不得用于分发。** 本机 runtime-baseline-local 原有 .env、config/llm-providers.json 和 data 路径，仅检查存在性。overlay 替换了应用目录，旧镜像下层仍可能含私有文件。正式构建须使用干净基底并复核镜像层。未调用真实供应商、访问私有账套、推送镜像或执行生产部署。

## 回退与保全

1. 先按清单对比当前版本、验收摘要、启动时副本和移动前副本。工作树一直存在并行编辑，尤其是 Design 的 Skill、原型和测试。保留后续编辑，差异逐文件三方合并。启动现场和日志在本机临时目录 `/tmp/agent-decouple.LeDztboY`，临时文件不保证长期保留，切勿把其中工作树快照打进交付包。
2. 若需回退，在隔离副本中成套恢复对应模块源码、公共库存实现和导出、两宿主装配、脚本、依赖锁、镜像及测试入口，包含原未跟踪文件。核对内容后再替换受影响文件，避免整树重置、批量清理或只恢复 HEAD。只在确认后处理此次新增且无后续修改的文件。
3. 重新构建并复核同输入库存、两端绑定、撤权、正式下载和历史重开。保留已存 Run、Result、版本回执和当前授权，不恢复已撤权限，不删除或重放历史动作。无需引入常驻兼容分支。
