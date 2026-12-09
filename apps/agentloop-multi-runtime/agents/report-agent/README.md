# Report Agent 无头模块

此目录是 Report Agent 的独立源码，直接在 Multi Runtime 仓库内维护。构建、测试和运行不依赖旧 Report 应用或历史 `.private-agent-modules` 包。

## 代码归属

- `module.mjs`：AgentModule 入口，贡献规划、模型包装、Skill 与执行授权；平台创建唯一 Runtime。
- `src/report-system-prompt.mjs`：报告固定规则，直接编辑，不再从旧应用提取。
- `src/report-planning-context.ts`：报告意图与规划契约。
- `src/skill-catalog.ts`：声明包发现和报告能力过滤。
- `skills/`：账套目录、预付超期、禁入供应商、企业信息和人事报表的声明、脚本及模板。
- `python/report_agent_runtime/`：固定 Connector 协议和报告生成运行库；`mock_data.py` 仅供显式模拟验证。
- `requirements.txt`：独立 Python 环境依赖。

模块没有前端、HTTP 服务、账号库、独立模型管理或自带内核。模型与授权来自平台。`hr-report` 是报告 Skill，不是 HR Agent。

## 打包与运行

在 Multi Runtime 应用目录执行：

```sh
node scripts/package-report-agent.ts ./data/report-agent/releases/release-id
```

打包器只读取本目录，输出不可变清单和逐文件 SHA256。生产执行使用该快照，后续改源码需重新打包、生成新 Release 并发布；不修改已发布包。输出也可放在 `.private-agent-modules/`，它只是可重建产物，不是源码依赖。

宿主 `moduleConfig` 必需绝对路径 `python`、`connectorConfig`，可选 `credentialEnvFile`。配置、凭据及运行数据放在源码包外。Python 依赖安装示例：

```sh
python3 -m venv data/report-runtime-python
data/report-runtime-python/bin/pip install -r agents/report-agent/requirements.txt
```

平台通过 `AGENT_PLATFORM_CONFIG_PATH` 注册版本，通过 `AGENT_HOST_CONFIG_PATHS` 启动独立 Host。Host 使用平台统一账号、模型和报告 Skill 权限，以及独立存储与执行空间。已授权用户可在 Run 命令权限和现有 OS 沙箱内运行工作区辅助脚本，无需绑定 Skill 声明动作；报告业务取数、计算和工作流证据仍使用声明动作。

## 验证

```sh
npm run test:report-agent
```

默认解释器为 `data/report-runtime-python/bin/python`，可用 `REPORT_MODULE_PYTHON` 指定另一独立解释器。测试默认直接使用本目录，不要求设置外部源码路径，不调用真实模型、不查询真实业务数据。

覆盖模块包完整性、平台 Runtime 装配、实时授权与撤销、声明动作、OS 沙箱内模拟 DOCX 生成、两模型协议最终发送体的 Prompt 分段与高优先级尾部。真实模型和业务报告交付需单独验收。
