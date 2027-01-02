# Report Agent 无头模块

此目录是 Report Agent 的独立源码，在仓库根目录独立维护，[构建入口](package.ts)供 Multi Runtime 和离线交付共用。构建、测试和运行不依赖旧 Report 应用或历史 `.private-agent-modules` 包。

通用接入步骤、配置与验收要求见[子 Agent 开发与接入指引](../../docs/sub-agent-development-and-integration-guide.md)，内核／平台／业务边界问题见[配套讨论](../../docs/sub-agent-boundary-discussion-20261212.md)。

## 代码归属

- `module.mjs`：AgentModule 入口，声明领域知识、Skill 包和选择范围及执行环境；平台创建唯一 Runtime。
- `src/report-system-prompt.mjs`：报告固定规则，直接编辑，不再从旧应用提取。
- `src/report-planning-context.ts`：报告领域知识与规划契约；不创建 Planner。
- `src/skill-catalog.ts`：声明包发现；来源匹配和当前授权筛选由 Host 统一执行。
- `skills/`：账套 Excel 导出、预付超期、禁入供应商、企业信息和人事报表 5 个业务包的声明、脚本及模板。公司／账套目录查询使用 Runtime 配置的 MCP 能力。
- `python/report_agent_runtime/`：主数据和业务数据 MCP 正式 Result 消费与报告生成运行库；`mock_data.py` 仅供显式模拟验证。
- `requirements.txt`：独立 Python 环境依赖。

模块没有前端、HTTP 服务、账号库、独立模型管理或自带内核。模型与授权来自平台。`hr-report` 是报告 Skill，不是 HR Agent。

## 本地运行

使用 Node.js 26，在仓库根目录安装锁定依赖并构建公共包。以下平台命令在 `apps/agentloop-multi-runtime/` 执行。用 `npm run package:report-agent -- <新目录>` 指定候选路径，省略时输出到该工作区的 `data/report-agent/releases/`。

遵循[本地 Agent 与实例](../../apps/agentloop-multi-runtime/README.md#本地-agent-与实例)。在私有配置中保留 Report 的实例 ID、服务凭据引用、工作区、Python 和连接配置。修改模块或 Skill 后重启，所有 Report 实例使用同一份当前源码。

可选 `moduleConfig.kernelSkillNames` 列出所需内核 Skill（如 `["docx"]`），与业务包通过同一 `skillSelection` 筛选；默认不额外选入内核 Skill。宿主 `moduleConfig` 只需提供绝对路径 `python`。Report 数据服务与凭据由平台统一登记和管理；在 Report Agent 的 MCP 选择中绑定 `baowu-main-data-mcp` 和 `report-data` 后，Runtime 通过现有 MCP 工具取数，并用 materialize_result_json 将正式 Results 无损保存到工作区。脚本通过 input-file 消费这些结果，只声明领域参数、计算和渲染；不再创建本地 MCP 桥接，也不注入 MCP 地址或令牌。Skill 不接收 API 凭据。Python 依赖安装示例：

```sh
python3 -m venv data/report-runtime-python
data/report-runtime-python/bin/pip install -r ../../agents/report-agent/requirements.txt
```

Host 使用平台统一账号、模型和报告 Skill 权限，以及独立存储与执行空间。已授权用户可在 Run 命令权限和现有 OS 沙箱内运行工作区辅助脚本，无需绑定 Skill 声明动作；报告领域参数、计算和工作流证据仍使用声明动作；实际取数统一走 Runtime 已注册 MCP 工具。

详见[账套主数据迁移及验证](../../docs/report-company-accounts-20261219.md)。

预付账款超期和供应商结算报告在账套、期间和必需来源全部核对后，若本次范围为零行，直接返回文字结论并结束，不生成报告或占位文档。有数据时使用 Skill 默认格式，只有用户指定的格式才约束文件验收。详见[空结果交付与回归验证](../../docs/report-empty-result-20261219.md)。

## 验证

```sh
npm run test:report-agent
```

默认解释器为 `data/report-runtime-python/bin/python`，可用 `REPORT_MODULE_PYTHON` 指定另一独立解释器。测试默认直接使用本目录，不要求设置外部源码路径，不调用真实模型、不查询真实业务数据。

覆盖模块包完整性、平台 Runtime 装配、实时授权与撤销、声明动作、OS 沙箱内模拟 DOCX 生成、两模型协议最终发送体的 Prompt 分段与高优先级尾部。真实模型和业务报告交付需单独验收。
