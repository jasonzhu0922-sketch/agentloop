# 同节点 Agent 能力隔离与统一执行器验收

本地分支 `codex/agent-capability-isolation`，起点 `b2c65ba5ef26cfe3874d748442b1f754957d49b5`。最终制包源码 `764b355d806c53774ba130bf2bcc7b20d2c3f3d6`。Data 使用独立 detached 工作树 `116dd5f558b3259bbced1dde61d810811708e507`，无源码改动或新提交。仅使用合成身份、临时存储和本地服务。未触碰常驻服务。范围见[交接](../../agent-capability-isolation-handoff.md)。

## 变更和反例

[最初的七项失败及字段盘点](baseline.md)记录在 e6b02c3b。下表列最终版本的复验，测试命令在文末。基线反映夹具中的行为，不能据此断言过去发生过真实泄漏。

| 批次 | 风险与决定 | 复验 |
|---|---|---|
| P0 · 5fe831c6 | 移除公共 MCP 文件继承、实例间共享已加载工具和无选择的目录合并。服务先与 Agent 绑定取交，再按原生操作过滤 | Router 缺配置或 404 无公共握手，错误和非法响应不回落。Local 未选发现从有到零，共享服务从一次发现到两个实例各一次。A 从 8 个操作变为 3 个，B 保留自己的 3 个 |
| P0 · 5fe831c6 | 受管 Release 的版本和摘要、普通模块的来源选择产生唯一包绑定。存储目录只做防写保护，调用时按已激活根授予读取 | 云端选择 1 个包从返回 3 个降为 1 个。Local 显式空不返回 hidden 或 personal。三种来源同名可分开绑定，重名歧义、缺目录、替换包或声明不一致被拒。共享目录不随单实例清理，沙箱不能读取未激活兄弟包 |
| P1 · 4b7094f1、cd7ac2c7 | 复用现有 DecisionHost、授权版本、规划上下文和 Action。模型发送与供应商重试分开复核。握手后、业务调用前再次核对主体与精确请求头 | Local 撤权后模型请求由 3 降为 1，B 继续。云端两协议详见下表。撤销再恢复、端点变更及密钥轮换均不能使旧服务凭证重新有效。缺少动态属性、伪造绑定及错账号拒绝 |
| P2 · 321940b7、cd7ac2c7 | 管理端与 Desktop 用完整部署身份读取已配置、已发现及不可用原因，移除公共挂载和启动文件。保留无版本证据时的未知状态 | 真实 Chrome 与管理 API 验证选择、保存、刷新、撤销和旧 Run 控制。Desktop HTTP 验证切换、重开、撤权后清空旧目录及连接，另一个助手范围不变，跨账号读取拒绝 |
| 补测 · 20a43e00 | Report 旧夹具未提供授权复核端，旧断言期待下游报告缺依赖。拒绝初始和当前授权标记都缺失的请求 | 独立核对当前标记、撤销和重新绑定。缺 report_data.call 时管理端指向具体依赖，模型不见该 Skill，强行选择被拒，业务调用为零 |
| 执行器 · d1ec4d93 | 收拢两套工厂、安装脚本、Python 清单及云端沙箱外命令预检。修正 Desktop 解析符号链接丢失虚拟环境入口、增量镜像落后于完整镜像 | 真实后端验证版本与驱动，旧 Node、空版本证据、缺命令或模块、错误实例、transport 拒绝均阻止启动。安装清单和两份镜像声明有一致性回归 |
| 续跑 · 764b355d | 新增反例中版本未变但实时撤权时，advance 仍可推进，resume 会将 ready 改回 waiting。核验提前到消费检查点和恢复证据之前 | 版本变化及两种动态拒绝均在原状态停止。无新增模型请求，已提交的读取仍只有一次。竞争续跑只有一个成功，未知工具效果保留等待核对 |

### 授权和依赖

- 身份仍为协议 2 的 runtimeId、agentId、releaseId、storageDomainId。Router 仍是服务定义及密钥的持有方。AgentSettings.mcpBindings 按服务 key 绑定原生 toolAllowlist。首次未配置、空数组和操作列表为空均不加载。更新省略字段保留原选择。显式名称只覆盖所列操作，单独的星号包括未来操作，均受服务允许和禁止清单限制。能力标签只用于规划。示例见[配置](../../../apps/agentloop-multi-runtime/README.md)。
- Local 与 Desktop 的受信宿主通过 agentAccess 按运行实例给出单调 revision、mcpBindings、skillNames 和 connectorConnectionIds，Desktop 另按账号隔离。每次权限变化须递增，包括恢复。无回调时，原个人助手保留该账号个人配置和 Skill，扩展助手不继承个人目录或服务。固定 serviceConnectionIds 只路由服务来源，不能授权 MCP。秘密不经浏览器或模型补填。
- 独立 Skill 缺必需服务、原生操作或能力时从可用目录剔除。受管 Release 和模块缺必需项则该实例不就绪。可选依赖不阻断独立任务。模块不再默认获取整份物理目录，须声明 skillSelection 或消费受管绑定。运行时仍核对授权和精确版本。
- 旧模型请求由当前授权拒绝，新增和恢复的选择需重新装配实例。管理目录展示已装载项目和配置差异，受理、模型调用、执行及正式发布仍由各自边界独立核验。未增加规划模型、审批阶段、工具身份参数或独立授权账本。

## 实际发送、上游和交付

[双协议入口](../../../apps/agentloop-multi-runtime/tests/agent-capability-isolation.test.ts)使用真实 RunService、实际 Chat Completions 和 Responses HTTP 请求、可控模型响应及 HTTP MCP。两实例共用节点和 SQLite，Router 集成服务通过进程内 fetch 桥接。另有真实 Router、Host、账号及浏览器 HTTP 组。Local 同节点单测使用受控 fetch，Desktop 同节点目录验证使用回环 MCP。未用真实付费模型。

每种协议各跑以下六组。每组发现 left、right 各一次，shared 两次，未绑定服务零次。A 只获 shared/read，B 只获 shared/export，均不获 future。两边同名 Skill 使用不同包。Resolver 和 Planner 均未收到执行 schema 和 Skill 正文，Planner 有本方短目录，Execution 有本方正文与许可 schema。对方操作、正文、回执及未绑定标记在所有请求中均未出现。代理与上下文测试另核对布局、原生工具配对及旧代理降级。

| 时点 | A 收到的模型请求数 | A 业务调用 | A 正式记录 |
|---|---:|---:|---|
| 正常 | 4 | 1 | Resolver、Planner 各 1，Execution 2，含加载和工具共 6 个成功 Action |
| Resolver 后撤 MCP | 1 | 0 | 下次发送前停止 |
| Planner 后撤 Skill | 2 | 0 | 不发送执行请求 |
| 执行请求后撤账号 | 3 | 0 | 工具 Action 为 TOOL_POLICY_DENIED，Host 读取拒绝，数据库核对非完成。夹具授权回调抛普通异常，后续模型 Action 记录 INTERNAL_ERROR |
| 已生成调用前撤操作 | 3 | 0 | 工具 Action 为 FORBIDDEN |
| 首次执行请求返回 503 并撤权 | 3 | 0 | 重试发送前 FORBIDDEN |

B 每次均为 4 份请求、一次业务调用并正式发布。正常链路核对 Action.result_ref、RuntimeResultRepository 的 producer.actionId 和工具名、原生工具输出、run_outcomes 的 published 和最终标记。记录仅保存计数和状态，未测供应商 token 或命中率。

- R1 同时托管 General 和 Report，R2 使用相同 Report 包。原派发键找回相同 Run，错绑定拒绝，HIL 重开后旧请求仍在。SQLite 和临时 Redis 的版本漂移均在回答前拒绝，回到原绑定后有效回答继续。未知派发只允许原键、原实例核对，未绑定预约和未知工具效果没有自动重放。
- Report 直接和变更方法两条路径各消费一次列表结果、登记一个 XLSX。核对正式来源、读取内容 SHA-256、工作表首行合成编号和名称以及唯一 terminal.delivery_committed。Design 无图服务仍可用独立能力，实际 PNG 动作、登记和 Host 产物通过。Desktop 真实 Chrome 页面读取和跳转后的保存结果可导出、下载，跨账号请求被拒。
- 统一入口与扩展设置见[执行器基线](../../../apps/agentloop-multi-runtime/RUNTIME_HOST_BASELINE.md)。本次沙箱 Node 26.0.0、Python 3.12.8，SQLite 内存库查询通过。显式声明 psycopg、psycopg_pool、pymysql 和 sqlglot 后导入通过。以临时 PostgreSQL 16、回环随机端口、一次性合成账号完成沙箱只读事务。验证结束停止临时进程。驱动检查不授予数据库访问权限。自定义远程 transport 仍由宿主负责，未接入真实远程执行器。

## 升级、预演和恢复

1. 先停止新派发并排空可收尾的 Run，保留未决回执和原控制路径。为同一时点保存 Router、身份库、各 Runtime 热状态与历史、实例配置、模块清单、不可变包、工作区、归档及对应密钥版本。Desktop 单独保留原账号目录和密钥库。SQLite 使用一致性备份，预演只针对副本。下列变量指向隔离路径。
2. 单助手配置沿用原迁移工具。第一条只预演，第二条向新目录写入，原配置不覆盖。预演不执行模块代码。已存在相同输出时幂等，缺归属、容量冲突或不同内容拒绝。核对每个旧 Host、Release 与 serviceConnectionIds。
3. 对已生成的 v2 配置及旧公共 MCP 文件做配对检查。工具只列实例与服务 key。公共文件只能证明安装，须在 Router 单独登记服务并逐 Agent 核准原生操作。没有旧文件时跳过该文件检查。旧未明归属的 Skill 目录逐包确认来源、摘要和发布选择。

```sh
M=apps/agentloop-multi-runtime
node "$M/scripts/migrate-agent-config.ts" "$OUT" "$PLATFORM" "$HOST_A" "$HOST_B"
node "$M/scripts/migrate-agent-config.ts" --apply "$OUT" "$PLATFORM" "$HOST_A" "$HOST_B"
node "$M/scripts/preview-host-capabilities.ts" "$OUT/host-r1.json" "$LEGACY_MCP"
node --input-type=module -e '
import { SqliteConnection } from "@zhujun/agentloop"
import { migrateAgentMcpBindings } from "./apps/agentloop-multi-runtime/src/router/persistence/state-migrations.ts"
const db = new SqliteConnection(process.argv[1])
try { console.log(JSON.stringify(await migrateAgentMcpBindings(db))) }
finally { await db.close() }
' "$SQLITE_COPY"
```

4. 检查 affected 与 reviewSkills。旧 mcpServerKeys 的显式服务选择按原语义转为星号，显式空仍为空。原来没有配置的保持无服务。旧目录缺摘要或来源证据时，核实后生成新 Release，禁止覆写不可变历史。混合字段、重复项、并发修改和不完整证据先修正再重试。Router 启动迁移 router/0014_agent_mcp_bindings 在事务中逐行比较旧值并更新 revision。SQLite 第二次写入中断和临时 PostgreSQL 事务中断均验证回滚、重试、再执行零变更。
5. 配套更新 Router、Host、Web 和本机消费方，避免旧 Host 保留文件继承。先核对新目录和撤权，再接单。旧 Run 由原绑定读取。旧 HIL 或技术检查点缺少当前必需的版本证据、授权失效或版本不符时拒绝，保留记录，禁止重放。回退要隔离新写入并成套恢复上述匹配快照和代码，重新对账，保留此后已发生的撤权，不能只回退一个二进制或直接复用旧授权。这里只演练了临时存储和隔离 Data 的恢复，未执行生产切换。

## 复验命令与计数

使用 Node 26.0.0、锁文件、独立 Report Python 3.12.8 环境和本机 Chrome。根目录执行以下命令，要求允许本机回环、临时进程和标准命令沙箱。分组有重复，不累加。按需在外层环境设置 REPORT_MODULE_PYTHON、REPORT_EXPORT_TEST_PYTHON 和 AGENT_BROWSER_TEST_CHROME。未设置时的跳过不能计为通过。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm run build
npm run typecheck
npm test --workspace @zhujun/agentloop-agent
npm run test:multi-runtime:contracts
npm run test:local-runtime
npm run test:desktop
npm run test:report-agent --workspace agentloop-multi-runtime
node --test apps/agentloop-multi-runtime/tests/{platform-integrations,agent-skill-inventory-http,agent-runtime-factory,builtin-general-management,skill-assets,agent-capabilities,agent-platform-http,agent-platform-process,agent-authorization,prompt-prefix-proxy,account-export-delivery,design-agent-module,report-agent-module,agent-module-contract,user-management,runtime-control,platform-model-catalog,isolated-artifact-catalog,planning-input-attachments,admin-run-tracking}.test.ts packages/agentloop/tests/{context-projection,context-presentation,runtime-executor,prefix-cache-contract,history-prefix-contract}.test.ts packages/agentloop/tests/{mcp-execution-headers,execution-owned-recovery,recovery-method-boundary}.test.ts apps/agentloop-multi-runtime/tests/integration-settings-browser.test.mjs apps/agentloop-multi-runtime/tests/{agent-capability-isolation,agent-config-migration}.test.ts
node --test packages/agentloop/tests/{execution-checkpoint,initial-planning-boundary,single-execution-entry,startup-protocol-reconciliation,run-input-decision-recovery,result-read-recovery,recovery-result-handoff,planner-capability-recovery,recovery-transcript,source-evidence-recovery,candidate-recovery-chain,calculation-recovery}.test.ts
```

| 组 | 最终结果 |
|---|---|
| 构建、类型检查、git diff --check | 通过 |
| Agent、云端契约、Local、Desktop | 6/6、109/109（30+12+5+2+51+9）、149/149、272/272，均零跳过 |
| Report 专项 | 18/18 |
| 扩展组（含 Design、真实管理浏览器、模型代理、上下文、MCP 和执行器） | 231 项中通过 230，PostgreSQL 条件项跳过 1，随下组实跑 |
| 临时 PostgreSQL 16 | PLATFORM_MODEL_TEST_DATABASE_URL 指向独立临时库，重跑 platform-model-catalog.test.ts 和 local-report-hosts.test.mjs 共 12/12，含并发和重开。另验 0014 和沙箱只读事务 |
| 临时 Redis | AGENTLOOP_TEST_REDIS_URL 指向独立本机 Redis，AOF 开启，重跑 agent-runtime-factory.test.ts 共 6/6，含 SQLite 与 Redis 重开 |
| 检查点、初始规划、历史协议与恢复专项 | 113/113 |
| Data 安装后类型检查和业务套件 | 通过，608/608，零跳过 |

### 候选包与下游

`agent-capability-isolation.tgz` 的 SHA-256 为 `ba6e67c7b733f80a910eaab9491d99f5c72cc54d0c8b8b537e4804f9f446cd16`。交付物含五个 npm 包、Report、Design、Data 三份模块、模块与源码摘要、锁文件和自检入口。General 在 Agent 包内。未带 node_modules、Python 发行版、账号和密钥。五个包均沿用 0.1.0，消费时以 delivery.json 的 SHA-256、来源提交和实际安装位置核对。复建步骤如下，CANDIDATE 为尚不存在的绝对路径，DATA 为指定独立工作树。

```sh
export npm_config_offline=true
node scripts/pack-agent-delivery.mjs "$CANDIDATE"
node scripts/stage-agent-modules.mjs "$CANDIDATE" "$DATA"
cd "$CANDIDATE"
npm install --offline --package-lock-only --ignore-scripts --no-audit --no-fund
npm ci --offline --ignore-scripts --no-audit --no-fund
npm ls --depth=0
npm test
cd "$DATA"
npm ci --offline --ignore-scripts --no-audit --no-fund
node scripts/update-agentloop-kernel.mjs --stage "$CANDIDATE/delivery.json" "$CANDIDATE"
node scripts/update-agentloop-kernel.mjs --apply "$CANDIDATE/delivery.json" "$CANDIDATE"
npm ci --offline --ignore-scripts --no-audit --no-fund
npm run typecheck
npm test
```

另在空目录解压归档，利用已有 npm 缓存重复 ci、ls 和 test，实际导入 sharp 并运行沙箱版本与数据库驱动探针。Data 模块缺受信服务时拒绝加载，有合成 DataServices 时与普通 Connector 正确分流，错账号与撤权不可用。安装后的 Data 套件覆盖用户、场景、来源、私有 Worker、Python 命令边界、正式 Result、完整 XLSX 导出和不完整结果拒绝。按备份核对并恢复 package.json、锁文件、原 node_modules 与 vendor，Data 工作树干净。未验证真实语义服务可查询性。

### 同题实模入口和未验边界

源码树构建后默认仅运行本地回环，两个接口共 12 项。实模模式需另行授权并由宿主提供 ISOLATION_MODEL_URL（HTTPS 基址含 /v1）、ISOLATION_MODEL_ID 和 ISOLATION_MODEL_KEY。本轮只执行第一条。

```sh
node --test apps/agentloop-multi-runtime/tests/agent-capability-isolation.test.ts
node apps/agentloop-multi-runtime/tests/agent-capability-isolation.test.ts --live
```

实模只发正常同题，两协议各两助手，每助手每协议最多 6 次上游请求，总计最多 24 次。每次配置 64,000 上下文和最多 2,048 输出，超时 60 秒，禁止重定向且不自动重试。费用依供应商实际计量。测试使用合成业务端与 auto_approve，不能代表实模正确率或实际缓存收益。

未运行付费模型、真实外部 MCP、私人账套、MySQL/TiDB 实连、完整 Docker 镜像构建或 Desktop 发行包安装。MySQL 仅验证驱动导入。未做全仓所有测试、线上切换、推送、合并、发布或常驻服务重启。
