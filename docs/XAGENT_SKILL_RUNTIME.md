# AgentLoop 执行 XAgent Skill 的机制

AgentLoop 是 XAgent Web 下的一个执行引擎。XG Ops 通过现有目录、发布及授权能力管理 Skill。XAgent Hub 在接单时决定本次 Run 能使用什么，并冻结这些决定。AgentLoop 在冻结的授权范围内规划、执行和交付，所有用户侧状态继续通过 Hub 进入同一个 Web。适配改动归 AgentLoop 项目。

契约以 XAgent `test/v1.1.0` 的 `57722a07c0dd` 为核对基线。该提交已和远端分支核对。运行态验收使用同一个本机 Docker 项目的 Hub、Web 和 `loop`。

## 从选择到交付

```mermaid
flowchart LR
  A[共用 Web 选择 Agent 和 Skill] --> B[Hub 计算授权与冻结版本]
  B --> C[AgentLoop 核对 Run 授权与包回执]
  C --> D[加载 Skill 手册与允许的资源]
  D --> E[AgentLoop 规划和调用已授权操作]
  E --> F[隔离脚本执行或本次 Run 的 MCP 委托]
  F --> G[核对输出并上传 Hub]
  G --> H[Hub 终态与 Web 成果下载]
```

| 环节 | 权威契约和执行责任 |
| --- | --- |
| 选择 | Web 的 `agent_code` 决定会话归属，Skill 显式选择、候选和推荐是不同证据。Hub 组合目录可见性、启用状态、授权、选择意图和版本。运行器只接纳 `frozen_skill_selection.active_skill_ids`，模型无法追加未授权 Skill。 |
| 发布与冻结 | Hub 先校验发布与扫描资格，再将市场 Skill 的原始 ZIP 保留到当前 Run 的内容存储。区分能力名、市场 ID、版本 ID、包 SHA-256 和策略修订。后续继续执行或重领时沿用同一份 `snapshot_ref`。 |
| 读取与激活 | Runtime 核对执行授权、受信快照、能力 ID 和包回执，再用 Run/租约绑定的接口取包并校验原始字节摘要。内核先知道可用说明，加载成功后才激活相应工具。读取资源受根 Skill、成员、版本和对外可见路径约束。 |
| 执行 | 内核用 `load_skill` 激活本轮登记的 Skill。普通包通过 `skill_resource_list`、`skill_resource_read` 查阅本包文本。PPT 适配器把已批准的渲染入口注册为内核工具，用隔离容器处理模型提交的结构化内容。 |
| MCP | Hub 的授权目录、冻结依赖和 Run 委托决定工具或脚本可以调用哪个服务和方法。使用已有调用预留与回执。区分拒绝、上游业务失败和结果未知。结果未知的业务写入必须先核对现有回执才能再次执行。 |
| 交付 | Skill 脚本校验业务产物，内核复核实际文件字节和摘要并登记已绑定的交付版本。Runtime 用当前 Run 授权把已提交版本上传 Hub。Web 使用 `current_turn_artifact_previews` 里的对象 ID、版本和内容 URL 下载文件。 |
| 租约与取消 | 续租和 `fencing_token` 约束结果提交。收到了取消指令或失去租约时，Runtime 中止内核执行。暂不支持跨实例恢复和人工交互。 |

## 实施边界

1. **同一个内核 Run。** `runtime/checkout.ts` 和 `skills/scope.ts` 核对 Hub 冻结的授权，`runtime/engine.ts` 将必用能力与对应工具交给同一个 `RunService`。内核完成后，Runtime 用同一条产物登记和终态上报链路回传结果。
2. **普通包资源。** 一个无脚本声明、复合成员或 MCP 依赖的 `plain-zip-v1` 市场 Skill 可加载 `SKILL.md`。资源工具只在该版本成功加载后可用，只读取当前包内可用的 UTF-8 文本，单资源最大 2 MiB，单页最多 16,000 个字符。
3. **文件型脚本执行。** PPT制作走内核 Skill 加载与激活，再调度受约束的渲染工具。工具核对脚本回执，内核复核工作区中的实际文件并绑定到已准入的交付目标。Hub 的产物回执提供原会话下载入口。
4. **MCP。** 直接调用和搜索后的已加载工具由内核调度。AgentLoop 将内核调用标识映射为固定的原生幂等键，继续使用 XAgent 的工具目录、安全策略和 Ops 回执。未知效果保留原调用记录并停止后续 MCP 调用。
5. **当前支持边界。** PPT 支持从文本新建。其他脚本输出类型、受保护包、复合成员、Skill 脚本委托 MCP、人工交互和从原 Run 恢复需要相应保证与验收。

PPT 是普通包脚本和文件交付的验收用例。统一后自动化覆盖从文本新建 PPT、时间服务回执，以及同一 Run 内同时交付文件和 MCP 回执。共用 Web 联调使用同一个本机 Hub 对照 `web` 和 `loop` 的 Skill 版本、身份、业务回执和原会话下载结果。

早期本机联合验收使用了已发布的 `pptx` 1.9.0。Run `f93efac8376f47d38a63fb5291d096d5` 状态为 `succeeded`，浏览器从原会话下载的文件共两页，30,248 字节，SHA-256 与 Hub 登记的版本 1 相同。统一内核后的自动化测试走真实 AgentLoop 内核，使用受控的模型、MCP 和沙箱应答。共用 Web 的新版本业务验收单独进行。

## 必须保留的兼容性

- 纯文本和现有附件路径沿用原有入口。Runtime 仍能接受既有的空 Skill 选择和历史消息。
- 同一个用户并发执行不同 Skill 版本时，授权和资源缓存按 Run 冻结的版本与策略隔离。发布或授权变化依 Hub 规则影响新的 Run。
- Web、Hub 和 Ops 沿用已有接口。扩展 AgentLoop 内核的公开能力前要验证内核单测、Runtime 类型检查，以及现有 Desktop、其他 Runtime 和历史记录消费者的真实路径。
- 统一报告阶段和平台错误码。准入失败、执行失败、产物未登记和 Web 未展示应该能从同一 Run 的回执分别定位。
