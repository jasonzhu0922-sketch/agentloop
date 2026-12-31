# Desktop 浏览器控制合并验证

Desktop 在「设置 → 浏览器控制」使用 [Vercel agent-browser 0.45.1](../packages/agentloop-browser/README.md)。开发和发行入口均加载 `@zhujun/agentloop-browser`。早期 Python browser-use 包保留为独立研究实现，Desktop 不会自动切换到它。

启用并保存后自动连接专用 Chrome。宿主每两秒检查一次本地连接状态，异常断开后自动重连，启动失败时按 1、2、4 秒递增重试，最长间隔 60 秒。新任务在发现 Skill 时也会检查连接并等待正在进行的重连。各 Runtime 直接使用当前可用的工具和 Skill，无需重启。主动断开会暂停自动重连，退出账号后停止重连，停用或变更范围会立即撤销旧授权。

网站列表留空允许所有 HTTP(S) 网站。填写后，文档导航按协议、主机、端口精确匹配。这个限制不覆盖页面子资源。重连会新建浏览器会话，旧工具仍受原连接版本约束。宿主不会恢复旧页面或重放点击、表单提交等操作。

## 合并检查

以 main 的 fcb0bb88 与插件分支的 96ecdbdf 合并，在隔离工作树用 Node 26、macOS arm64 和本机 Chrome 验证。保留 main 的独立设置页，补充浏览器入口与静态资源回归。

- 锁文件离线安装、全仓构建、Desktop 与 Multi Runtime 类型检查通过。
- 指定 AGENT_BROWSER_TEST_CHROME 为 Chrome 可执行文件后，浏览器包 14 项、Desktop 266 项、Local Runtime 140 项、内核二进制写入与执行器 10 项测试全部通过，无跳过。
- 临时账号经 Desktop 页面启用、保存和连接，刷新后仍显示已连接，停用后断开。专用 Chrome 在本地测试页面完成表单、截图、跨站导航限制和撤权检查。受控模型经 Local Runtime 调用浏览器并完成正式交付。
- 使用发行依赖复制函数验证本机原生 CLI、宿主 Skill 和桥接脚本均可从复制目录解析。没有制作签名安装包，也没有重启现有服务。

共享内核仅新增受控的二进制文件写入方法。Local Runtime 接受可选的宿主 Skill 目录，既有来源、权限和交付检查继续生效。此次未验证真实供应商模型、Windows、云端业务或 data-agent 应用。
