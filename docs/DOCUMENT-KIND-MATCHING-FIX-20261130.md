# 广义 document 匹配修复与验证（2026-11-30）

## 契约及根因

未指定 format 的 kind=document 接受 Word、PDF、PowerPoint、文本、Markdown、Excel、HTML 等文档；具体 format 继续独立约束编码。原实现的路径分支拒绝 XLSX/PPT，显式 artifactKind 分支还拒绝 txt、spreadsheet、presentation，造成绑定与后续回执判断不一致。

仅修改 `packages/agentloop/src/runtime/tool-progress-policy.ts` 的 document 分支，共用物理文档格式族判断。显式 spreadsheet/presentation 元数据在 document 判断中接纳；保留 generic_file 回执已有兼容语义。CSV 作为 spreadsheet 已支持格式也纳入广义文档；无类型元数据的任意未知扩展名仍不匹配。

没有修改 normalizeArtifactKind、格式别名函数、显式 format 的独立检查及其他具体类型的匹配分支。doc/docx、excel/xlsx、md/markdown、htm/html 等原别名保持；xls/xlsx、ppt/pptx 不新增等价关系。公共 API、导出、工具名称、输入输出结构、默认配置、持久化结构、事件和交付协议均无变化。

## 消费边界排查

- `bind_delivery_target`：仍校验已准入目标、权限范围、当前成功观察、版本、非空字节、哈希和可选工作区实时字节；完整集合原子绑定规则不变。
- `work-product-semantics`：工具回执及用途声明仍经相同目标匹配，不能凭类型匹配产生用途或交付所有权。
- `delivery-candidate`：匹配验收回执，按原规则要求绑定集合每个当前版本通过验收，形成完整集合的 deliveryClaims。
- `planning/assessor`：验收回执 artifactKind 使用相同匹配函数；`evaluation-contract` 的能力准入、当前绑定过滤也依赖此函数。
- `agent-loop`、`conversation-task-intent`：分别消费目标匹配和 format/kind 一致性；本修复让 document 的新格式可准入，不改变格式别名。
- Local Runtime、Desktop、Multi Runtime 使用 workspace 内核；hr-agent、data-agent、report-agent 使用 vendor 固定包，源码修复不会自动升级这些应用。

## 实际回归

新增测试覆盖路径与显式 kind（包括 xlsx/spreadsheet/excel、pptx/presentation、txt）、doc/docx/pdf/ppt/pptx/txt/md/markdown/xls/xlsx/csv/html/htm、PDF 格式拒绝其他格式、未知文件拒绝、具体类型约束及原格式别名。

真实 Run `e21a8445-781c-474d-9301-530c2c0852f6` 的最小事件夹具位于 `tests/fixtures/work-product/document-package-e21a8445.json`：保留生产回执、首次绑定参数、5 个验收回执；无关前序结果省略，但保留原工具身份和叶内序列。生产回执保持原字符串，因为观察版本哈希依赖原始结果。未复制业务输入或文件内容。

`skill-delivery-binding.test.ts` 验证：

1. 首次请求中的 5 个 versionId 与重放观察逐一相等。
2. 3 DOCX + PDF + XLSX 单次绑定同一个 document 目标，完整集合及版本不变；显式 PDF 目标拒绝此集合。
3. 未验收及仅验收前 4 份时不生成集合交付声明；5 份均验收后，候选声明保留全部成员，XLSX 验收回执也能进入 deliveryReceipt。
4. 每份真实回执经过 `enforceAdmittedAssessment` 的类型筛选；`recordCanonicalAssessment` 使用受控评估夹具后才产生 5 文件的 acceptedCanonicalDelivery。物理匹配与验收本身不将任务标记完成；这不是独立业务语义验收。

另外对原工作区执行了带 workspaceRoot 的绑定重放：5 份实时文件的 bytes/sha256 均与原观察一致，绑定保留 5 份。未改写历史 Run 或文件。

## 执行结果及边界

- 相关 6 组契约测试：137/137 通过（skill-delivery-binding、work-product-semantics、artifact-version-binding、goal-evaluation-contract、assessment-contract、delivery-target-lifecycle）。新增匹配与旧 code 语义的定向测试：4/4 通过。
- 内核 build 通过；Local Runtime、Desktop、Multi Runtime typecheck 均通过。
- unit 全套：529 通过、1 失败，TiDB profile migration 的 SQL 预期不符。修改前匹配代码的隔离副本也复现此失败。
- kernel 全套：902 通过、7 失败。涉及沙箱限制、Node 26.0.0 native async assertion、no_progress 测试及缺失 data-analysis Skill 目录。受影响的四组测试在沙箱外重跑：87 通过、2 跳过、0 失败。no_progress 在修改前匹配代码也失败；规划测试目录缺失属于环境边界。
- computer-tools 全套：79 通过、2 失败（append missing 的错误文本预期、visible directory 的拒绝预期）；沙箱外及修改前匹配代码均复现。
- 内核包含 tests 的全量 typecheck 存在多处既有错误；本次新增代码无新增类型诊断。不能宣称测试目录整体类型检查通过。
- 修改前匹配代码下，新增广义文档测试和真实 5 文件绑定重放均失败，修复后通过。

hr-agent 在检查期间依赖已被其他工作从 evidence-repair 包更新为 docx-preview 包；本轮没有升级/重启该应用，也没有重跑原始模型请求。hr-agent、data-agent、report-agent 的升级后真实用户流程、Desktop UI 及生产环境均未验证。后续必须让 hr-agent 安装包含本修复的内核并重跑原请求，检查最终交付与下载完整 5 份文件后，才能确认应用全链路修复。

本次未修改 Skill、业务规则、规划、文件集合类型、重复验收策略、UI 或错误体系；未提交、推送或发布。仓库内其他已有改动保持原状。
