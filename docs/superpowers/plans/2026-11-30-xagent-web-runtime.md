# AgentLoop 接入 XAgent Hub 的 Web Runtime 实施方案

**目标**　这个项目最终只构建、测试和发布一个供 XAgent Web 使用的 AgentLoop Runtime。用户在已有 Web 新建会话时选引擎。AgentLoop 执行 Hub 交给它的 Run，使用 XAgent 已发布的 Skill 和 MCP，把结果交回原会话。

**责任边界**　由「SUPERAGENT-1846 移动端 Hub 接口对接清单」会话负责 XAgent Web 的 Agent 选择、本机 Docker 总编排和本机 Ops 配置。Web 入口编码为 `web`，目录里的 `web` 对应 XAgent，`loop` 对应 AgentLoop。本机已发布的 Skill 与 MCP 同时绑定两个 Agent。AgentLoop 负责自身执行、协议转换、兼容测试及镜像，项目内删除独立前端和重复的平台服务。

**基线**　2026-11-30 核对 AgentLoop `b9c1b93`、XAgent 本地远端跟踪分支 `origin/test/v1.1.0@8fc19171e` 和 Ops 对应分支 `c4ba571c`。本次查询远端时内网 GitLab 域名解析失败。这些是本机可核对的提交，实际部署版本与远端最新提交需要在测试网复核。本文为实施计划，所有验收项均待执行。

**实施更新**　内网恢复后已拉取 XAgent `test/v1.1.0@d097b7777`。联合验收使用本机 Docker 的 XAgent、Ops 和 AgentLoop Runtime。Runtime 初版在 `apps/xagent-web-runtime/`，可独立构建和探测。Skill、MCP、人工交互、恢复及旧应用清理为后续里程碑。初版通过 TypeScript 接入 Hub HTTP，复用 Python 的 Skill 和 MCP 执行能力仍需验证独立装配。

| 实施验证 | 实测结果 |
| --- | --- |
| 本机镜像与容器 | 已构建 `agentloop-xagent-web-runtime:local`。从镜像加入本机 XAgent Docker 网络，Hub Runtime v1 路由返回预期的鉴权响应。 |
| 内核执行路径 | 新应用类型检查通过。宿主和实际镜像中各通过 5 个自动化用例，使用模拟 Hub 和模型端点驱动真实 AgentLoop 内核。 |
| 本机部署及资源授权 | 共用 Web 入口目录包含 `web`（XAgent）和 `loop`（AgentLoop）。本机 99 个 Skill 和 41 个 MCP 定义已绑定两边。Hub 在本机租户下读到两边生效的集合一致，各 99 个 Skill、33 个 MCP。容器 `superagent-1846-local-loop-1` 已运行，Hub 记录 `loop` 为 ready 且允许认领。 |
| 本机共用 Web | 已发布 `57722a07c-agent-select`。Edge 实测分别创建 `web` 和 `loop` 会话，两条普通直答 Run 由相应 Runtime 认领并在 Hub 均为 `succeeded`。AgentLoop 对已绑定的 Hub 直答证据、旧 checkout 租户字段和平台模型凭据的兼容已部署。合并 Compose 配置校验包含 `web-managed`、`hub-managed`、`runtime-web` 和 `loop`。 |
| 本机业务验收 | Skill 和 MCP 已双绑。实际执行已发布 Skill、调用 MCP 及从原会话下载文件须在对应适配就绪后联跑。 |
| 内核仓库回归 | 内核构建通过。unit 为 527/528，kernel 为 971/976（3 失败、2 跳过），本轮未改动内核源码。 |

[Runtime 本机部署说明](../../../apps/xagent-web-runtime/README.md)

## 一、先裁定三个会决定能否上线的条件

| 条件 | 在上述基线上查到的行为 | 在既定边界内的处理 |
| --- | --- | --- |
| Web 可以选择两个引擎 | Hub 提供 `GET /api/v1/agents`，客户端支持 `forAgent(agentCode)`。基线 Web 的认证客户端按 `agentScope: { agentCode: entryCode, entryCode }` 构造，浏览器入口返回 `web`。 | 在共用 Web 分别选择 XAgent 与 AgentLoop 新建会话，记录创建请求、Hub 返回的会话归属及两次 Run 的认领实例。 |
| 新 Agent 有可用的业务资源 | Ops 的 `queryAgentResources` 分别查 `ops_skill_agent` 和按租户过滤的 `ops_mcp_agent`。Hub 在创建 Run 时就读取这两个集合。 | 通过现有 Ops 配置给本机已发布资源追加 `web`、`loop`，保留其他绑定。比较两边的 Skill ID、MCP server ID，并用同一用户核对正式 Run 的冻结版本和授权范围。 |
| AgentLoop 有合法的执行身份且不会错领 | 普通 Runtime 凭据能领取 Run、取普通 grant、收发文件。完整 `worker_checkout`、`worker-state` 等受内置 Worker 身份限制。宿主动态分配的请求没有按 Agent 筛选的字段。 | 使用专用受信宿主 `runtime-loop-<实例>`，通过现有部署机制登记。目录的动态期望实例数设为 0 后，核对 Hub 按就绪实例分配，通用宿主不补入 `loop` 池。 |

第一项由前端实际消费路径决定，第二项由 Run 创建前的授权决定，第三项由可信控制面决定。单靠修改执行内核无法补齐。若其中一项未通过，保留可独立验证的 Runtime 交付结果，区分“Hub API 已通”和“共享 Web 可上线”。[Web 客户端装配](https://gitlab.baocloud.cn/INTELLIHUB/baowu-super-agent/-/blob/8fc19171e/packages/xchat-app/src/auth/useAuthClients.ts) · [Ops 资源查询](https://gitlab.baocloud.cn/INTELLIHUB/xagent-ops/-/blob/c4ba571c/src/main/java/com/baosight/eplat/xg/cf/sql/XGCF06.xml) · [Hub 授权协议](https://gitlab.baocloud.cn/INTELLIHUB/baowu-super-agent/-/blob/8fc19171e/xagents-hub/src/xagents_hub/runtime_capacity/v1_protocol.py) · [宿主分配](https://gitlab.baocloud.cn/INTELLIHUB/baowu-super-agent/-/blob/8fc19171e/xagents-hub/src/xagents_hub/runtime_capacity/host_assignments.py)

## 二、运行结构与本项目的代码落点

```text
XAgent Web → XAgent Hub → 按 agent_code 绑定会话，创建并冻结 Run
                  ↑
          AgentLoop 专用 Runtime 主动认领、续租和回传
                  ├─ 受信适配进程：Hub 协议、Skill 资源/脚本、MCP 执行与回执
                  └─ AgentLoop 执行内核：规划、工具选择、执行、结果生成
```

建议以一个 Runtime 镜像交付。TypeScript 内核负责推理与执行；镜像内的 Python 适配进程优先复用同版本 XAgent 已有的协议、受保护 Skill 读取器、脚本运行时和 MCP 执行客户端。二者使用私有进程通信，项目内只实现适配入口。Python 依赖能否独立装配属于第一阶段的验证内容。宿主不启动 XAgent 的会话执行循环，避免两套引擎一起消费同一队列。模型请求沿用当前 Run 选定模型及已授权的凭据通道，凭据由受信侧持有。

| 本项目中的位置 | 实施动作 |
| --- | --- |
| 新建 `apps/xagent-web-runtime/worker/main.py`、`hub_run.py` | 固定依赖基线，装配既有 Runtime 协议客户端。管理身份、租约、上下文、顺序事件、文件和终态。 |
| 新建 `apps/xagent-web-runtime/worker/skills.py`、`mcp.py` | 分别装配本次 Run 的 Skill 资格与 MCP 执行器。向内核暴露已授权的操作和结果，保存原始平台错误语义。 |
| 新建 `apps/xagent-web-runtime/src/engine.ts` 与 `run-capabilities.ts` | 按 Hub Run 创建内核执行，绑定用户、会话、模型、输入及能力；把内核事件和已提交文件交回宿主。进程消息用显式版本、Run 标识和调用标识关联。 |
| 复用 `packages/agentloop/src/runtime/run-service.ts`、`src/skills/`、`src/tools/`（后两者相对内核包） | 仅在通用扩展点不足时增设可选的 Run 级能力读取接口，覆盖首次规划、续跑及子任务。保持公开包现有调用语义，并在原消费路径回归。 |
| 新建 `apps/xagent-web-runtime/tests/`，部署入口归到该应用 | 契约样本、跨进程集成、故障重放、镜像冒烟均随 Runtime 交付；端到端用例访问原版 XAgent Web。 |

Hub 持有对用户可见的会话、历史、Run、事件、文件和终态。Runtime 只保留执行需要的私有状态，如工作目录、内核执行 ID、待确认回执。恢复需要跨实例保留的引用及修订写入已支持的 Hub checkpoint 契约，并验证能从新进程接续。若内核记录缺少可恢复表示，要实现显式的保存和恢复转换，不能仅把原机器上的文件路径写入 checkpoint。

## 三、Skill 和 MCP 怎么适配

| 能力 | AgentLoop 今天的行为 | 接入后的实现与验收 |
| --- | --- | --- |
| Skill 的选择、标识和版本 | `SkillService.resolveForConversation(userId)` 汇总本地可见 Skill，`selectVisibleSkills` 的输入按用户区分。 | Hub 的 `skills`、激活集合、`skill_packages` 与受信快照是本 Run 的唯一来源。区分业务 Skill 标识、市场 ID 与版本 ID，绑定 `snapshot_ref`。同一用户并发运行不同版本或不同授权的两个 Run，各自的规划、加载和恢复只看到自己的集合。 |
| 包校验与手册 | `load_skill` 从本地目录读取；内核 `packageHash` 是对树中路径和内容计算的摘要。 | 下载 grant 提供的 `content_path`，校验原 ZIP 的 SHA-256，再按平台治理投影验证包格式与治理摘要。分别记录原包摘要和本地目录摘要。将已批准的 `SKILL.md`、指令、资源和工具名称投影给内核，原包字节与版本不变；业务方无需补写 `agentloop.skill.json` 或动作清单。 |
| 普通包、受保护包及子 Skill | 本地加载器假设可读目录、手册文本和本地动作清单，通用文件工具能接触获准的工作目录。 | 按 `skill-package-v2` 区分 `plain-zip-v1` 和 `protected-zip-v2`。受保护包通过原解析器按需读取；手册、密钥和解密后的脚本不进入通用文件区、日志或持久化提示缓存。成员按冻结的 `member_capabilities`、`memberPolicies` 和各自路径单独授权。父包可读、子包被拒时，通用文件工具也不能读到该子包。 |
| 脚本、资源和产物 | 本地 `load_skill` 激活具名动作，执行清单和包根决定可调用内容。 | 在本项目提供平台手册所引用的资源读取和脚本动作映射，按原声明保留入口、参数、输入输出协议、相对资源路径、工作目录和运行依赖。复核根/成员 `scriptExecutionAllowed`、`policyRevision` 与激活状态，只运行声明入口。脚本生成的文件经 Run 的产物接口回传。 |
| MCP 目录和工具 | 原 Multi Runtime 启动时从全局 JSON 载入 MCP。现有 `RunToolProvider` 在 Connector connection IDs 为空时直接跳过。 | 从本 Run 的平台目录、会话选择与已授权服务器生成工具集，用 `server_id + tool_name` 定位；绑定目录修订及精确输入 schema，保留同名工具的服务器归属。使用本项目的 Run 级能力入口，无需伪造旧 Connector ID。模型直接调用和 Skill 脚本均使用同一治理链路。 |
| MCP 授权、脚本调用和错误 | 本地 MCP 客户端自行连接端点，无法仅凭服务列表还原用户委托、预留和回执。 | 在受信进程复用平台的 Run 绑定、proof、`queryMcpCatalog`、`reserveMcpInvocation` 和 `recordMcpInvocation`。脚本保留 `xagent_mcp.call_tool`，约束到原父调用、成员及声明依赖。普通 grant 的 `mcp_scope` 只描述范围，不能充当调用凭据。保留结构化返回、`permission_denied`、需输入、失败和结果未知；回执重送不得再次触发业务写操作。 |

Hub 当前为已选中的市场包保存内容。若快照里出现没有保留包的来源，只有在同版本运行时能通过已授权的原解析器得到完全相同的资源时才执行，否则返回缺失的标识与原因。业务样本从已发布目录取，仓库内草稿不能证明该版本已发布。[Hub 冻结包](https://gitlab.baocloud.cn/INTELLIHUB/baowu-super-agent/-/blob/8fc19171e/xagents-hub/src/xagents_hub/frozen_skill_packages.py) · [Skill 治理验证](https://gitlab.baocloud.cn/INTELLIHUB/baowu-super-agent/-/blob/8fc19171e/xagent-backend/xagent-runtime/src/xagent/runtime/xagent/framework/plain_skill_contract.py) · [受保护成员](https://gitlab.baocloud.cn/INTELLIHUB/baowu-super-agent/-/blob/8fc19171e/xagent-backend/xagent-runtime/src/xagent/runtime/xagent/framework/protected_skill_runtime.py) · [MCP 执行器](https://gitlab.baocloud.cn/INTELLIHUB/baowu-super-agent/-/blob/8fc19171e/xagent-backend/xagent-runtime/src/xagent/runtime/mcp_runtime.py)

## 四、实施顺序

### P0　用目标环境裁定可行范围

- [ ] 比对远端 test 提交与本机 Docker 中 Web、Hub、Runtime、Ops 的实际版本。先通过 Hub API 核对资源绑定和专用池身份，分别留存版本号、去敏请求和结果。Web 入口上线后再验证选引擎。
- [ ] 取一个已有授权的普通 Skill、一项只读 MCP 和一份可用于测试的复合或受保护 Skill。用独立测试 Run 对照普通 grant 与受信 checkout；记录能否取回包、治理资格、委托证明、模型和历史上下文。确认专用池只执行 AgentLoop。
- [ ] 在独立镜像装配固定版本依赖，完成一次 MCP 只读调用和一次受保护资源读取。若原组件要求受信部署环境，明确实际依赖与批准的运行位置。输出按“可做／阻塞及原因”填写的三项结果，作为后续排期依据。

### P1　打通从 Hub 到真正 AgentLoop 内核的最小 Run

- [ ] 以 `apps/agentloop-multi-runtime/src/runtime-host/infrastructure/agentloop-runtime-run-port.ts` 为参考，只提取执行所需职责到新应用。打通登记、ready 心跳、`run-claims`、`execution-grants`、续租和 `outcomes`。204 空队列继续轮询。对同一逻辑请求的网络重试复用原幂等键和请求体。
- [ ] 从受信 checkout 绑定 actor、conversation、Run 和冻结输入。用 `RunStartPersistence.persist` 在首次对外动作前记录内核 ID 与 Hub Run 的映射；重领按快照修订恢复。在原授权下装配历史和模型，验证第二轮能够引用第一轮对话或附件。
- [ ] 将公开文本增量转换为 Web 消费的 `message_update / assistantMessageEvent.text_delta`，单调发送 `producer_sequence`。一个 Run 只提交一次终态。`desired_action=cancel` 中止内核、脚本和未发出的工具调用；租约失效后旧实例停止写回。
- [ ] 端到端断言 AgentLoop 新会话绑定 `loop`，执行轨迹来自 AgentLoop 内核，刷新仍可见终态。另用 `web` 执行同一问题，验证两个实例各自领取任务。

### P2　打通 Skill、MCP 和文件的业务闭环

- [ ] 先实现普通文本 Skill。以已发布 ZIP、冻结资格和包哈希制作脱敏契约样本，在同一用户并发的两条 Run 中分别验证可见性、版本冻结和恢复。新版本只影响新的冻结选择。
- [ ] 实现普通包脚本、复合成员和受保护解析器。扩展内核的 Skill 加载/动作绑定，使其支持宿主受控读取，同时保持原生目录包和加载后动作激活语义。加入禁止脚本、成员无权、包摘要不符、依赖缺失和未声明入口用例。
- [ ] 分别测试模型直接调用 MCP 和不改包脚本的 `xagent_mcp.call_tool`。记录 `catalog revision`、工具标识、调用/回执 ID 和业务码。选中与未选中、同名跨服务、权限撤回、写操作回执超时各有用例。
- [ ] 按 grant 的输入对象版本取附件。已提交的产物通过 `POST /internal/v1/runs/{run_id}/artifacts` 流式上传，带 `X-Runtime-Artifact-Metadata`、长度和摘要，使用 Hub 返回的对象 ID、版本和下载地址。验证原会话下载后字节摘要一致；回执丢失重送只产生一次交付。

### P3　恢复、业务验收与切流

- [ ] 通过已受权的 `worker-state` 持久化兼容的 checkpoint、事件进度和副作用状态。需人工输入或审批时先保存恢复点，再提交 `waiting_human_input` 或 `waiting_approval`；验证 Web 回复后同一 Hub Run 在新进程恢复。
- [ ] 在运行中取消、模型响应中途断开、实例替换、终态回执丢失、MCP 已派发结果未知五种情况下核对 Hub、内核和 MCP 回执。恢复不得重做结果未知的写入；无法安全续跑时向 Hub 提交可解释的结果。
- [ ] 使用同一用户、同一输入、相同的 Skill 版本与原包摘要，分别在两个引擎执行“上传文件 → 调用已发布 Skill → Skill 调 MCP → 生成并下载文件”。比较业务字段、权限、文件内容与状态，无需逐字比较生成文本。
- [ ] 将测试入口流量切到专用 Runtime，核对未完成 Run、历史文件、原 Agent 的容量及错误。回退时先把新实例置为 draining，处理已认领 Run，再回滚本项目镜像。继续由 Hub 提供历史读取。

### P4　删除旧产品及其全部配套

本分支已删除下列旧交付物及其构建和发布入口。应用工作区只保留 `apps/xagent-web-runtime`。可复用的内核回归验证改用测试夹具，旧源码和旧部署文件保留在 Git 提交 `5ce999e`。通用 Skill、MCP 和恢复仍按 P2、P3 单独验收。

| 删除对象 | 替代方与落地动作 |
| --- | --- |
| 自有云 Web、静态页、管理页、登录、安装包下载和反向代理 | 整体删除 `apps/agentloop-multi-runtime/web/`，同时删 `start:web`、`start:web:dev`、Web smoke、5174 端口、Ingress、Web 镜像启动命令和静态文件复制。生产脚本还从该目录导入 Skill ZIP 校验器；若新 Runtime 已用平台验证器，旧脚本一并删除。 |
| 旧 Router、调度、鉴权、对话、附件与文件发布服务 | 这些职责交给 Hub。P1–P3 通过后删除 `apps/agentloop-multi-runtime/src/router/`、Router 部署、独立账号服务 `apps/agentloop-account-service/`。核对程序、数据和入口三类消费者；历史 Run 和文件如有人使用，要先验证原归属、读路径和处置决定。 |
| 旧 Runtime Host 和整套 Multi Runtime 应用 | 把执行所需的适配逻辑迁入新应用，随后删除整个 `apps/agentloop-multi-runtime/`，包括旧 Web、Router、Host、配置、Compose、Kubernetes、CentOS 和旧控制器，不为 Hub 模式继续启动第二套路由和状态服务。 |
| Desktop、本地 Runtime 产品、安装和更新 | 删除 `apps/agentloop-desktop/`、`packages/agentloop-local-runtime/` 以及相关托盘、安装器、更新源和发布任务。Desktop 的 `web/` 和 `packages/agentloop-conversation-ui/` 是真实依赖，应随整个 Desktop 退役一起删除。曾被其验证的通用内核契约迁到内核测试。 |
| 第二套业务目录、连接器和只服务旧产品的包 | 删除作为独立目录发布的 `packages/agentloop-skills/` 和旧 MCP 配置。按新应用的依赖树检查 `agentloop-identity`、`agentloop-artifact-preview`、`agentloop-plan-template`、`agentloop-memory`、`connector-sdk` 与各 `connector-*`。确有执行需求时只提取所需模块，其余包和发布入口全部删除。业务 Skill 与 MCP 定义由平台发布。 |
| 构建、运维和文档残留 | 清理根 `package.json` 与 lockfile、旧 Dockerfile 和环境样例、Desktop 打包脚本、过时文档、旧图标及仅覆盖退休产品的测试。根目录当前 `build:web` 仍指向不存在的 `apps/agentloop-app/web`，一并删除。保留必要的许可证、第三方声明、内核及新 Runtime 的构建/诊断/测试。 |

仓库删除旧产品不等于清除用户数据。在切流前记录旧服务消费者及在途 Run 数；有人使用的旧应用需明确最后兼容版本和迁移说明。清理完成以一份可从干净检出构建的镜像为准，镜像仅启动 Runtime，部署时只给出本应用所需配置。

## 五、交付验收

| 交付项 | 通过证据 |
| --- | --- |
| 引擎选对 | 共用 Web 两次新建会话的实际请求、Hub 会话 Agent、Run ID 和执行实例相符。直接 API 验证单独记录。 |
| Skill 共用 | 两个引擎的市场 ID、版本 ID、ZIP 摘要一致；普通、复合、受保护包都按原包工作。并发升级中旧 Run 仍取旧版本，成员拒绝与脚本禁用均在执行前生效。 |
| MCP 共用 | 直接调用和脚本调用命中相同的已发布业务工具。用有权与无权用户验证结果，未知写入不重发，回执可追溯。 |
| 会话与文件 | 两轮上下文、附件版本、流式消息、取消、人工恢复和文件下载均从 Hub 和原会话可查。 |
| 单一产品 | 原生内核回归通过，新 Runtime 从干净检出独立构建，镜像中没有旧 Web、Router 或 Desktop 服务。旧命令、端口、发布任务、依赖与文档指引均清除。 |

新应用建议定义 `build`、`test` 和 `test:hub-contract` 三个脚本。实施后在 CI 执行以下检查，最后一项使用实际测试 Hub，Web 场景另留浏览器请求和回执作证。

```sh
npm ci
npm run build:kernel
npm run test:unit
npm run test:kernel
npm run build --workspace xagent-web-runtime
npm test --workspace xagent-web-runtime
npm run test:hub-contract --workspace xagent-web-runtime
```

协议一致性用例以 XAgent test 的 `xagents-hub/tests/test_runtime_v1_api.py`、`xagents-hub/tests/test_frozen_skill_packages.py` 和 `xagent-backend/xagent-runtime/tests/test_protected_skill_execution.py` 为参照，断言本项目在相同输入下的可见行为。在 P4 删除旧应用前运行现存消费方回归，把仍属内核的断言迁入保留的测试集。正式交付分别记录哪些项目已验证、哪些由目标环境阻塞。
