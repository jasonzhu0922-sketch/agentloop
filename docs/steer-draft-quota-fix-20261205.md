# 运行中 Run 的消息草稿配额修复

## 根因与修复边界

运行中点击发送实际执行“加入待处理队列”，随后由用户点击 Steer 提交。
此前仅取消了挂载空队列时的 localStorage 写入；add、begin、failed 和 reconcile
仍使用同一存储，因此 Web Storage 配额耗尽会继续阻断入队或提交。

Web 与 Desktop 的浏览器草稿改由 IndexedDB 持久化，复用原队列状态规则。
每次读、修改、写入处于同一事务，避免多窗口相互覆盖。入队事务完成后才清空输入框；
提交前先持久化 requestId、原 Run 及 submitting 状态。存储失败保留输入并显示错误，
不降级为仅内存保存。异步渲染随会话切换销毁，Desktop 消息请求固定使用队列的 Runtime。

本次未修改内核、Prompt、供应商请求、服务端消息 API 或事件协议。

## 旧数据兼容

- 保持账户／Runtime／会话隔离键和完整文本、requestId、Run 绑定与状态。
- 首次访问队列时读取旧 localStorage 值，IndexedDB 事务提交后才删除该旧值。
- 迁移中止保留旧值，可再次迁移；已提交数据库为后续读取的权威来源。
- 重开后 submitting 仍恢复为 unknown；先查询接收记录，再使用同一 ID 重试。
- 保留原同步 createSteerDrafts 接口；两个应用使用异步 createBrowserSteerDrafts。
- 已打开的旧页面需刷新。新旧页面同时操作、以及回滚到仅支持 localStorage 的旧客户端，
  不属于本次跨窗口兼容保证；回滚前需处理数据库中的待确认消息。

## 实际验证

- 相关队列、会话控制、历史呈现和两端对齐测试：62 项通过。
- `npm run test:web-smoke --workspace agentloop-multi-runtime`：6 项通过。
  覆盖真实 Chrome localStorage 填满后的运行中消息入队、丢响应重试同一 ID、
  IndexedDB 禁用时保留输入、旧草稿迁移、迁移中止、跨窗口并发与刷新恢复。
  Web 的 Router／Host 响应由测试夹具提供。
- `node apps/agentloop-desktop/tests/fixtures/steer-browser-qa.ts`：通过。
  使用隔离数据、真实 Desktop HTTP 和 Kernel、确定性模型；填满 localStorage 后验证
  入队、编辑、删除、刷新恢复、Steer 接收、持久化回答，以及 390px 布局。
- Multi Runtime 与 Desktop 的 typecheck 通过；`git diff --check` 通过。
- 只读核对正在运行的本地 `http://127.0.0.1:5174` 返回的 app.js 与队列模块：
  与修改后的源文件字节一致，无需重启当前服务或停止现有 Run。

未发布生产版本或已安装 Desktop 包，未使用真实供应商模型验收，未操作用户原始失败消息。
原页面仍加载旧模块时，先保存输入框中尚未入队的文字，再刷新页面加载修复。
