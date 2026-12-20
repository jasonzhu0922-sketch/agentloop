# D8：Report 业务数据 MCP 迁移及验证

> 2026-12-14 更正：本文的本地桥接实现已被移除。当前实现复用 Runtime 原生 MCP 工具和正式 Result 物化，脚本只消费结果；见 [修复与验证记录](report-native-mcp-results-20261214.md)。以下为当时的历史记录，不代表当前启用路径。

## 实现范围

独立服务位于 `~/coding/shared-mcp/report-data-mcp`；同目录的 `baowu-main-data-mcp` 继续提供公司／账套目录。Report 的财务、供应商附件、企业信息与 HR 固定数据操作迁入新服务，API 地址、凭据、HR 组织目录与查询约束由服务侧维护。Report Skills 移除了平台 Connector 声明及旧业务 API 直连路径，保留报告计算和渲染，并通过 Host 注入的 MCP 通道取数。126 邮箱等平台 Connector 不属于此次迁移。

平台登记和管理 MCP，Agent 选择绑定服务；Host 为受信任的只读工具提供本地桥接，并在调用与读回时核对当前绑定。大结果必须完整分块读回并校验 SHA-256 后才能用于计算；服务内临时缓存不是正式 Result 或历史恢复保证。配置和启动步骤见新服务的 README，平台示例配置见 `apps/agentloop-multi-runtime/config/mcp-servers.example.json`。目标目录保留了早期骨架中的 `config/report-connectors.example.json`，它不是新服务使用的配置；按 README 使用 `config/upstream.example.json`。

## 验证与边界

2026-12-14 在当前源码执行：

- 独立服务 `npm test`：10 项通过，覆盖固定操作、鉴权、HR 组织选择、上游错误、分页及大结果读回；上游为测试替身。
- `tests/report_mcp_client_test.py`：5 项通过；Host 桥接测试：2 项通过，覆盖受信任只读工具及绑定变更后的拒绝。
- `tests/report-agent-module.test.ts`：6 项通过，覆盖 Report 模块装配、Skill 声明与 Prompt 分段。
- 从目标服务目录运行 `scripts/verify-report-data-mcp.ts`：通过 MCP、Host 和 OS 沙箱验证预付报告（1 个产物）、禁入供应商报告（3 个产物）、企业信息及 HR 报告；撤销绑定后上游没有被继续访问。所有数据均为 fixture，未调用真实模型或真实业务 API。

本次没有部署、安装或重启服务，也未在平台登记生产 MCP、使用真实凭据或验证生产数据、真实模型规划及业务交付。上游接口契约、生产网络与凭据、配置轮换后的 Host 重装配和真实报告内容仍需在目标环境验收。已有部署、旧 Run 和其他下游应用的完整恢复与消费链未在本次验证，不能据此宣称整体兼容或业务验收通过。
