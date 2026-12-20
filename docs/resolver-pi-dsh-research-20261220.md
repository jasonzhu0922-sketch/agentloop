# Pi、DeepSeek Harness 与 AgentLoop 的会话解析边界

2026-12-20 · 阅读公开源码与发布包，未安装或执行第三方插件，未把用户会话发给外部服务。

**结论：保留一次必要的语义判断，不给每轮对话增加意图分类器。** Pi 和 DSH 的默认主循环都能直接消费用户输入。它们提供输入处理、引用、上下文和工具扩展点。在核验的官方主路径及公开插件样本中，没有发现能直接产出 AgentLoop 正式会话决定的组件。

## 用同一个请求判断组件是否有用

“这个布局不好看，你用 HTML 格式来展现吧。”真正未决的是“这个”指哪份工作，现有内容能否满足请求，以及用户要求改什么。即使分类器把这句话判为“转换文件”，仍无法据此取得获准使用的文件版本。

| 要完成的决定 | 责任方 | 何时无需额外判断 |
| --- | --- | --- |
| 找到本轮要用的对象 | Resolver 根据当前请求和候选判断指代。Runtime 校验对象归属、版本与权限 | 明确选中的对象可直接绑定。多个可能对象才需要消歧 |
| 确定沿用内容还是获取新事实 | 同一次输入选择，允许明确的独立补充来源 | 只改变呈现且现有证据足够时，沿用已有内容，不重复发起原分析 |
| 确定如何制作交付物 | 有方法选择才由 Plan 决定。Execution 在绑定范围内完成 | 固定方法和唯一权限绑定不再交给另一个模型复述 |
| 确认能交付 | Runtime 依实际回执和交付要求核验 | 任何意图标签、置信度或插件路由都不能替代 |

## Pi 的实际路径

核验 [earendil-works/pi 提交 51c98db7](https://github.com/earendil-works/pi/commit/51c98db77b1f2376248cbe1a8bdb90be592b6ac3)，旧仓库 badlogic/pi-mono 已跳转到此仓库。

- Coding Agent 先处理显式扩展命令，再走可选的 [input 事件](https://github.com/earendil-works/pi/blob/51c98db77b1f2376248cbe1a8bdb90be592b6ac3/packages/coding-agent/docs/extensions.md#L1111-L1121)。扩展可放行、转换或处理输入。随后按需展开 Skill 命令与模板，见 [AgentSession](https://github.com/earendil-works/pi/blob/51c98db77b1f2376248cbe1a8bdb90be592b6ac3/packages/coding-agent/src/core/agent-session.ts#L2318-L2341)。
- [Agent 核心](https://github.com/earendil-works/pi/blob/51c98db77b1f2376248cbe1a8bdb90be592b6ac3/packages/agent/src/agent.ts#L385-L454)把消息交给循环。[一次模型请求](https://github.com/earendil-works/pi/blob/51c98db77b1f2376248cbe1a8bdb90be592b6ac3/packages/agent/src/agent-loop.ts#L390-L406)先做可选上下文变换和消息转换。[主循环](https://github.com/earendil-works/pi/blob/51c98db77b1f2376248cbe1a8bdb90be592b6ac3/packages/agent/src/agent-loop.ts#L247-L282)根据响应执行工具或结束。这里没有强制先让另一个模型输出一份完整任务说明。
- 名称相似的 [model-resolver](https://github.com/earendil-works/pi/blob/51c98db77b1f2376248cbe1a8bdb90be592b6ac3/packages/coding-agent/src/core/model-resolver.ts#L1-L3)选择模型，[schema Resolver](https://github.com/earendil-works/pi/blob/51c98db77b1f2376248cbe1a8bdb90be592b6ac3/packages/schema/src/resolver.ts#L1-L23)解析 JSON Schema 引用。[计划模式示例](https://github.com/earendil-works/pi/blob/51c98db77b1f2376248cbe1a8bdb90be592b6ac3/packages/coding-agent/examples/extensions/plan-mode/index.ts#L204-L220)按模式注入指导。
- 第三方 [pi-prompton 0.8.1](https://www.npmjs.com/package/pi-prompton/v/0.8.1) 与 [pi-promptsmith 0.4.0](https://www.npmjs.com/package/pi-promptsmith/v/0.4.0)处理提示词草稿。[任务标签](https://github.com/the-matt-moo/pi-prompton/blob/780be5d88b9fc9847b88bf2c14304045a65be6d3/src/types.ts#L11-L20)覆盖调试、评审、解释等，不携带 AgentLoop 的正式输入身份。自动改写也不能替换用户原话作为强制约束的依据。

## DSH 的实际路径

核验 [deepseek-ai/deepseek-harness 提交 9e7a0955](https://github.com/deepseek-ai/deepseek-harness/commit/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b)。本机另有较早版本 `47f94385`，下列链接以本次上游提交为准。

- [默认驱动器](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/core/agent-loop/src/agent.ts#L288-L311)取出排队消息、准备可用工具与上下文，再通过 `agent/pre-step` 进入当前步。[模型调用](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/core/agent-loop/src/agent.ts#L454-L475)和[工具执行](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/core/agent-loop/src/agent.ts#L562-L581)处于同一循环。扩展点允许插件介入，无须为每次输入另建一套会话解析流水线。
- [SessionReferenceResolver](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/context/session-reference/src/index.ts#L1-L5)把宿主显式给出的跨会话引用准备成有来源、有限长度的只读快照。[文件引用](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/context/file-reference/README.zh.md)提供路径补全。[SessionInputResolver](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/client/ui-conversation/src/client/input/hub.ts#L123-L135)定位会话输入界面。三者都不能直接回答自然语言中的“这个”指什么。
- [计划模式](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/plan/plan-mode/README.zh.md)、[目标续行](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/goal/goal-round-driver/README.zh.md)和[提问工具](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/interaction/tool-ask-user/README.zh.md)分别处理已选模式、已激活目标和实际用户决策缺口。

## 能找到的第三方意图插件

[dsh-intent-recognition 0.7.0](https://www.npmjs.com/package/dsh-intent-recognition/v/0.7.0) 是第三方 Cordis 插件。核对了 npm 发布包完整性及其对应的源代码提交 `1002ee9d`。

1. [识别引擎](https://github.com/lilixinsniper/dsh-intent-recognition/blob/1002ee9d9278ddcf96d38d4745f1f63588fa90c6/src/pipeline/engine.ts#L53-L110)先读取预设场景、意图库和模型配置，按配置尝试规则、向量候选、Jev、微调模型和通用模型等路径。可提前命中，逐层不一定都调用模型。可选历史文本在最后一层传入，前面几层已可能返回。
2. [输出](https://github.com/lilixinsniper/dsh-intent-recognition/blob/1002ee9d9278ddcf96d38d4745f1f63588fa90c6/src/types.ts#L131-L148)有意图、置信度、命中层、可选参数和路由。没有由 AgentLoop 核验的 Result、产物版本、当前授权或交付决定。两个会话输入相同、所指文件不同，分类相同仍需各自绑定来源。
3. [程序接口](https://github.com/lilixinsniper/dsh-intent-recognition/blob/1002ee9d9278ddcf96d38d4745f1f63588fa90c6/src/index.ts#L112-L123)调用 `predict(service, query, context)` 后会尝试写入查询与预测日志。[Agent 工具入口](https://github.com/lilixinsniper/dsh-intent-recognition/blob/1002ee9d9278ddcf96d38d4745f1f63588fa90c6/src/service-tools.ts#L161-L172)还会按[策略](https://github.com/lilixinsniper/dsh-intent-recognition/blob/1002ee9d9278ddcf96d38d4745f1f63588fa90c6/src/dispatcher.ts#L158-L167)执行路由。配置了路由且处于默认 auto 时，第 1、3、4 层命中可直接执行。suggest 只禁止自动执行，不关闭预测日志。
4. [dsh-intent 0.0.1](https://www.npmjs.com/package/dsh-intent/v/0.0.1) 在本次检索到的 npm 说明中仍是占位包。检索覆盖上述公开版本和关键词匹配结果，未覆盖所有私有或未来插件。

## 对 AgentLoop 的决定

[会话入口](../packages/agentloop/src/runtime/run-service.ts)在恢复时优先使用已提交的决定。新的自然语言会话仍有一次独立 Resolver 调用，复杂修正或历史查找可能增加轮次。[方法选择](../packages/agentloop/src/planning/goal-execution.ts)在没有候选和可选能力时可直接沿用既定绑定。此次调研没有改变这些运行行为。

优先减少重复判断。可直接取用的明确选择交给 Runtime，真正需要解释的自然语言只由一个责任方处理。以后若评估把普通会话的语义判断放到首次工作决策中，必须先验证无需新增模型往返，并保留首个实际动作之前的授权、来源和交付约束。该方向尚未实施。

只有应用本来就维护封闭的业务意图库，且有独立分发需求时，才值得单独评估分类插件。即使届时使用，也应限制在应用候选建议，先处理数据出境与留存问题，不能据此授权或直接执行。验证应覆盖同文不同对象、只改呈现、强制刷新、多个来源比较和撤权，分别核对首次正确绑定率、错误重算、修正轮次、实际交付与总开销。
