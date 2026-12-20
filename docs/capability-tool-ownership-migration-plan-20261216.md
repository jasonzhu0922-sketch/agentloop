# 能力与工具归属统一迁移方案

日期：2026-12-16  
状态：源码、当前消费者及相关配置一次性迁移已实施；候选已构建，未安装或重启。见[S1–S5 实施与验证](context-minimal-view-s1-s5-results-20261218.md)。

本文落实[上下文与工具契约结构范式](context-and-tool-contract-paradigm-20261216.md)中“能力域与工具的关系不是第二张手工映射表”的结构要求。下文保留原设计目标；实际修改、迁移和验收边界以实施记录为准。

## 1. 要解决的问题

当前能力与工具之间存在多套归属来源：

- `planning/step-execution-binding.ts` 的 `CAPABILITY_TOOL_BINDINGS` 以工具名反查内核能力；
- `RuntimeTool.source.capabilities` 以 ToolSource 声明动态能力，MCP loader 又把同一 Server 的整组能力复制给它发现的每个 operation；
- `external_api_call`、`custom_tool_call` 等使用工具名和核心工具名单推断范围；
- Planner、Admission 在缺少能力目录时仍能从工具名补造能力；
- capability snapshot 将来源级声明呈现为来源下的能力，但没有保留它属于哪个 operation。

这些来源会造成重复维护、operation 误归属和阶段目录无法从实际获准工具准确推导。能力描述本身不授权调用；权限仍由 grant、当前 admission 和 Runtime 工具可见范围核验。

## 2. 目标结构

### 2.1 单一归属来源

每个注册工具在 `RuntimeTool` 上声明其实现的 capability ID 及该工具需要提供的声明元数据。建议把现有 `ToolSourceCapability` 改为中性的 `ToolCapability`，字段保持为 `id`、`category`、可选 `label`/`description`、`producesEvidenceKinds`、`sourceKinds`。它属于操作注册，不属于 source provenance。

`ToolSourceDescriptor` 只保存 `id`、显示名、原始 operation 名、别名和 transport 等来源身份信息，不再声明能力。`PlanningToolSummary` 从 `RuntimeTool` 投影 capability 声明。模型参数不携带 capability 到工具名的映射。

`PlanningCapability` catalog 继续作为唯一能力语义定义者，负责稳定 ID、Planner/Admission 语义、证据种类、来源类型、风险、副作用和适用条件；catalog 不维护工具名清单。Runtime 只从本阶段已注册且当前允许的工具声明派生可用能力及 `capabilityId -> 当前工具` 反向候选。

### 2.2 权限与能力分开

计算执行候选的次序为：

1. 从 Runtime 正式工作、grant、Skill 激活和 admission 确认当前已允许的工具；
2. 读取这些工具自身的 capability 声明；
3. 与 capability catalog 合并语义和证据约束；
4. 向对应阶段提供该阶段可见的能力摘要或完整工具 schema。

能力声明不能创建授权。撤权、operation 移除或 admission 收紧后，下一请求的候选和 schema 必须立即收敛。`authorized_tool_use` 仍只表达显式选择整个 Run 工具集合的语义；任务已有具体 capability 时不得以它兜底。`external_api_call`、`custom_tool_call` 不再通过名称启发式获得工具集合；若仍有产品语义需要，必须由准确的工具注册显式声明，或作为普通语义能力在 catalog 中定义。

### 2.3 MCP 和 Connector 的精确 operation 归属

MCP 配置将来源级 `capabilities[]` 改为 operation 级映射。推荐形状：

```json
{
  "operationCapabilities": [
    {
      "toolName": "maps",
      "capabilities": [
        {
          "id": "spatial_planning.route",
          "category": "spatial_planning",
          "label": "Route planning",
          "description": "Plan routes and travel options using this map source.",
          "producesEvidenceKinds": ["route_options"],
          "sourceKinds": ["map_service"]
        }
      ]
    }
  ]
}
```

`toolName` 使用 MCP discovery 返回的原始 operation 名，配置准入校验映射结构、字段和重复项；运行时只将对应声明交给该 operation 的 `RuntimeTool`。未映射的 operation 不继承同 Server 的其他能力。Server 的 aliases、displayName 和身份仍留在 `ToolSourceDescriptor`。不得以配置能力替代连接成功、授权或工具 grant。

Connector SDK 的 `ConnectorOperation.capabilityId` 已经提供 operation 级绑定。适配器应从该 operation 的 ID 查唯一 Connector capability definition，并将其投影到生成的 RuntimeTool；`connectorSourceDescriptor()` 不再附带全 Connector capability 清单。Connector 连接的来源身份与能力语义继续分开。

### 2.4 能力快照的边界

Run 已授权快照按 operation 分组，并从实际工具声明汇总能力。Runtime configured 快照可以表示配置文件中明确声明的 operation 能力，但必须标明 `configured_for_runtime` 等已有状态；它不能被 Planner 当作当前可调用能力。未发现的 operation、未加载的 Server 和 load failure 均不能表示成已注册工具能力。快照不包含 schema、凭据、endpoint 或私有配置。

## 3. 当前迁移范围

### 3.1 内核类型、生成与解析

- `packages/agentloop/src/tools/tool-registry.ts`：工具级能力类型与注册字段；清除 source 能力字段。
- `packages/agentloop/src/planning/contracts.ts`、`runtime/run-service.ts`：工具摘要投影 capability 声明，确保 Planner、Admission、Recovery 共用由当前 allowed tool summaries 生成的视图。
- `packages/agentloop/src/planning/step-execution-binding.ts`：删除 `CAPABILITY_TOOL_BINDINGS`、source 能力合并、工具名启发式和 `planningCapabilitiesFromToolNames()`；按注册声明解析 capability 的实现工具。能力语义 catalog 保留但移除工具名归属信息。
- `packages/agentloop/src/planning/planner.ts`、`planning/admission.ts`、Recovery 入口：删除 name-only fallback；缺少声明时保持 unavailable/unknown 并给出结构化诊断，不补造能力。
- 精确核对 `capabilityRequiresTool`、`unknownPlanningCapabilities`、`unsatisfiedToolCapabilities`、`resolveToolNamesForCapabilities` 及 source constraint 处理，使它们都使用工具级声明和当前工具集合。

### 3.2 内核工具注册生产者

逐个在操作定义处声明能力，至少覆盖：

- `tools/computer-tools.ts`：workspace read、structured artifact read、workspace write/command computation、artifact acceptance；
- `tools/table-tools.ts`：workspace structured inspection 和 table computation；
- `tools/source-tools.ts`：uploaded source read/materialization/table extraction；
- `tools/visible-directory-tools.ts`：visible directory read/table extraction；
- `tools/web-tools.ts`：web research；
- `tools/result-tool.ts`、`tools/result-materializer.ts`：Result read/materialization；
- `tools/skill-loader.ts`：Skill instruction load；
- `tools/artifact-converter.ts`：workspace artifact write。

每个声明只放在对应 operation 注册项。Skill action、插件和 Connector 工具必须按自身运行合同表达能力；不得因名字含有 `api`、`search`、`write` 等字串自动分类。`register_artifacts`、delivery binding、HIL 和 Planner 控制工具属于阶段控制契约，不因此塞进一般执行能力映射。

### 3.3 MCP 配置生产者与消费者

同步修改 `mcp/mcp-loader.ts`、Local Runtime 配置读写/校验与配置快照、Multi Runtime integration settings/contract/校验、Web 配置表单及所有配置示例。检查数据库中 JSON policy 的读写投影；只做本方案触及字段的一次迁移或在研发环境清理旧数据，不保留新旧双读、双写、fallback 或兼容桥。定位全部 MCP 配置导出、API consumer 和测试夹具，确保不存在继续读来源级 `capabilities` 的当前消费者。

`packages/connector-sdk/src/agentloop-adapter.ts` 和 Connector contract 测试同时迁移至 operation 声明。MCP 与 Connector 的原生业务输入 schema 不重写，能力归属只影响规划目录和 operation 候选。

### 3.4 快照和 Planner/Admission 测试

- `runtime/capability-snapshot.ts` 与 Local Runtime 配置快照按 operation 级能力生成快照。
- 将依赖 `planningCapabilitiesFromToolNames()` 的生产与测试调用迁移为带明确 capability 声明的 synthetic tool fixtures；不得在测试辅助层保留工具名兼容映射。
- 将目前放在 `source.capabilities` 的 MCP/外部工具夹具移到对应 operation；跨两个 operation 的能力测试需验证能力只落到指定 operation。
- capability recovery、source constraint、step binding、unavailable/admission、MCP loader、Connector adapter、Local/Multi 配置 API/UI 测试同步更新。

## 4. 实施阶段

### 阶段 A：冻结影响清单

实施前用全仓 `rg` 核验生产代码、测试、示例和配置消费路径，包括 `ToolSourceCapability`、`source.capabilities`、`CAPABILITY_TOOL_BINDINGS`、`planningCapabilitiesFromToolNames`、name heuristic 和 MCP `capabilities`。区分 AgentLoop capability、执行器 `ArtifactVerificationCapability`、Agent manifest capabilities、MCP protocol capabilities 等同名但无关概念，避免误删。记录受影响的公共类型和 Runtime API。

### 阶段 B：替换唯一归属结构

一次性迁移 ToolSource 与 RuntimeTool 类型、PlanningToolSummary 投影、MCP operation 声明和 Connector operation 适配；给所有内核工具注册点补齐声明；再删除静态名称表、source-level 能力路径及 name-only fallback。变更期间不引入第二种并行结构；同一变更必须更新所有当前生产者、消费者、持久化 JSON schema 和测试。

### 阶段 C：验证阶段派生与撤权

沿 `RunService -> Planner/Admission -> StepExecutionBinding -> 执行工具可见目录` 核查：能力清单来自本阶段候选工具，工具名反查只来自注册声明，grant/admission 仍单独限制执行。覆盖同 capability 的多个替代工具、一个工具多个能力、工具重命名、source 约束、空能力、配置但未加载、未授权、load failure 和撤权下一轮立即生效。

### 阶段 D：验证供应商请求与下游消费

核对 Planner、Chat Completions、Responses 最终请求的能力目录和 tools schema；验证描述、catalog summary 和能力映射没有重复传递同一规则。核验 Desktop/Local Runtime/Multi Runtime/Connector 的当前 producer-consumer 路径及配置 UI/API。代码测试通过不等于真实模型首次决策或应用业务验收；按实际可用条件单独记录真实模型请求、安装重启与应用消费验证。

## 5. 回归与验收门槛

验收必须证明以下结构不变量：

1. 内核不再维护 `capabilityId -> toolName[]` 静态表、source-level operation capability 或生产 name-only fallback。
2. 每个当前能力候选至少映射到一个当前已允许的 RuntimeTool；能力声明本身不能授权或复活被撤销的工具。
3. source identity 与 operation capability 不混淆；一个 MCP Server 的 capability 只归属显式配置的 operation。
4. `PlanningCapability` 是能力语义的唯一 catalog；RuntimeTool 是实现归属的唯一声明处；二者不重复列工具名或各自维护能力实现表。
5. MCP/Connector 配置生产者、管理 API、持久化和 UI 使用同一 operation 级结构，无旧形状双读、双写和静默降级。
6. 工具改名不会改变 Plan capability ID；替代实现保持候选完整；source constraint 不误删 Runtime 自有工具。
7. capability snapshot 区分 configured、loaded、authorized 等既有 scope/state，不将配置状态报告成可执行授权。
8. Chat/Responses 最终请求中只出现本阶段允许的工具 schema；撤权或 schema 更新立即反映到下一请求。

按改动范围至少运行 AgentLoop capability/binding/admission/Planner 回归、MCP loader、Local Runtime 配置及快照、Multi Runtime integration settings 与 Connector SDK 测试；运行 Kernel、Local Runtime、Multi Runtime 类型检查。新增回归必须测试真实声明到 consumer 的路径，不以静态字符串断言替代。若配置结构变更触及持久化记录，验证一次性迁移后的读写及重开。所有未运行的下游流程明确标注未验证。

## 6. 主要风险及处理

| 风险 | 控制方式 |
| --- | --- |
| 某内核工具忘记声明能力，导致 Planner 看不到合法方法 | 全量注册清单与测试校验 catalog 能力声明覆盖，新增工具测试要求显式能力或显式无能力理由 |
| MCP server capability 被错误套到所有 operation | 改为上游 operation 名精确映射，并测试未声明 operation 不继承能力 |
| capability 描述被误当授权 | 所有 resolver 先过滤正式 grant/admission；单独覆盖撤权后的下轮 schema |
| 自定义 Connector 只有 source catalog、operation 缺少 capabilityId | 配置/加载准入明确拒绝不一致声明，不猜测 operation 或静默派生 |
| 改名或工具替换影响历史/Plan ID | 稳定 capability ID 与 operation 名分离；工具名仅在注册实现和 source provenance 使用 |
| 用测试夹具名称表暗中保留旧协议 | 删除旧 helper 与所有调用；测试使用显式 typed tool declarations |

## 7. 当前状态与实施入口

本文件只交付整体方案。此前针对 `RuntimeTool` 加字段的孤立补丁被自动审查拒绝，因其没有同步迁移生产者和消费者；仓库当前实现仍以源码为准。实施开始前重新核对工作区并保留无关并行修改，之后按阶段 B 一次提交完整合同迁移，再依据阶段 C–D 的真实验证结果决定是否进入工具 schema 可见性裁剪。能力归属统一本身不代表已经减少了供应商实际发送的 schema。
