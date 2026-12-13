# XLSX 上传误判为空修复与验证

## 已确认根因

5174 对话页的 `POST /v1/attachments` 已发到 Router，返回“未检测到可用内容”。提供的 Excel 文件含 176 行、7 列；其 workbook、worksheet 使用合法的 `x:` XML 前缀。内核 SourceIntakeService 原有匹配只识别无前缀元素，未发现工作表，错误进入空内容拒绝路径。

页面顶部状态同时供模型目录更新使用；上传失败信息缺少独立持久显示位置，模型状态更新后用户只看到模型可用。

## 修复边界与兼容性

- 修改共享 XLSX 文本解析边界，兼容无前缀及带前缀的 sheet、Relationship、si、row、c、v、t 元素。自闭合空单元格单独消费，避免吸收后一单元格。
- 保持现有上传 API、工具名称、Source 状态、JSON 行预览、原始文件字节、摘要、稀疏列和权限检查；空表仍拒绝。未修改 Prompt 或缓存布局。
- multi-runtime 输入框旁独立显示当前会话上传失败原因；再次上传重新计算，其他会话不显示该错误。错误仅保存在浏览器运行状态，不写入历史 Run。
- 消费链为 Web → Router 的 assertUploadedSourceContent → 附件 broker → HttpResourceImporter → SourceIntakeService → 持久化 Source/chunks。Desktop、Local Runtime 也消费共享内核。

## 实际验证

- 新增命名空间/空表回归及原有 source-tools：11/11 通过，包括默认前缀、x 前缀、任意命名的前缀、共享字符串、inlineStr、数字、稀疏列、自闭合单元格、原始字节保留。
- multi-runtime HTTP 上传/原始附件存储/HTTP 下载/Host 导入回归，以及 Chrome 页面冒烟与 run-state：8/8 通过。页面回归验证失败信息在模型状态更新后仍显示，重传成功后清除；原有上传后任务派发亦通过。
- 用户提供的实际文件通过修复后的包导出检查和真实 Source 存储/提取：ready、176 行、7 列、未截断；独立 Python ElementTree 检查也是 176 行。验证未将人员明细写入本报告或测试夹具。
- 内核 TypeScript 编译通过；Desktop、Local Runtime 类型检查通过。
- multi-runtime 全量类型检查有 28 项错误；排除新增测试的对照检查具有完全相同的 28 项诊断，涉及 report-planning-replay 的模块声明及原有内核源码严格类型检查，不能宣称全量类型检查通过。
- 扩展的 conversation-workspace 测试 47/49 通过，其中上传存储边界与用户隔离场景通过；另两项 prior-artifact / resource-free-artifact 场景报 ASSESSMENT_ERROR，未在本次修复中处理，未证明属于既有基线。
- git diff --check、前端 JavaScript 语法检查通过。

## 本机加载与剩余边界

内核先编译到临时目录，仅同步本次 source-intake-service.js 到当前包 dist，避免顺带加载工作区其他内核修改。确认持久化 assignment 均为终态后，重启本机 multi-runtime。第一次启动与旧 Host 的优雅退出发生端口竞争；待旧进程退出后第二次启动成功。Router 8788、Web 5174、general-01/02 和 report-03 均重新启动。

浏览器静态文件直接由当前 Web 提供，用户需刷新页面再重传。尚未使用用户登录会话在已重启的 5174 上完成真实重传，也未发起使用该绩效文件的模型分析 Run；隔离 HTTP/Host 链路和实际文件 Source 提取已验证。其他下游应用运行流程、生产部署和发布未验证。没有提交或推送代码。
