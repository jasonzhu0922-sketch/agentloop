# 管理端答案评估与前缀缓存配置（2026-12-06）

参考 data-agent 的 `src/run-settings.ts`、`web/run-settings.js`，在 Multi Runtime 管理控制台新增 **运行设置** `/admin/evaluation`。该页面提供自动批准/模型评估，以及兼容布局、稳定指令前缀、长历史前缀；模型管理页链接至此，模型编辑项不拥有布局策略。

## 配置与生效

- 配置由平台管理员通过 `/v1/platform/admin/run-settings` 保存，存于 Router SQL 的 `mr_platform_records`（kind 为 `runtime-run-settings`），不新增数据库表。版本校验、事务及乐观更新防止覆盖其他管理员的修改，成功保存写审计。
- Host 通过服务身份与部署绑定调用 `/v1/internal/run-settings`，启动时读取一次并传入 `RunService.assessmentMode/promptLayout`。所有模型采用同一 Runtime 布局，显式 legacy 同样优先，不写入供应商参数。
- 保存不热更新或自动重启 Host。页面依据有效心跳区分“已保存”“已生效”“待重启应用”“未确认”。旧 Host 未上报、心跳过期或离线时，不宣称配置已应用。
- 首次保存前采用原 Host 部署策略及旧模型字段；页面显示尚未保存。保存后统一 Runtime 配置优先。已有 Run 的评估方式保留在 canonical state，旧 Run、检查点及模型目录不自动迁移或改写。
- 保留旧模型/provider 的布局读取兼容，没有清理或删除旧字段。新旧 Host/Router 交错部署时，新增字段可选；新 Host 遇到旧 Router 404 时明确记录部署策略兼容提示。鉴权失败、网络故障、无效配置不静默降级。
- 非 legacy 布局与 `user-envelope` 的冲突在中央配置保存和后续模型保存时拒绝；Host 也检查自身模型配置及刷新。所有保留模型目录版本均检查，覆盖固定旧版本的业务 Host。
- 本功能不修改内核 Prompt 构造、消息角色、历史投影、工具 schema、代理布局协商或 usage 统计，不改变布局和答案评估的默认策略，也不承诺供应商实际缓存命中。

## 验证

1. 配置回归 4/4：SQL 保存及重开、非法字段、并发版本冲突与审计、普通用户拒绝、Host 身份及业务部署绑定、旧 Router 兼容、显式 legacy 优先、后续新增模型冲突。
2. 实际消费链路：通过隔离 HTTP Router 保存设置，以真实 createAgentRuntime/RunService 运行固定模型响应；保存后旧 Host 仍使用 auto_approve/legacy，重开 Host 后新 Run 实际调用模型评估且 invocation 使用 history-prefix-v1，旧 canonical assessmentMode 保持 auto_approve。没有以单纯配置对象相等替代 Run 消费验证。
3. Chrome 真实 Web→Router→SQL 浏览器回归通过：表单保存、刷新持久化、生效状态及冲突错误，桌面与手机排版无横向溢出、无 pageerror。测试用合成管理员与隔离数据库；截图在 `docs/verification/evaluation-settings-20261206/`。
4. Prefix 实际 SDK/wire 回归 36/36：两种非 legacy 布局、稳定区、Skill 更新及撤权、动态状态、Chat Completions/Responses 最终编码等。
5. 管理页/模型目录/Prompt 代理/Local 模型配置重开联合回归 33 项：32 通过，1 项未配置专用 PostgreSQL 测试库而跳过。标准应用契约入口执行时 23/23 通过，随后新增的第 4 项配置边界回归另行通过。
6. 整应用类型检查在实现阶段通过；最后复核时，工作区另行变化的 `tests/user-management.test.ts:197` 出现两处 `Element.checked` 类型错误，未改动该文件消除报错。本次生产源码和配置测试单独类型检查通过，记录在 `source-typecheck.log`。未宣称最终全仓类型检查通过。

## 本机加载与边界

两个本机 Host 无运行任务后，重启归属明确的本地验证栈，保留原 SQLite Runtime、Router PostgreSQL 和工作区。Web 5174 的 `/admin/evaluation` 及 Router/Host 健康入口恢复 200；通过实际服务身份读取配置返回 revision=0/saved=false，说明没有自动保存或切换原策略。没有操作生产部署、推送或更改 Data/Report/HR 的安装依赖。

本轮验证配置消费与界面，不包含新的真实供应商缓存收益测量、真实模型答案质量评估、生产 PostgreSQL 写入并发或 TiDB 验证。Data Agent 仅为只读参考，未修改；Desktop 和其他下游应用的运行设置入口不受此次应用层功能影响。
