# 前缀布局迁入 Runtime 配置

日期：2026-12-05。源码已完成，data-agent 已安装新内核。收尾时观察到配置已迁为v2、全局值为history-prefix-v1，旧模型字段已清理并生成备份。本助手没有发起服务重启；迁移是在本轮工作期间由运行环境触发的，未独立确定触发来源。本轮没有运行真实供应商模型或业务 SQL，也没有推送、发布或修改 HR／Report 的安装包。

## 配置归属

`promptLayout` 现在属于整个 AgentLoop Runtime，所有模型共享：

```ts
new RunService({ ...options, promptLayout: "history-prefix-v1" });
// 直接使用循环的宿主：
runAgentLoop({ ...options, promptLayout: "history-prefix-v1" });
```

可选值仍为 legacy、stable-prefix-v1、history-prefix-v1。运行配置优先于旧模型／provider 字段，显式 legacy 也能覆盖旧 history 设置；模型编辑 schema 不再提供该项。旧适配器构造参数和 provider 文件字段保留兼容解析，仅用于尚未迁移的调用方。未提供运行配置的旧宿主保留原行为，没有静默切换所有下游应用的默认值。

Runtime 在模型工厂边界统一附加可信的 `ModelInvocation.promptLayout`，估算、请求日志、普通调用、流式调用、执行、规划和评估等路径经过同一策略。包装保留 limits、超时、reasoning 展示／续接、历史释放能力以及原有非流式回退，不改工具、权限和证据协议。

适配器按 Runtime 策略编码。显式选择非 legacy 运行布局也选择该布局的 system/developer 状态契约，因此旧模型曾配置 user-envelope 时，新的 Runtime 布局仍采用原生高优先级状态。兼容模式下单独使用旧模型字段的 placement 校验不变。布局不作为供应商生成参数发送，providerOptions 中也禁止夹带该字段。

没有 sections 的阶段仍完整采用 legacy；本次迁移配置归属，不等于规划／恢复／评估已完成分段。Skill 更新、撤权、历史投影、压缩与释放策略均保持原语义。

## Data Agent 运行设置

入口：**知识与数据管理 → 运行设置 → 前缀缓存**，与“答案评估”在同一表单中；运行能力页不新增缓存项。

页面提供“原始布局／稳定指令前缀／长历史前缀”，统一适用于所有场景和模型。`GET/PUT /api/settings/runs` 与 `data/files/run-settings.json` 是唯一新的配置入口，文档版本为 `data-agent.run-settings/v2`，同时保存 assessmentMode 和 promptLayout。

沿用运行设置既有的重启生效机制：页面区分保存值、当前生效值与待重启状态；保存不会热改现有 RunService。评估方式继续由新 Run 固定，已有 Run 不会因保存设置而自动批准。前缀布局属于传输策略，在重启后的 Runtime 统一用于模型请求，包括已有任务后续恢复时的模型调用；不改已有结果。

旧版本页面提交时省略 promptLayout 会保留已保存值，不能意外清空。非法值、外部修改、并发／过期 revision 明确拒绝；接口沿用管理员权限和同源校验。新页面遇到旧后台未提供全局布局时只提示需要重启更新后的服务，不显示一个无法保存的假选项。

## 一次性迁移

启动先加载旧模型文件，再加载运行设置：

1. v1 或缺失的运行设置，以当前默认模型（含 `DATA_AGENT_MODEL_KEY` 覆盖）的有效旧布局作为初始全局值；没有旧值则为 legacy。评估方式保持既有配置／环境回退规则。
2. 先备份并持久化 v2 运行设置。已有 v2 的显式全局值始终优先，不再被模型字段或默认模型变更覆盖。
3. 确认运行设置持久化成功后，备份原模型文件，再移除所有 provider 和 model 上的旧 promptLayout。其他模型从此统一采用全局值；旧文件中不同模型的布局选择保留在备份中。
4. 模型文件发生外部改动时拒绝覆盖。备份使用唯一文件名与0600权限，迁移可安全重入；不输出凭据。Data Agent 模型保存接口也明确拒绝新增 promptLayout，提示使用运行设置。

迁移前核对的默认模型有效值为history-prefix-v1；收尾磁盘检查确认运行设置已保存相同值，assessmentMode仍为auto_approve，所有provider/model的旧promptLayout均已移除，两个文件都有唯一命名的迁移备份。本轮未直接调用生产配置保存接口或发起重启。临时登录在线管理接口以读取当前生效值时返回401，因此在线active值仍不作为已验收事实。

## 代理与其他消费方

Multi Host 的目录新增可选 `supportsRuntimePromptLayout` 能力声明。新客户端只有确认远端理解 Runtime 字段且支持所选布局才保留该字段；旧端点即使认识 sections，也不能静默用自己的旧模型配置覆盖全局选择。无法协商时移除新字段与 sections，发送完整 legacy，保留 peer_legacy_only 诊断。请求大小限制及超限时的完整 legacy 降级不变。

Local／Desktop 的旧模型配置仍可重开、保存和调用，但共享模型编辑 schema 已移除前缀布局项。HR／Report 未接入新运行选项时继续保留原配置行为。自定义 ModelAdapter 需要按其已有职责消费可信 invocation；本次不能证明任意第三方适配器均支持新布局。

## 验证结果

| 范围 | 实际结果 |
| --- | --- |
| 内核相关回归 | 216 项通过，含新增运行配置契约、两协议最终 SDK 发送体、显式关闭覆盖、估算／日志、旧布局和 continuation |
| Local 与 Multi HTTP 代理 | 25 项通过，含运行字段覆盖远端 legacy 模型、旧 peer 降级、原持久化与重开 |
| Desktop | 229 项通过；编译通过 |
| Kernel／Local／Multi | Kernel、Local 构建及 Multi 类型检查通过 |
| Data Agent 已安装包消费 | 类型检查通过；35 项通过，含 HTTP 权限、旧配置迁移、双模型真实 Run、保存不热改与重开后生效，以及原运行能力测试 |
| 设置页面 | 独立浏览器夹具执行真实运行设置保存／回读；桌面1440和手机390宽度检查通过，无页面异常／横向溢出，截图已检查 |
| HR 隔离副本 | 候选包类型检查通过，7 项设置与预算测试通过 |
| Report 隔离副本 | 候选包类型检查通过，14 项设置、预算和实际 Kernel 工作流夹具通过 |

Data Agent 的 Run 验证调用真实应用、持久化、RunService 和模型夹具；内核测试另核对 SDK 最终发送体。本轮不是健康检查替代消费验证，但模型夹具仍不代表生产业务或真实供应商验收。没有重跑已知存在基线失败的全部内核套件，不宣称全库／全部应用验收通过。生产Redis／TiDB、真实供应商调用及在线页面登录验收未完成；服务重启不是本助手执行的动作。生产磁盘迁移结果已只读核对。

安装包：`data-agent/vendor/zhujun-agentloop-0.1.0-local-f6d57214c55e.tgz`，SHA256：

`f6d57214c55e4ccfbe88862d52b15ecc9fef674b3ce33354fc1f91f2d2cd0b94`

包内466个文件与 data-agent 的 node_modules 逐文件一致。package.json 和 lockfile 已由既有更新脚本更新；原始脏工作区和其他改动保留，没有提交或推送。

证据与日志：`packages/agentloop/verification/runtime-prompt-configuration-20261205/`。Data Agent 的可复现入口为 `tests/runtime-prompt-layout.test.ts`、`tests/run-settings.test.ts`、`tests/run-settings-integration.test.ts` 和 `npm run verify:runtime-prompt-layout`（独立模型／设置夹具，不访问生产业务数据）。
