# 隔离反例与变更边界

起点 b2c65ba5，Node 26.0.0，npm ci --offline --ignore-scripts --no-audit 与 npm run build。外层沙箱拒绝 loopback 和嵌套 sandbox-exec，以下结果取自允许这两项操作后的本机测试。仅合成账号和夹具。

```sh
node --test --test-name-pattern='same node isolates|same Host settings|Agent creation unites|admin HTTP registration' packages/agentloop-local-runtime/tests/capability-inventory.test.ts apps/agentloop-multi-runtime/tests/{agent-runtime-factory,platform-integrations}.test.ts
```

7 项失败。云端只选择 1 个包时目录返回 3 个，未配置的 Router 触发文件中的服务握手，原生操作选择没有生效。本机观察到未选服务参与发现，共享服务仅发现一次，A 有 8 个操作而预期 3 个，显式空仍可见模块和该用户的私有 Skill，模拟撤权后共收到 3 次模型调用而预期 1 次。无真实跨账号泄漏证据。

|正式来源和变更|消费和失效|
|---|---|
|AgentSettings.mcpBindings 取代 mcpServerKeys，本机受信宿主按账号与 B 给出相同选择。服务 key 加原生 toolAllowlist|发现前与服务限制取交，loader 生成工具和短目录。服务变更、选择变更使原实例旧授权失效。能力标签没有授权作用|
|Release.skillBindings、模块 skillSelection、来源和包摘要|物理目录只提供候选。按实例绑定确切包，用户与当前状态进一步收窄。变更拒绝旧正文和操作|
|本机受信授权版本与 Connector 范围|装配、受理、请求和执行核对。固定服务仍按原 provider 分流|
|DecisionHost 与现有 Run 上下文|Resolver 短目录、Planner 候选、Execution schema/正文、审阅与续跑沿用原装配。实际发送前检查当前权限，保留原配对与历史证据，不新增模型字段|
|管理 API 与 Desktop|完整实例身份、配置、装载、失效原因分别展示。账户和 Run 准入不能由装载状态推断|

不改变模型角色、缓存布局、派发键、HIL、交付及未知回执规则。Data 仅在 116dd5f5 独立工作树消费候选包。
