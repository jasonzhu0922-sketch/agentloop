# Skill 动作执行接口

当前契约：`agentloop.skillExecutors/v2`，2026-11-27。

manifest 描述包内入口和参数映射；执行权限来自当前 Run/步骤的 Grant。模型选择动作并提交领域参数，Runtime 解析固定 command、script、cwd 和 argv。声明不赋予权限，执行仍经过原 `computer_run_command` 的 Host policy、调度、OS sandbox、Action/Result、证据、取消及恢复。

本次是明确协议切换：v1 拒绝加载，并返回 v2 迁移说明；没有旧格式兼容解析或任意命令降级。无 manifest 的知识类 Skill 仍不需要执行声明。应用所有者需重新打包、安装迁移后的 Skill；内核不改写已安装包。

## 最小声明

文件位于 Skill 根目录的 `agentloop.executors.json`；`agentloop.skill.json` 的 `execution.manifest` 仍指向此文件。

```json
{
  "schema": "agentloop.skillExecutors/v2",
  "executors": [{
    "id": "catalog",
    "description": "Read the configured catalog",
    "command": "python3",
    "script": "scripts/catalog.py",
    "actions": [{
      "id": "search",
      "description": "Find matching catalog records",
      "effect": "read",
      "replayPolicy": "never",
      "timeoutMs": 30000,
      "inputs": [{
        "name": "request",
        "description": "The bounded search request",
        "required": true,
        "serialization": "json",
        "schema": {
          "type": "object",
          "additionalProperties": false,
          "required": ["text", "limit"],
          "properties": {
            "text": { "type": "string", "maxLength": 200 },
            "limit": { "type": "integer", "minimum": 1, "maximum": 20 }
          }
        }
      }],
      "args": ["search", "--request-json", "{{request}}"],
      "result": "JSON records with source references and explicit coverage",
      "producesEvidenceKinds": ["source_summary"]
    }]
  }]
}
```

模型在对应 Skill 成功加载并正式提交后，下一次请求看到当前步骤已授权的逐动作工具，description 标明 Skill/executor/action。Plan 选中 Skill 或 Grant 允许命令不等于已加载；同一响应中的 load_skill 不会追认此前未暴露的动作。`load_skill` 返回动作的准确工具名。调用只有领域输入，例如 `{"request":{"text":"示例","limit":5}}`；不接收 command、script、cwd、环境或包来源覆盖字段。不把全部已安装 Skill 的动作注入模型。

`load_skill({name:"B"})` 默认切换当前 Skill 工具集合：B 成功提交后卸载此前 Skill 的具名工具，失败/取消/提交拒绝则保留原集合。确实需要同时使用 A 和 B 时，调用 `load_skill({name:"B",retainSkills:["A"]})`；只可保留当前已激活、同作用域且版本一致的 Skill。省略或传 `[]` 都是切换，已卸载 Skill 必须正常重新加载，不能用 retainSkills 偷渡激活。

这里卸载的是模型工具目录和后续执行入口；不删除安装包、历史 Result、证据或已提交产物，也不根据某次工具成功猜测整个 Skill 已完成。已派发的操作正常收尾；排队但尚未开始的旧动作在切换后拒绝启动。load_skill 沿原独占调度执行，保留选择同时接受请求快照和执行前的当前状态核对。多 Skill 工作流由正常决策显式选择组合，没有额外确认或维护工具。

目录恢复消费版本化的 `agentloop.skillActivation/v1` 成功提交事实；保留集合、切换和包/owner/Run/Plan/Step 身份一起从原事件派生。历史加载与当前工具集合分别投影：评估仍能追溯已卸载 Skill 的使用记录，旧工具不会因压缩、HIL、重启或后继 Skill 撤权而复活。

manifest V2 是动作接口的唯一声明。参数类型、必填项、字段说明和结果描述由原生工具定义呈现，加载正文只提供 executor/action 到准确工具名的导航，以及原生定义未表达的 evidence kinds、完整交付集合和工作区使用语义。生成正文不再枚举 input/result，也不默认展开 command、script、cwd 或 argv 模板。独立 CLI 排障时可按需读取包内 `agentloop.executors.json`；普通 Runtime 调用无需增加读取接口或确认加载的调用。

Skill 作者继续保留完整业务指令、参考链接与授权边界。尤其不能因为外层参数声明为 string，就删去其中 JSON 请求文本的领域结构、来源选择或证据要求。内核原样保留 Skill 正文，不替业务目录压缩语义。无具名动作的 Skill 仍获得所需的直接命令与路径指导。

逐动作接口沿用现有 RuntimeTool/Provider schema 装配，避免统一接口携带所有动作的联合 schema。工具名为 `skill_` 加 `SHA256(JSON.stringify([skillId, packageHash, executorId, actionId]))` 的前 40 位十六进制字符，共 46 字符；完整身份随 Result 保存。工具名碰撞、重复 executor/action/input、重复 Skill command root 均明确拒绝。工具名本身不授予权限。

## 输入与 argv

输入须显式声明 `schema` 与 `serialization`：

- `text` 只接收 string，原样作为一个 argv 元素；保留首尾空白、空字符串、Unicode、引号与反斜线。
- `json` 对已经验证的 JSON 值执行一次 `JSON.stringify`，作为一个 argv 元素。对象、数组、数字、布尔值均显式声明；不猜测字符串是不是 JSON。
- 支持 string、number、integer、boolean、object、array；支持 enum、description，字符串长度、数值范围、数组大小、对象属性数约束。
- object 必须声明 properties、required 数组和 additionalProperties=false；array 必须声明 items。最大嵌套深度 12。不支持 `$ref`、组合 schema、pattern、format、default、类型联合及其他未列关键词；包检查给出具体 schema 路径。Provider 原有错误链保留工具名与错误，不降级到任意命令；本次未做真实 Provider 全矩阵验收。
- 数字采用 JavaScript JSON number；整数限定 safe integer。需要超出该范围或精确十进制文本时，Skill 应声明 string，由生产者解释。内核不承诺超过 JSON number 的精度。
- 每个 `{{input-name}}` 必须占据完整参数；未声明引用、畸形占位、未使用输入均拒绝。静态参数也保留原字符串。
- 可选输入只能形成位置参数后缀，实际提交必须为连续前缀。省略会移除对应整个 argv 元素，不会补空字符串、补默认值或猜测需要删除哪个 flag。可选 flag 组合应由 Skill 定义为不同动作或一个显式 JSON 输入。
- 沿用原命令上限：最多 200 个 argv 元素、单个 4096 UTF-16 字符、总计 65536；禁止 NUL。schema 的字符串长度按 Unicode code point 计算；最终 argv 仍需满足命令边界。
- command 是裸可执行文件名；script 必须是存在于包内的安全相对路径。cwd 固定为当前步骤的 `@skills/<name>`，无 shell 拼接或二次解释。

## 权限、副作用与证据

RunService 先核对已安装包完整性，只为当前步骤的 Skill 装配工具。只有 Run 已授权 `computer_run_command` 时才装配动作；调用还必须包含动作名授权、Skill 授权及同一 command root。执行前再次核对包 hash，并校验 actor/Run/Plan/Step。Host policy 同时检查动作接口和解析后的底层命令，不能通过新名字绕过原策略。

`effect: read|write`、`replayPolicy: never|safe` 是包的显式声明，不能放宽底层工具边界。现有任意命令工具使用 write、exclusive、replaySafe=false，动作工具保持相同的保守执行语义，即使包声明 read/safe，也不会自动安全重放或并行。未知外部效果保持 unknown，不用结果结构推断无副作用。

`evidenceInput: immutable_workspace_artifact` 只用于必须捕获的工作区数据文件，必须为 required 的 text string，且恰好映射一个 argv 元素。传值使用明确的 `@workspace/<relative-path>`。Runtime 将 argv 和证据捕获解析到同一 Run 文件，沿用 containment/symlink 检查、执行前后字节/校验和核对。它只建立 workflow 来源溯源，不要求 stdout 使用计算 envelope，包脚本不作为计算数据输入。

真正要发布 `agentloop.commandComputation/v1` 的动作必须在 action 上显式声明 `computationInputs`，例如 `"computationInputs":["source"]`。它只能引用唯一的 `evidenceInput` 名称；Runtime 才会把这些输入传给计算验证，并继续严格要求匹配的 `inputRefs` 与非空 `facts`。省略该字段的普通动作仍可发布自己的领域 `evidenceReceipt`，但不会产生 computation receipt 或 computation repair 义务。

`producesEvidenceKinds` 沿用原 workflow receipt 契约。Runtime 根据可信动作身份核对现有 Grant，保留生产者原始 stdout/stderr、领域回执、exitCode、timedOut、文件变更、计算来源与 workflow 证据。不会解析任意 stdout 猜领域业务状态。

需要精确描述请求与观察的生产者使用 `agentloop.skillExecutors/v3`，在 action 上提供 `observation`。输入按 `semanticInputs`、`dependencyInputs`、`publicationInputs` 分配角色，结果通过 `selections` 从已保存输出选择实际值；字符串 JSON 必须显式指定 `encoding: json-string`。`argumentSelections` 和 `dependencySelections` 可声明中立 JSON 范围。此声明属于 Tool/Skill 的生产者契约，Agent 和应用宿主不维护身份 key 或注册领域规范化回调。完整字段、责任边界和示例见 [统一请求与观察治理](kernel-context-observation-identity-20261204.md)。

治理默认生效。v2 和未声明生产者继续原协议执行，身份明确未知，不再回退到全工作区版本或结果 envelope 哈希；未知身份不会使普通 `evidenceInput` 变成计算 envelope 要求，也不会授予复用或副作用重放权限。

持久化的工具生命周期事件与执行证据使用底层 `toolName`，并以 `invokedToolName` 记录模型调用名；Provider 消息和 assistant checkpoint 保留模型原名。`tool.planned.arguments` 保存解析后的标准命令，`invocationArguments` 保存领域参数。Result 的 `skillAction` 保存 skillId/packageHash/executorId/actionId。领域参数只经一个执行、一个 Result 提交，不建立第二条证据发布链。

已提交的文件生成事实继续进入原 WorkProduct 流程。动作不授予交付目标身份；模型沿原有成果用途选择和当前目标绑定契约提交完整文件集。JSON 可读、脚本成功、业务证据充分与任务完成仍分别判断。

## 参数诊断和生命周期

prepare 参数错误返回 `invalid_tool_argument`、tool/动作身份、phase、JSON Pointer `path`、keyword、必要 expectedType/actualType 和 schemaRef；不复制整个 schema 或输入。拒绝携带 `executionReceipt.startState=not_started`，通过原 Observation 与恢复上下文进入下一轮，不生成成功 workflow 证据。旧通用命令缺 command 也保持严格拒绝，并指出 `/command`。

启动后超时或取消保留输出、文件变更与 started 回执，标记 timedOut/cancelled 并归类失败。即使脚本拦截终止信号后以 0 退出，也不发布成功计算/workflow 证据。启动前已取消则明确 not_started。Host 断连等无法确定启动状态的异常保持 unknown；不自动重试。

`timeoutMs` 可由包声明，范围 100–300000，缺省 30000；模型不能覆盖。Host runner 接收原标准请求及 signal/timeoutMs，应正确实现取消、超时及不重放承诺。OS sandbox 配置启用时依旧走原 sandbox spawn，不能交给普通 Host runner 绕过。

## 应用接入

普通 RunService 使用现有 `computerCommandRunner` 和 `computerExecutableAliases`，不需要应用解析 manifest。将 Skill command（如 python3）映射到 SharedPython 的可信可执行文件；Host runner 只负责传输标准 `HostCommandRequest`：command/executable/args/cwd/environment/timeoutMs/signal。

```ts
new RunService({
  database,
  skills,
  computerExecutableAliases: { python3: sharedPythonExecutable },
  computerCommandRunner: request => sharedPythonTransport.run(request),
  // 其余现有产品配置由应用提供。
});
```

Run 必须已经授予危险命令工具权限，并由正式 Plan 绑定 Skill。应用不可根据工具名自行推导授权，也不重复解释 args 或重做 shell 拼接。使用低层 ToolRegistry 的宿主可调用导出的 `createSkillActionTools`，将工具加入同一 registry；Grant 中仍需显式列入动作名、命令名、Skill 和对应执行根。

迁移顺序：Skill 作者补齐 v2 typed inputs、serialization、effect/replayPolicy，检查位置参数并重新打包；应用所有者安装新 Skill 与内核包，配置 SharedPython transport 和动作授权；最后做同模型隔离对照。本任务没有替应用升级依赖、修改查询语义或重启服务，未证明原 825 事件 Run 已提速。
