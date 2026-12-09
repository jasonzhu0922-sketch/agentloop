# Report Agent 新版本发布记录

日期：2026-12-09（Asia/Shanghai）。基于本机 AgentLoop 最新内核发布，并以正常 Router、Runtime Host 和真实 `/v3/tasks` Run 验证。保留工作区其他未提交修改；没有提交或推送代码。

## 发布内容

- 内核 release：`0.1.0-cb9fa480ca1bfddf`，SHA-256 `167046987fe24d6243d5cbad614910e69ac589d6d19685860e2984ee9579f7c0`。
- Report Agent release：`report-headless-20261209-r1`，inventory SHA-256 `3e4cf161064368cfe6a3cc5176aaa639214dfe7e48afd6dbbdb7e35f22b9e29d`。包含 4 个报告业务 Skills；已删除 `ledger-directory`，账套目录改由配置的 `baowu-main-data-mcp` 查询。
- 新实例：`report-04`，`http://127.0.0.1:8797`。Host 通过受信 preload 将 `@zhujun/agentloop` 及其 package metadata 固定解析到不可变内核 release。启动配置和运行时 capabilities 均确认没有 `ledger-directory`。
- 通过实际 Router 管理入口确认 `report-04` heartbeat 为 ready 后激活新 release。Agent Settings 已移除 `ledger-directory`，保留 `baowu-main-data-mcp`、存储域和其余 4 个 Skill。旧 `report-03` 与原已激活会话继续绑定旧 release，不做迁移。

## 实际消费链验收

管理员登录后为验收临时增加的 Agent 权限在结束时已恢复；原先没有报告 Agent 授权的账户仍保持原状态。

正常入口 `/v3/tasks` 创建 Run `059422d2-459a-4c60-923f-fed69c427906`，assignment `assignment_6ed479ec-686b-4ff5-a4be-d9ed1e504b12`，实际绑定 `report-04` / `report-headless-20261209-r1`。首次 MCP 查询以“宝钢”返回 29 个候选，正确触发 Human-in-the-Loop；验收选取 MCP 候选“宝钢特钢有限公司 / 1507”，再经期间目录精确全称查询唯一确认。实际报告 Connector `YFZK_RPT02` 与 `YFZK_RPT01` 均以 `dataMode=live`、`complete=true` 成功返回，确定性 Skill 处理 5 条明细。

生成 DOCX `reports/宝钢特钢有限公司-预付账款超期提示报告-202609.docx`（41,740 字节，SHA-256 `638a19b0a5aa7993d2ca551a9f27a8f2f6faaab9a01feb4536f6fbb12575b5d0`）。Runtime 的 artifact acceptance 对 SHA-256/非空/请求路径/可读性均通过；交付引用与当前 target 一致，候选获批，最终出现 `terminal.delivery_committed` 和 `run.completed`。Run 的最终状态为 `completed`。

另一个首次意图解析尝试三次生成不符合新内核能力引用约束的结果，并进入重试 Human-in-the-Loop。该未交付 Run 已取消；其后第二个 Run 完成了上述完整交付。这揭示当前意图解析在错误输入时仍可能多次重试，本文不把它当作 Report Agent 发布成功的必要依赖或已修复问题。

## 检查与剩余边界

- Multi Runtime TypeScript 类型检查通过。
- 本地 pinned-kernel、混合固定/源码 Host 启动配置与目录隔离相关测试 8/8 通过。
- Report Agent package/module、MCP Skill 声明及 Prompt/实际 Host HTTP 消费测试，在新发布内核 preload 下 8/8 通过。
- 此前针对内核回归运行的 125 项定向集合为 118 通过、7 失败（`candidate-recovery-chain` 5 项、`skill-tool-catalog-integration` 2 项）。未把这些失败算作通过，且未在本次通过修改测试来掩盖它们。完整结果保存在 `/tmp/report-release-kernel-tests.log`。
- 已验证本机运行 Host 和用户面真实任务链；没有宣称独立 Data Agent 仓库、生产环境或其他外部安装已升级。

启动路径将旧 `report-03` 的本地源刷新改为显式 `localSourceRefresh: false`，并新增混合 Host 配置处理，确保未来同时启动旧固定实例和新固定实例时不因对旧部署打包而覆盖不可变新版本。固定版本的 Host 由独立 `pinned-kernel.mjs` 解析 hook 强制使用登记内核。
