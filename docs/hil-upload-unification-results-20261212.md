# HIL 上传统一支持与验证（2026-12-12）

## 行为与影响范围

规划控制 `request_planning_input` 与执行工具 `request_human_loop` 共用表单字段 schema 和文件数量解析。模型用 `source_files` 请求真实上传；用户明确指定固定数量时只声明一次 `fileCount`，内核持久化为既有 `minFiles/maxFiles`。不声明固定数量时沿用既有必填/选填及最多 20 个文件的规则。`file_ref` 继续接受字符串引用或路径，旧问题不自动改写成上传控件。

Desktop 和云端 Web 复用已有共享上传控件及上传接口。云端 Host 不再按 `origin=planner` 限制补传，规划、执行、恢复均按当前未回答问题、revision、用户、会话和部署授权校验，保留既有 `supplementalResources` 和错误标识。导入资源必须与回答引用匹配，并拒绝重复资源身份；Router 短期导入授权及原始派发协议不变。

RunService 在同一事务中验证并绑定上传来源、接受回答。错误数量、外用户/外会话来源、过期 revision 不产生正式回答，也不留下本次来源绑定。继续执行时从正式 Run 来源重新建立 grant；已有明确来源选择的 Step 可读取其问题中已接受的补充文件。来源摘要不替代精确内容，仍须通过现有 `read_source` 等工具实际取得文件内容。没有改写 Plan、来源身份、HIL 持久化格式或默认布局，也没有新增内容释放。

旧 `file_ref`、选择、确认和普通文本保持原协议；既有 v1 HIL 请求/回答继续读取。新增上传能力需具备当前共享上传控件和上传回调的客户端，以及支持补传的 Router/Host 同步安装。无上传回调的旧客户端继续明确提示升级。外部未接入这些能力的宿主未验收。

## 实际验证

- `packages/agentloop/tests/human-loop-uploads.test.ts`：3/3。规划/执行 schema 一致、固定数量归一、旧引用兼容；约束已有来源时实际读取新增上传；外用户、外会话、错误数量和旧 revision 的事务回滚；等待问题持久化后关闭并重开 Runtime，再补传和读取。
- `apps/agentloop-desktop/tests/desktop.test.ts` 的 HIL 三项：3/3。认证 API → 上传 → 回答 → 同一 Run 恢复 → `read_source` 返回真实文件内容；原选择题、重复提交和取消流程保持。
- `apps/agentloop-multi-runtime/tests/planning-input-attachments.test.ts`：6/6。规划、执行、恢复分别经真实本机 Router/Host HTTP 及附件 Broker/Importer 验证资源传递；用户隔离、旧 Router 迁移、过期回答、导入授权关闭、部署撤权与 subject 改变。
- `human-loop.test.ts`、`planning-prerequisites.test.ts`、Desktop `human-loop-ui.test.mjs` 合计 38 项：33 通过、5 失败。规划的真实来源读入、重开以及两种模型协议/两种前缀布局均通过；共享上传控件失败重试保留文件且不重复上传。
- `context-projection`、`context-presentation`、`prefix-cache-contract`、`history-prefix-contract`：58/58，覆盖实际 SDK 编码边界。
- 内核构建通过；Local Runtime、Desktop、Multi Runtime 消费方类型检查通过；`git diff --check` 通过。

较宽 HIL 回归的 5 项失败，在临时副本移除本次执行上传改动后同样复现：3 项预期失败状态实际为 completed，1 项 replacement repair 次数不符，1 项产物交付等待问题超时。保留原断言，未为通过上传变更而放宽完成验收。

上述为源码、确定性模型和本机 HTTP 消费路径验证。未执行真实供应商模型调用，未重新安装或重启用户正在使用的应用，未对生产云端部署或仓库外 Data Agent 做业务验收。已有 `file_ref` 问题保持原样，新代码不会根据题目文字猜测并修改持久化问题类型。
