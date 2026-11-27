# Skill 工具目录按正式加载事实展开

日期：2026-11-27。本记录合并工具暴露门槛、加载正文精简及独立验证，未发布或替消费者安装。

后续生命周期已改为默认切换卸载、显式 retainSkills 组合；最新实现和安装包见 [工具生命周期](KERNEL-SKILL-TOOL-LIFECYCLE-20261127.md)。本页包和测量保留为该轮历史记录。

## 契约与根因

manifest 提前解析、校验和注册；Grant 决定授权；加载成功是已提交执行事实；模型目录是这些事实的当前投影。四者分别判断。只有同一 owner/Run/Plan/Step 中，已正式成功加载、包/content 身份匹配且仍有授权的 Skill，其具名动作才进入下一次模型请求。

首个错误边界在 `createSkillActionTools` 注册后直接进入 `ToolRegistry.materialize`：它只看 Grant/执行根，没有消费加载事实。因而尚未调用 load_skill，模型已经收到完整动作 schema。旧 activatedSkillNames 按消息中的调用名恢复，也不能替代不可变包身份及提交状态。

消费者证据 `outputs/flash-yield-latency-20261127/` 的两个归档核对如下：新版首次执行请求 seq40 有31个工具，旧版16个；成功 load_skill 的 tool.completed 在 seq59，第二次执行请求 seq66。该时序证明提前暴露。两个 Run 实际模型都是百炼 deepseek-v4.1-flash；差异不单独证明延迟原因。

## 唯一执行和目录链

1. `createSkillLoader` 在执行时验证真实包 hash，返回原始 Skill 指令和简短动作导航。可信的 `loadedSkillIdentity(input)` 来自注册的 loader 元数据，不从 XML、模型参数或任意返回正文猜身份。
2. 原执行链完成并提交 Result 后，将身份及 actor/Run/Plan/Step 附加到已成功的 `tool.completed`。后续 `skill.activated` 是通知，不是另一个加载成功门槛。
3. `collectSkillActivations` 从同叶正式事件线性派生。恢复必须同时有该 call 的成功 result commit 和唯一成功终态；仅通知、仅 Result、缺 commit、unknown 结果、重复终态均不展开。
4. 动作的 `requiresSkillActivation` 与现有 Grant/执行根约束共同过滤 `materialize`。注册和允许命令本身不使动作可见。每个请求的模型目录与 prepare 集合冻结，同一普通/流式响应里先 load_skill，再调用此前未展示的动作也在 prepare 阶段拒绝。
5. 本轮实现当时累计保留全部已加载且仍授权动作；这一行为已由后续默认切换卸载契约替代。压缩历史只改变模型输入正文，不抹除正式加载事实。HIL、重启按原事件恢复；旧包/content hash、其他 owner/Run/Plan/Step 或已撤销权限不能激活当前动作。

没有应用维护的激活列表、新数据库、额外确认工具、维护模型调用或按业务关键词裁剪动作。一般文件、命令、探索和报告能力继续依 Grant 提供。manifest V2、逐动作参数 schema、参数原值、argv、Host policy、底层执行器、Action/Result 和证据链沿原路径运行。

## 展开后的重复成本

公共 `_agentloopContext` 仍随正常动作参数提交。逐工具 schema 只携带轻量对象/数组信封，完整 decision/updates schema 每个请求在 `runtime_decision_context_protocol` 呈现一次。模型原始参数与 checkpoint 不改写；既有 reducer 继续验证字段、证据、作用域、版本、内容处置和权威，错误不能承接证据或授予权限。

这是通用协议编码变化，不影响领域参数的原生 schema。公共信封不再在每个工具中重复完整嵌套生成约束，完整规则由同请求的共享协议说明和确定性 reducer 保持。Chat Completions/Responses 的模拟实际 wire 已核对原样传送该信封与一次完整协议；真实 Provider 的生成正确性和总成本仍需隔离试验。

load_skill 自动正文保留 executor/action → 准确工具名、原生定义未表达的 evidence kinds、工作区和交付使用指导。参数、必填项、结果说明由下一请求原生工具定义提供；不再重复 command/script/args。原始 Skill 指令和参考链接逐字保留；字符串内部领域结构不被内核删除。诊断完整 CLI 时可按现有文件读取机制查看 manifest，普通调用没有额外接口发现轮次。

## 同一冻结消费者包的字符核对

只读包：`3f3ac63e3cd19d0016b0fd7a8401d53dce39fca4d5b2d83bc041f6b2a2fe0ed7`。对比旧消费安装版和本次源码，对15个具名动作的名称、description、领域 inputSchema 做严格相等检查。没有业务命令或模型请求。

| UTF-16 字符或数量 | 原安装实现 | 本次实现 |
| --- | ---: | ---: |
| 已注册动作 | 15 | 15 |
| 加载前模型可见动作 | 15 | 0 |
| 加载后模型可见动作 | 15 | 15 |
| 首轮新增动作 schema 字符 | 26,796 | 0 |
| 有观察后15动作 schema 字符 | 38,826 | 22,341 |
| 完整公共协议 | 每工具重复 | 全请求一份，1,556字符 |
| 自动入口说明 | 15,650 | 3,016 |
| 完整加载结果 | 32,154 | 18,417 |
| 原始 Skill 指令 | 13,448 | 13,448，逐字保留 |

加载后的22,341需要另计共享协议1,556字符一次；不能把共享协议当成已删除，也不能把它重复记到15个动作。保持原16个一般工具的情况下，首轮目录应为16，加载后为31；这部分是同一schema组装的离线对照，真实请求捕获采用独立中性 fixture，不伪装成重跑消费者 Run。

复核：`node packages/agentloop/scripts/measure-skill-tool-catalog.ts`。完整输出在 `outputs/skill-tool-catalog-20261127/measured-consumer-schema.json`。

## 验证结果与限制

- 冻结源码构建及 TypeScript 声明输出通过；`git diff --check` 通过。
- 394项相关回归全部通过，覆盖动作、加载、目录、协议、原值、命令链、Provider编码、上下文、恢复和结果。筛选明确排除了下面的非默认既有失败及需额外权限的sandbox单项。
- 40项实际请求捕获及加载呈现回归全部通过。其中独立13组还覆盖普通/流式请求、同批次、持久化提交拒绝、真实压缩移除正文、owner/Run/Plan/Step/包/授权隔离及两种Provider模拟wire。
- 完整 kernel：861项，856通过、3失败、2跳过。macOS真实sandbox路径已在该完整套件运行，仍禁止普通Host transport绕过。
- 完整 unit：419项，418通过、1失败。
- 全新临时目录安装最终tgz成功（50个依赖），从该安装包导出的API验证首轮0动作、加载后1动作、完整参数原值、单一Result提交和无正文重启恢复。正常3轮为load、业务动作、回答，没有接口发现/确认轮；恢复只需1个普通请求。
- tgz内408个dist文件与隔离构建快照逐字节一致；源码树hash及每文件hash已记录。

完整kernel的失败：failure-report中no_progress错误码预期（STEP_NOT_COMPLETED与RUN_LIMIT_EXCEEDED）；两个planner-capability-recovery fixture依赖仓库应用旧v1 manifest，被现有v2契约拒绝。unit失败为TiDB profile migration旧断言（SHOW CREATE TABLE与information_schema.CHECK_CONSTRAINTS）。这些与本次目录投影无关，保留原失败，未用放宽校验或兼容解析消除。

非默认广泛测试另有既有missing append、visible-directory和table aggregation断言问题，以及引用不存在custom-skills目录的catalog用例；本次相关筛选排除它们。较早HEAD基线复现记录见 `outputs/skill-actions-20261127/baseline-*.log`，当前完整失败保留在本次日志中。

第一次独立离线安装因npm缓存缺少当前解析的`@types/node@26.6.11`失败，不能记为安装通过。随后换全新临时目录，正常从registry补齐依赖并成功运行smoke；没有依赖override、安装脚本或包内容修改。两次日志均保留。

没有真实模型同条件回放、性能承诺或业务计算验收；字符下降不等于延迟下降。既有Redis/SQLite持久化和生命周期fixture继续在完整套件运行，不等于真实集群和全部Provider的生产验收。

## 构建身份及消费者接入

交付目录：`outputs/skill-tool-catalog-20261127/`。

- 安装包：`zhujun-agentloop-0.1.0-skill-catalog-b69df08b8f2a.tgz`。
- SHA-256：`b69df08b8f2a56b9f8f0d0bab795f39a360a65c3ffa62995c207e29af29e5d47`。
- 源HEAD：`1f00fc44020b83f549ad324875f0e2ad83504ab2`。
- 冻结源码树SHA-256：`920dd4284ca1745e3945a52963a0b182ed049042a65b8ceb075eabc2e9f3c7e4`。
- `kernel-source-snapshot.tgz`保留确切源码、测试和脚本；`build-state.json`列出每文件hash、构建状态和验证记录。它是当前dirty工作区的冻结构建，包含先前及同工作区已存在的内核改动，不是纯HEAD发布或独立已提交补丁。

RunService与runAgentLoop消费者继续配置原Grant、Skill绑定和Host command transport即可，不需要新增应用激活列表或过滤工具。低层ToolRegistry调用者若自行装配模型请求，必须使用由同作用域正式加载结果派生的skillActivations，不能用Plan选择或自造列表代替；默认没有加载事实时目录闭合。

manifest继续只接受V2，不要求本次消费者重写业务参数或动作。缺少新身份元数据的旧加载历史不会自动取得当前动作可见性，需要正常重新加载当前包。完整说明见 [Skill动作接口](SKILL-EXECUTION-MANIFEST-AUTHORING-GUIDE.md)。

消费者尚未替换此包或重启服务。没有修改data-agent业务代码、语义目录或数据库，没有提交、推送或发布。本次统一了两个重叠聊天的实现，并完成独立审查与交付验证。
