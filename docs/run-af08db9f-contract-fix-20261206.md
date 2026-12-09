# Run af08db9f：输出格式、Skill 身份和内部候选边界修复

2026-12-06。源码修复、本地构建和下述验证已完成。未重启服务，未修改原 Run，未安装下游应用内核，未执行真实供应商新 Run。

## 依据与原因

原 Run `af08db9f-b447-4321-bcde-1a67636b2f62` 的 1019 条事件及归档快照显示：

| seq | 事实 |
| --- | --- |
| 19 | Resolver 正确返回 presentation 交付目标，未提供具体 format；约束包含输入文件“设计稿.md” |
| 41–42 | `pptx` 包已发现并校验，不能将这次失败归因于未安装或发现失败 |
| 53–55 | taskUnderstanding 的 format 变成 markdown，规划候选仅 research、docx |
| 122 / 132 / 135–138 | 模型输出 `<plan_revision_decision>`，被自动批准并保存成事实步骤结果 |
| 202 / 214 / 226 | 生成步骤仅绑定 research；尝试 `load_skill("native-pptx")`，返回 NOT_FOUND |
| 后续 | 未成功加载 PPTX Skill，使用 python-pptx 生成文件；artifact acceptance 为 caveated，自定义检查没有注册验证器；最终答复没有内部标签 |

首个确定的格式错误位于 `understandTask`：将 objective 和 userConstraints 拼成字符串，再寻找最后的创建动词。输入约束里的文件名也含“设计”，使输入扩展名进入输出格式字段。错误随后影响 Skill 候选，再被模型执行阶段的 Skill／executor 身份混淆放大。

原始模型请求／响应的完整 HTTP 正文不在归档中；不能证明伪计划文本是逐字复制某段 Prompt。可确认当时 currentDecision.nextAction 为 submit_completion_candidate，实际返回却是控制决策，并被作为业务 Result 接受。

用户反馈 DeepSeek 4.1 Flash 没有出现同样问题。这是分析触发条件的线索，尚未做相同输入的供应商对照实验。实现不包含供应商或模型名称判断，也不改变供应商参数。

## 修复契约

1. **格式字段保留来源边界。** Resolver 已提供的 format 继续优先。缺失时，objective 和 constraints 分开处理：constraints 仅以既有解析器识别明确的输出格式声明，不再拼接后扫描来源文件或任意动作；objective 继续使用既有交付子句解析；原生转换的隐式格式规则保留。完整约束仍交给 Planner，不删除来源证据。不改公开类型或要求宿主新增必填字段。
2. **Skill 身份精确解析。** 不把 executor ID 注册成 Skill 别名，不进行模糊匹配，不自动装载或扩大授权。未知名字仍返回 NOT_FOUND，但提供最多 16 个当前步骤已授权的名称及准确调用提示；未授权的已有 Skill 不进入提示。失败加载不改变激活工具集合、包版本和恢复语义。
3. **控制文本不能成为结果。** 把 plan revision 控制包络接入已有内部内容识别、流式投影、公开回放和候选重写边界。原始诊断保留；污染候选必须由模型重写，不能裁剪后作为成功事实提交。新增修复提示明确只完成当前 admitted leaf，控制决策交给相应结构化阶段。沿用原有有界重试和失败机制，不给正常答复新增模型调用，不关闭 auto_approve，不放宽完成条件。
4. **应用指导避免身份混淆。** presentation-production practice 升为 1.0.1：按当前目录精确名称加载 Skill，再使用其声明入口；不把固定 executor 当作 Skill。既有 Run 的 practice 快照不改写。

没有引入 PPT 内容、游戏内容、文件名、Run ID 或供应商专属运行逻辑。测试夹具保留原 Run 的触发文本用于回归。已知内部协议标记的检查不是任意编码、任意私密内容的通用检测器。

## 影响范围和兼容性

影响内核 `understandTask → Skill 候选 → Planner`、`load_skill → 激活目录`、`模型候选 → Assessment → publishedResult`、流式和历史读取。消费方包括 Multi Runtime Host／Router／Web、Local Runtime、Desktop，以及构造 RunService 的 Data／Report／HR Agent。

公共 API、工具名称和输入 schema、事件名、Run 状态、持久化 schema、Result 引用和产物交付身份保持不变；错误码仍为 NOT_FOUND，仅未知名字的错误描述提供授权范围内的纠正信息。普通业务 JSON／HTML、既有 Skill 名与 ID、成功加载路径、显式 Resolver 格式、旧配置和已有数据无需迁移。旧污染事件读取会被隐藏，原始归档不批量改写。

正常路径不新增发现、确认、评估或重规划调用。仅污染候选消耗已有修复预算；连续污染会明确失败。此次未更换 Prompt 布局、角色、工具排序、strict、预算、缓存计费及默认策略。修复提示和 practice 按既有类型化区块构建；动态修复只在异常后追加。

## 实际验证

- 内核构建成功；Multi Runtime、Local Runtime、Desktop 类型检查通过。
- 契约测试组 125 项：122 通过，3 项失败。完整 agent-loop 文件 128 项：121 通过，7 项失败。只读 Node 加载钩子恢复本次涉及源码及原有测试到改动前版本、保留其他工作区改动后，相同 10 项失败全部复现：7 项 agent-loop 既有行为／断言差异、2 项 research 引用的自定义 Skill 目录不存在、1 项 Memory 保存失败的答复断言差异。未将它们计为本次通过项。
- 5 个新增复现测试使用改动前源码均失败，修复后通过：真实约束导致格式污染、格式声明来源隔离、逐字符流与旧中间结果隐藏、RunService 自动批准前重写并持久化正确 publishedResult、错误 executor 名的授权提示及纠正加载。
- 另测普通答复仅一次模型请求，连续控制文本在已有两次修复预算内停止，未进入 Assessment。
- 真实 bundled `pptx` 包经 load_skill 和包内实际原生工具完成一页可编辑 PPTX 构建、inspect、文字读取与包完整性检查；使用合成模型驱动真实工具，共 4 次调用（加载、构建、检查、答复），没有额外发现请求。这不是原游戏推介的视觉／业务验收。
- prefix-cache／history-prefix／内部策略实际 SDK 请求体测试 44/44 通过，覆盖动态变化、精确正文更新、撤权及两协议原生高优先级尾部。
- Web／Desktop 旧状态和中间控制内容回放、Router 旧缓存、新旧代理 HTTP、Local 设置持久化／重开：28/28 通过。
- Desktop 会话、管理设置至 Host／真实 RunService、Skill action／持久化 Result／历史恢复：65/65 通过。
- 原 Run 全部 1019 条事件经过当前公开边界和 Web／Desktop 实际投影回放，两端保留 completed 和 959 字符真实最终回复，内部计划标签不再展示；共享 renderProcess 输出也验证不含标签。没有改动原 Run 数据或重新执行其工具。

代理 HTTP 与 macOS 沙箱执行测试在受限环境出现 EPERM 后，使用获准的本机测试环境重跑通过。测试只使用隔离工作区、合成记录和临时服务。

日志在 `docs/verification/run-af08db9f-20261206/`。Data、Report、HR 的 RunService 和事件消费入口已做源码检查；没有替换它们独立 vendor 内核，未做新业务 Run，不能宣称这些应用完成验收。

## 生效及验证边界

服务进程尚未重启；本地 dist 构建完成不代表现有进程已加载修复。需要后续加载新构建后验证新业务 Run 和旧会话重开。没有发起真实供应商测试，因此不宣称已验证任一模型的修复后业务成功率、质量或性能；没有对最终游戏推介 PPT 做逐页渲染验收。更一般的自然语言交付子句解析仍有词法边界，本次不重写该分类器，也不把已存在的污染 Run 自动视为修复完成。
