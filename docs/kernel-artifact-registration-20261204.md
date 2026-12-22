# 统一产物登记：协议、兼容与验证（2026-12-04）

## 实现契约

Agent 生成或选择要交付的工作区文件后，只调用一次：

```json
{"files":[{"path":"@workspace/result.xlsx","title":"各组织35岁以下人数"}]}
```

工具名 `register_artifacts`。`files` 为 1–64 个文件，只有 `path` 必填，`title` 可选。路径也支持当前工作区相对路径；拒绝绝对路径、路径越界、符号链接逃逸、非普通文件及 Runtime 内部 `.agentloop` 文件。沿用当前 Run 的用户身份、工作区、工具 Grant 和执行策略插件。模型不能传用户、Run、会话、目标、版本或摘要来指定归属。

回执为 `agentloop.artifactRegistration/v1`，`artifacts[]` 包含：

- `id`：同一来源 Run、路径、内容版本的稳定身份；同内容重试不变，内容变化产生新身份。
- `path/name/title?/mimeType/bytes/sha256/previewable`：内核取得的文件描述。摘要和大小直接对应保存的快照字节。
- `registration: {status:"registered",versionId,registeredAt,sourceRunId}`：文件登记事实，`versionId` 为内容 SHA-256。
- `access: {runId,artifactId}`：用于现有授权产物接口的标识，不是公开 URL，不暴露快照存储路径。

通用资源上限：单文件 50 MiB、批量 100 MiB。允许空文件、任意后缀及无预览器的文件；预览能力不决定下载权限。相同版本重试沿用首次登记元数据，包括可选标题。

## 存储与生命周期

`ArtifactRegistrationService` 复用 `RuntimeArchiveStore`，新增 `registered_artifacts` Runtime 记录表，覆盖 SQLite/PostgreSQL/TiDB DDL 和原生 Redis 记录 schema。自定义归档适配器需同时实现 `put/get`，并保证 `put` 成功后立即可读。宿主应将同一个实例传给 `RunService.artifactArchiveStore`、历史读取及维护任务。未配置时，嵌入式 RunService 使用服务器工作区下 `.agentloop/artifact-archive` 的文件归档实例。

提交次序为：授权解析文件 → 有界文件句柄读取、检查并发变更 → 将这些字节保存为不可变内容并校验可读 → 在一个记录事务中提交整批登记及同用户父任务可见记录 → 返回成功。Redis 的历史 outbox 与登记记录同事务写入。保存或事务失败不暴露半批次；崩溃留下的未引用快照不可见，重试复用已存在内容和版本身份。

查询侧直接读取登记表，不等历史索引投影，不要求任务 completed。文件改写或删除、Run 后续失败或取消均不撤销已登记版本。历史侧读取相同归档字节。对登记文件的任务终态检查也读取登记快照，不重新要求源文件存在。

子 Agent 登记保留 `sourceRunId`；同一事务沿既有同用户父任务链建立可见记录。父任务通过自己的授权产物接口读取该快照，无需扩大工作区权限。兄弟任务和其他用户不获得访问权。历史按登记身份和来源 Run 区分相同路径、相同摘要的子任务产物。

目前没有新增 HTTP 写入接口。受控历史补登记可由可信宿主维护代码调用导出的 `ArtifactRegistrationService.register`：先使用现有身份查询确定 owner/Run/真实工作区，再传明确文件清单。普通 Agent 工具始终只允许当前执行 Run；不允许模型指定其他历史 Run。本次未对真实历史案例执行补登记、重新查询业务数据或伪造历史验收。

## 与任务评估、旧协议的边界

新产物的发布事实是 `registration.status=registered`。保持 `role=final` 原有的“canonical 验收且终态正式交付”含义；新登记回执保留 `role=process` 并增加独立登记字段，不能把它解释为业务验收通过。

登记回执可以提供文件路径、字节、摘要、可读性等中性事实；不会提供内容正确、渲染正确或业务目标 accepted 的结论。单一明确文件目标可内部引用登记版本作为候选证据，不必调用额外绑定或通用验收工具。独立 Assessment 仍须评估用户要求；明确要求的内容/渲染检查继续执行。多目标且存在语义归属歧义时，保留旧目标选择机制用于消除评估歧义；文件本身在登记后已经交付，不受该歧义影响。

`deliveryOutputs` 保留为 Skill 输出文件集声明和登记提示，不自动发布输出或内部查询 JSON。data-analysis 现在指导导出后登记完整 table 文件集；不要求为了发布另增目标。

旧入口收敛方式：

| 入口 | 保留边界 |
| --- | --- |
| `bind_delivery_target`、`deliveryTargetId`、`deliveryBindings` | 兼容已有目标评估和歧义选择；不是新文件发布权限。工具及提示已明确这一区别。 |
| `verify_artifact_acceptance` | 普通交付不默认绑定或调度该工具。同版本的登记回执用于核对基本文件事实。显式选择的检查和用户、应用、Skill 已声明的检查继续记录实际证据。历史检查回执保持可读。 |
| canonical `role=final` 旧文件 | 查询时仅对已经正式提交的旧文件进入统一登记存储。保留旧 ID、归档 key、归档描述和校验语义，避免历史出现两个不兼容描述。 |
| 已归档旧正式文件 | 原有历史下载继续使用原归档，无需重生成。 |
| 日志发现、命令文件变化、正文文件名 | 保留既有过程诊断查询；不会自动登记成新交付物。 |
| HR/Report 旧 DOCX 附件命名兼容 | 仅对旧 final DOCX 保留原 ZIP 附件选择；新登记路径只选择显式登记文件，不按文件名附带发布过程文件。 |

未来删除旧目标选择/发布适配器需要单独迁移现有配置、调用方和历史；本次不删除公共入口，不保留第二套新发布存储或独立归档状态机。

## 关键改动与消费方

- 内核：`runtime/artifact-registration.ts`、`tools/artifact-registration-tool.ts`、RunService 工具发现与注入、登记查询、历史投影、历史归档冲突识别、文件评估证据和快照终态检查、公共类型和导出。
- Local Runtime：共享快照归档实例。
- Desktop：运行中/失败/取消的登记文件卡片，状态和标题独立于业务终态。
- Multi Runtime：公共传输类型、展示状态、Host 历史快照读取；已登记文件不进入旧 Router 活工作区目录读取路径，避免源文件变化影响下载。产物列表合并 Host 和旧目录结果。
- data-agent：`agent.ts` 共享归档，`web/app.js` 和文件侧栏，`artifact-bundle.ts`，交付策略和 data-analysis Skill 指引；保留已有 executor `deliveryOutputs.table`。
- hr-agent、report-agent：共享归档、主界面/侧栏、ZIP 选择；各自内容质量检查保持原有职责。

三个仓库外部应用的源码已适配。未覆盖或替换它们当前安装的内核包；验证时使用专用模块映射加载本工作区构建产物，避免修改现有依赖和锁文件。其余未列明的私有消费方未验证。

## 验证证据和边界

验证材料位于 `packages/agentloop/verification/artifact-registration-20261204/`，包括实际 data-agent 浏览器截图、HTTP/ZIP 校验结果、隔离验收脚本与消费方类型检查配置。

已执行：

- 新核心登记回归：目标/Skill 无关、即时读取、不可变版本、重复及并发调用、批量失败、空文件、未知后缀、权限及符号链接、父子归属、历史索引延迟和运行态驱逐、旧归档精确兼容、相同路径内容的子任务历史隔离。
- 实际 RunService 的受控模型 fixture：对话任务主动登记后模型失败，文件仍可读；明确文件任务经登记与独立语义评估完成，无 bind/verify 调用，源文件删除不影响已交付快照。
- 真实本地 Redis/SQLite 历史回归，另实例冷读取、outbox 和幂等；不以模拟数据库代替该项验证。
- Kernel、Local Runtime、Desktop 构建；Multi Runtime 类型检查；data-agent/hr-agent/report-agent 对新内核公共类型检查。
- Desktop/Multi Runtime 产物展示回归，data-agent ZIP/历史交接回归。
- 隔离 data-agent 实际认证服务和无头浏览器：只有对话目标，登记 XLSX 后 Run 失败；源文件改写后删除；界面显示文件卡片，XLSX 展示明细，刷新仍显示；授权单独下载与 ZIP 内容逐字节等于原快照；匿名下载返回 401。HR/Report 的真实 ZIP 组装函数也返回相同快照。

全量单元测试存在 HEAD 基线已复现的失败，详见同目录验证汇总；不能声明全套通过。生产数据库驱动、原应用进程升级/重启、真实模型 Run、原截图历史 Run 补登记、Desktop/HR/Report 的完整交互界面和最终用户验收未完成。本次没有提交、推送、发布、部署或重启现有应用服务。

### 最终测试记录

| 验证组 | 结果 |
| --- | --- |
| 产物/目标/历史/观察等定向契约 | 133/133 通过 |
| 收尾改动相关契约（含旧选择器与历史交接） | 44/44 通过 |
| Desktop/Multi Runtime 展示 | 49/49 通过 |
| data-agent ZIP 与历史交接 | 11/11 通过 |
| 原生持久化与历史组合回归 | 66/66 通过；含新增登记的历史组另跑 10/10 通过 |
| Multi Runtime 登记快照优先读取、原有离线目录、公共适配器定向验证 | 3/3 通过 |
| 全量 unit | 570 项：545 通过、25 失败 |
| 最终全量 kernel | 989 项：943 通过、44 失败、2 跳过 |

全量失败按用例名称和断言在 HEAD 源码归档中对照复跑，未发现本次独有的最终失败用例。基线使用当前本机依赖安装，部分无关资产未复制，因而只比较同一失败用例，不将基线总数直接当作等价环境的通过率。

Multi Runtime 曾完整运行 125 项，123 通过，另有旧轮次上限文案断言和本次适配器构造形式的静态断言失败。构造形式断言已按新增历史读取依赖更新，并通过上表 3 项定向复验；旧文案断言未在本次改动中调整，也未声称该应用整套测试全绿。

机器可读汇总：[validation-summary.json](../packages/agentloop/verification/artifact-registration-20261204/validation-summary.json)。浏览器结果：[consumer-flow-result.json](../packages/agentloop/verification/artifact-registration-20261204/consumer-flow-result.json)。界面截图：[data-agent-registered-xlsx.png](../packages/agentloop/verification/artifact-registration-20261204/data-agent-registered-xlsx.png)。全量失败日志和定向通过日志也保存在该目录。

实现与源码适配已完成；未打包安装到三个业务应用、未重启既有服务、未进行真实模型业务 Run 或最终用户验收。浏览器验收通过专用模块映射使用新内核构建，运行的是隔离认证服务及受控模型 fixture。
